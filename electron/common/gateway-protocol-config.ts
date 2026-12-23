import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { z } from 'zod'
import { config as commonConfig } from './config'
import { logger } from './logger'

export type GatewayProtocol = 'responses' | 'messages' | 'chat/completions'

export type GatewayProtocolRoute =
  | { readonly protocol: 'responses' }
  | { readonly protocol: 'messages'; readonly maxTokens: number }
  | { readonly protocol: 'chat/completions' }

export interface GatewayProtocolPlan {
  readonly routes: readonly GatewayProtocolRoute[]
  readonly source: 'server' | 'config' | 'cache' | 'prefix' | 'harness-default'
  readonly cacheKey?: string
  readonly cacheable: boolean
}

export interface ResolveGatewayProtocolOptions {
  readonly gatewayUrl?: string
  readonly enterpriseId?: string
  readonly serverProtocol?: GatewayProtocol
  readonly serverProtocols?: readonly GatewayProtocol[]
  readonly now?: number
}

const ROUTING_FILE = 'gateway-protocols.json'
const CACHE_FILE = 'gateway-protocol-cache.json'
const DEFAULT_PROTOCOL_CACHE_TTL_MS = 2 * 60 * 60 * 1000
const MAX_CACHE_ENTRIES = 256
const MAX_EXPLICIT_MODEL_ENTRIES = 1024
const MAX_ROUTING_FILE_BYTES = 64 * 1024
const MAX_CACHE_FILE_BYTES = 256 * 1024
const FORBIDDEN_RECORD_KEYS = new Set(['__proto__', 'constructor', 'prototype'])
const DEFAULT_FALLBACK_CHAIN: readonly GatewayProtocol[] = ['chat/completions', 'messages']

const responsesRoute: GatewayProtocolRoute = { protocol: 'responses' }
const chatCompletionsRoute: GatewayProtocolRoute = { protocol: 'chat/completions' }

const protocolSchema = z.enum(['responses', 'messages', 'chat/completions'])
const exactModelIdSchema = z.string().min(1).max(200).regex(/^[^\s*]+$/).refine(key => !FORBIDDEN_RECORD_KEYS.has(key), 'Forbidden key')
const cacheKeySchema = z.string().min(1).max(512).refine(key => !FORBIDDEN_RECORD_KEYS.has(key), 'Forbidden key')

const configSchema = z.strictObject({
  modelProtocols: z.record(exactModelIdSchema, protocolSchema)
    .refine(entries => Object.keys(entries).length <= MAX_EXPLICIT_MODEL_ENTRIES, 'Too many model protocol entries')
    .default({}),
  messagesMaxTokens: z.number().int().positive().default(commonConfig.MESSAGES_MAX_TOKENS),
  defaultFallbackChain: z.array(protocolSchema).min(1).max(3).optional(),
  protocolCacheTtlMs: z.number().int().min(1000).max(7 * 24 * 60 * 60 * 1000).default(DEFAULT_PROTOCOL_CACHE_TTL_MS),
})

const cacheFileSchema = z.object({
  version: z.literal(1),
  entries: z.record(cacheKeySchema, z.object({
    protocol: protocolSchema,
    expiresAt: z.number().finite(),
  })).refine(entries => Object.keys(entries).length <= MAX_CACHE_ENTRIES, 'Too many cache entries'),
})

interface RoutingState {
  readonly explicitProtocols: ReadonlyMap<string, GatewayProtocol>
  readonly messagesMaxTokens: number
  readonly defaultFallbackChain: readonly GatewayProtocol[]
  readonly cacheTtlMs: number
  readonly cachePath: string
}

interface CacheEntry {
  protocol: GatewayProtocol
  expiresAt: number
}

let routing: RoutingState | undefined
const protocolCache = new Map<string, CacheEntry>()
let persistChain: Promise<void> = Promise.resolve()

function deduplicateProtocols(protocols: readonly GatewayProtocol[]): GatewayProtocol[] {
  const seen = new Set<GatewayProtocol>()
  const out: GatewayProtocol[] = []
  for (const protocol of protocols) {
    if (!seen.has(protocol)) {
      seen.add(protocol)
      out.push(protocol)
    }
  }
  return out
}

function toRoute(protocol: GatewayProtocol, messagesMaxTokens: number): GatewayProtocolRoute {
  if (protocol === 'responses') return responsesRoute
  if (protocol === 'chat/completions') return chatCompletionsRoute
  return { protocol: 'messages', maxTokens: messagesMaxTokens }
}

/** Normalize gateway URL to origin + pathname without query, hash, or credentials. */
export function buildGatewayProtocolCacheKey(
  modelId: string,
  gatewayUrl?: string,
  enterpriseId?: string,
): string | undefined {
  const trimmedModel = modelId.trim()
  if (!trimmedModel || !gatewayUrl?.trim()) return undefined
  let normalizedGateway: string
  try {
    const parsed = new URL(gatewayUrl.trim())
    normalizedGateway = `${parsed.origin.toLowerCase()}${parsed.pathname.replace(/\/+$/, '')}`
  } catch {
    return undefined
  }
  const scope = enterpriseId?.trim() || 'default'
  return `${normalizedGateway}|${scope}|${trimmedModel}`
}

/** Tier-2 prefix heuristic: determines preferred protocol and fallback order. */
export function prefixProtocolChain(
  modelId: string,
  defaultChain: readonly GatewayProtocol[] = DEFAULT_FALLBACK_CHAIN,
): readonly GatewayProtocol[] {
  const lower = modelId.trim().toLowerCase()
  if (/^(?:gpt|o[1-9]|codex)(?:$|[-_./\d])/.test(lower) || /(?:^|\/)gpt(?:$|[-_./\d])/.test(lower)) {
    return ['responses', 'chat/completions']
  }
  if (/^claude(?:$|[-_./\d])/.test(lower) || /(?:^|\/)claude(?:$|[-_./\d])/.test(lower)) {
    return ['messages', 'chat/completions']
  }
  const deduped = deduplicateProtocols(defaultChain)
  return deduped.length > 0 ? deduped : DEFAULT_FALLBACK_CHAIN
}

function pruneCache(now: number): void {
  for (const [key, entry] of protocolCache) {
    if (entry.expiresAt <= now) protocolCache.delete(key)
  }
  while (protocolCache.size > MAX_CACHE_ENTRIES) {
    const oldestKey = protocolCache.keys().next().value
    if (oldestKey === undefined) break
    protocolCache.delete(oldestKey)
  }
}

async function readBoundedTextFile(filePath: string, maxBytes: number): Promise<string> {
  const info = await stat(filePath)
  if (!info.isFile() || info.size > maxBytes) {
    throw new Error(`File exceeds size limit (${info.size} > ${maxBytes})`)
  }
  const buffer = await readFile(filePath)
  if (buffer.byteLength > maxBytes) {
    throw new Error(`File exceeds size limit (${buffer.byteLength} > ${maxBytes})`)
  }
  return buffer.toString('utf8')
}

function parseSafeJson(raw: string): unknown {
  return JSON.parse(raw.replace(/^\uFEFF/, ''), (key, value: unknown) => {
    if (FORBIDDEN_RECORD_KEYS.has(key)) {
      throw new Error(`Forbidden JSON key: ${key}`)
    }
    return value
  })
}

function schedulePersistCache(cachePath: string, now: number): void {
  pruneCache(now)
  const snapshot = JSON.stringify({
    version: 1,
    entries: Object.fromEntries(protocolCache),
  }, null, 2)
  persistChain = persistChain.then(async () => {
    let tempPath: string | undefined
    try {
      await mkdir(dirname(cachePath), { recursive: true })
      tempPath = `${cachePath}.${process.pid}.${randomUUID()}.tmp`
      await writeFile(tempPath, snapshot, { encoding: 'utf8', mode: 0o600 })
      await rename(tempPath, cachePath)
      tempPath = undefined
    } catch {
      if (tempPath) await unlink(tempPath).catch(() => {})
      // Cache persistence is best-effort; never interrupt model execution.
    }
  })
}

/** Wait for pending cache writes to flush (mainly useful for deterministic tests). */
export async function flushGatewayProtocolCache(): Promise<void> {
  await persistChain
}

/** Main-process startup snapshots the local configuration and loads verified protocol cache. */
export async function loadGatewayProtocolConfig(userDataDir: string, now = Date.now()): Promise<void> {
  let parsed = configSchema.parse({})
  try {
    const contents = await readBoundedTextFile(join(userDataDir, ROUTING_FILE), MAX_ROUTING_FILE_BYTES)
    parsed = configSchema.parse(parseSafeJson(contents))
  } catch (error) {
    if (!(error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT')) {
      logger.child('gateway-protocol').warn('gateway protocol configuration could not be loaded', { file: ROUTING_FILE })
    }
  }

  const explicitProtocols = new Map<string, GatewayProtocol>(Object.entries(parsed.modelProtocols))

  const defaultFallbackChain = parsed.defaultFallbackChain
    ? deduplicateProtocols(parsed.defaultFallbackChain)
    : DEFAULT_FALLBACK_CHAIN

  const cachePath = join(userDataDir, CACHE_FILE)
  routing = {
    explicitProtocols,
    messagesMaxTokens: parsed.messagesMaxTokens,
    defaultFallbackChain,
    cacheTtlMs: parsed.protocolCacheTtlMs,
    cachePath,
  }

  protocolCache.clear()
  try {
    const rawCache = await readBoundedTextFile(cachePath, MAX_CACHE_FILE_BYTES)
    const cache = cacheFileSchema.parse(parseSafeJson(rawCache))
    const maxExpiry = now + parsed.protocolCacheTtlMs
    for (const [key, entry] of Object.entries(cache.entries)) {
      if (entry.expiresAt > now) {
        protocolCache.set(key, { protocol: entry.protocol, expiresAt: Math.min(entry.expiresAt, maxExpiry) })
      }
    }
    pruneCache(now)
  } catch (error) {
    if (!(error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT')) {
      logger.child('gateway-protocol').warn('gateway protocol cache could not be loaded', { file: CACHE_FILE })
    }
  }
}

export function resetGatewayProtocolConfig(): void {
  routing = undefined
  protocolCache.clear()
}

/**
 * Resolve an ordered protocol execution plan:
 * 1. Explicit configuration (SEP server declaration > local gateway-protocols.json pin)
 * 2. Verified protocol TTL cache (gatewayOrigin + enterpriseId + modelId)
 * 3. Prefix heuristic default chain (gpt/o/codex -> responses, claude -> messages, others -> chat/completions)
 */
export function resolveGatewayProtocolPlan(
  modelId: string,
  options: ResolveGatewayProtocolOptions = {},
): GatewayProtocolPlan {
  const messagesMaxTokens = routing?.messagesMaxTokens ?? commonConfig.MESSAGES_MAX_TOKENS
  const now = options.now ?? Date.now()

  // Tier 1a: Explicit protocol(s) supplied by SEP server metadata.
  const serverList = options.serverProtocols?.length
    ? deduplicateProtocols(options.serverProtocols)
    : options.serverProtocol
      ? [options.serverProtocol]
      : undefined
  if (serverList && serverList.length > 0) {
    return {
      routes: serverList.map(protocol => toRoute(protocol, messagesMaxTokens)),
      source: 'server',
      cacheable: false,
    }
  }

  // Standalone Pi harnesses can run without the Electron startup configuration.
  if (!routing) {
    return {
      routes: [responsesRoute],
      source: 'harness-default',
      cacheable: false,
    }
  }

  // Tier 1b: Explicit local override in gateway-protocols.json (exact case-sensitive match).
  const pinned = routing.explicitProtocols.get(modelId)
  if (pinned) {
    return {
      routes: [toRoute(pinned, messagesMaxTokens)],
      source: 'config',
      cacheable: false,
    }
  }

  const prefixChain = prefixProtocolChain(modelId, routing.defaultFallbackChain)
  const cacheKey = buildGatewayProtocolCacheKey(modelId, options.gatewayUrl, options.enterpriseId)

  // Tier 2: Non-expired verified protocol from TTL cache, keeping remaining prefix candidates as fallback.
  if (cacheKey) {
    const cached = protocolCache.get(cacheKey)
    if (cached && cached.expiresAt > now) {
      const ordered = deduplicateProtocols([cached.protocol, ...prefixChain])
      return {
        routes: ordered.map(protocol => toRoute(protocol, messagesMaxTokens)),
        source: 'cache',
        cacheKey,
        cacheable: true,
      }
    }
    if (cached) protocolCache.delete(cacheKey)
  }

  // Tier 3: Prefix heuristic preferred protocol + fallback chain.
  return {
    routes: prefixChain.map(protocol => toRoute(protocol, messagesMaxTokens)),
    source: 'prefix',
    cacheKey,
    cacheable: Boolean(cacheKey),
  }
}

export function resolveGatewayProtocol(
  modelId: string,
  options?: ResolveGatewayProtocolOptions,
): GatewayProtocolRoute {
  return resolveGatewayProtocolPlan(modelId, options).routes[0]!
}

export function recordVerifiedGatewayProtocol(
  cacheKey: string | undefined,
  protocol: GatewayProtocol,
  now = Date.now(),
): void {
  if (!routing || !cacheKey) return
  const existing = protocolCache.get(cacheKey)
  const nextExpiry = now + routing.cacheTtlMs
  // Avoid redundant disk writes if the same protocol was cached very recently.
  if (existing && existing.protocol === protocol && existing.expiresAt - now > routing.cacheTtlMs * 0.75) {
    return
  }
  protocolCache.delete(cacheKey)
  protocolCache.set(cacheKey, { protocol, expiresAt: nextExpiry })
  schedulePersistCache(routing.cachePath, now)
}

export function invalidateGatewayProtocol(
  cacheKey: string | undefined,
  protocol?: GatewayProtocol,
  now = Date.now(),
): void {
  if (!routing || !cacheKey) return
  const existing = protocolCache.get(cacheKey)
  if (!existing) return
  if (protocol && existing.protocol !== protocol) return
  protocolCache.delete(cacheKey)
  schedulePersistCache(routing.cachePath, now)
}
