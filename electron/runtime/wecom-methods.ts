import { createRequire } from 'node:module'
import type { ValidateFunction } from 'ajv'
import { basename, isAbsolute, join, relative, resolve } from 'node:path'
import { realpath, mkdir, writeFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import type { ConnectorCommandResult, ConnectorFileReader, ConnectorWorkspaceOutput } from '../domain/connectors'
import { ConnectorInputError } from '../domain/connectors'
import { readWorkspaceFile } from '../data/arrangement-delivery-files'
import catalog from './wecom-method-schemas.json'

type Schema = {
  $ref?: string
  type?: string
  properties?: Record<string, Schema>
  items?: Schema
  'x-wecom-file-upload'?: unknown
  'x-wecom-octet-stream'?: unknown
  'x-wecom-file-save'?: unknown
  [key: string]: unknown
}
type Contract = { request: Schema; response: Schema; schemas: Record<string, Schema> }
const methods = Object.fromEntries(Object.entries(catalog).filter(([name]) => name.includes('.'))) as unknown as Record<string, Contract>
export const WECOM_METHODS = Object.freeze(Object.keys(methods))
export const WECOM_SERVICES = new Set(WECOM_METHODS.map(name => name.split('.')[0]))
const Ajv = createRequire(import.meta.url)('ajv') as typeof import('ajv')
const ajv = new Ajv({ allErrors: false, unknownFormats: 'ignore', schemaId: 'auto', jsonPointers: true, logger: false, nullable: true, extendRefs: true })
const validators = new Map<string, ValidateFunction>()
const maxFileBytes = 50 * 1024 * 1024

export function wecomMethod(name: string): Contract {
  if (!Object.hasOwn(methods, name)) throw new ConnectorInputError('企业微信方法不在当前版本的方法目录中。')
  return methods[name]
}

function definitionRef(name: string): string {
  return '#/definitions/' + name.replace(/~/g, '~0').replace(/\//g, '~1')
}

function normalizeSchema(schema: unknown, root?: string): unknown {
  if (Array.isArray(schema)) return schema.map(item => normalizeSchema(item, root))
  if (!schema || typeof schema !== 'object') return schema
  const result: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(schema)) {
    if (key === '$ref' && typeof value === 'string') result[key] = value.startsWith('#/') && root
      ? definitionRef(root) + value.slice(1).replace(/\/properties\/(row|cell)(\/items)?\/properties\/style$/, '/properties/$1$2/oneOf/4/properties/style')
      : definitionRef(value)
    else result[key] = normalizeSchema(value, root)
  }
  if (result.nullable === true && !result.type) { delete result.nullable; result.type = 'null' }
  if (result.type === 'object' && result.properties && !Object.hasOwn(result, 'additionalProperties') && !result.$ref) result.additionalProperties = false
  return result
}

export function validateWecomPayload(name: string, payload: Record<string, unknown>): void {
  const contract = wecomMethod(name)
  let validate = validators.get(name)
  if (!validate) {
    const definitions = Object.fromEntries(Object.entries(contract.schemas).map(([key, value]) => [key, normalizeSchema(value, key)]))
    validate = ajv.compile({ ...normalizeSchema(contract.request) as object, definitions })
    validators.set(name, validate)
  }
  if (!validate(payload)) throw new ConnectorInputError('请求参数与企业微信方法 schema 不匹配，请重新核对完整方法及必填字段。')
  if ((name === 'message.send' || name === 'message.aibot.send') &&
      (typeof payload.msg_type !== 'string' || !Object.hasOwn(payload, payload.msg_type) || payload[payload.msg_type] == null ||
       Object.keys(payload).some(key => ['text', 'markdown', 'image', 'file', 'voice', 'video'].includes(key) && key !== payload.msg_type))) {
    throw new ConnectorInputError('企微消息必须包含与 msg_type 对应的唯一消息内容。')
  }
}

function schemaNode(contract: Contract, schema: Schema): Schema {
  return schema.$ref ? contract.schemas[schema.$ref] ?? {} : schema
}

async function transform(value: unknown, schema: Schema, contract: Contract,
  field: (value: string, schema: Schema, key: string) => Promise<string>, key = '', depth = 0): Promise<unknown> {
  if (depth > 30) throw new ConnectorInputError('企业微信参数层级过深。')
  const node = schemaNode(contract, schema)
  if (typeof value === 'string') return field(value, node, key)
  if (Array.isArray(value)) return Promise.all(value.map(item => transform(item, node.items ?? {}, contract, field, key, depth + 1)))
  if (!value || typeof value !== 'object') return value
  const entries = await Promise.all(Object.entries(value).map(async ([name, item]) =>
    [name, await transform(item, node.properties?.[name] ?? {}, contract, field, name, depth + 1)]))
  return Object.fromEntries(entries)
}

export async function prepareWecomFiles(name: string, payload: Record<string, unknown>, workspace: string,
  files: ConnectorFileReader | undefined, signal: AbortSignal): Promise<Record<string, unknown>> {
  const contract = wecomMethod(name)
  let stagedBytes = 0
  let stagedFiles = 0
  return await transform(payload, contract.request, contract, async (value, node, field) => {
    if (!Object.hasOwn(node, 'x-wecom-file-upload') && !Object.hasOwn(node, 'x-wecom-octet-stream')) {
      if (/^(?:file_?path|local_?path|output_?dir)$/i.test(field)) throw new ConnectorInputError('该文件字段没有已确认的上传契约。')
      return value
    }
    if (!files) throw new ConnectorInputError('当前工作没有授权文件读取。')
    if (++stagedFiles > 20) throw new ConnectorInputError('企业微信单次上传文件数量超过限制。')
    signal.throwIfAborted()
    const file = await files.read(value, maxFileBytes, signal)
    if ((stagedBytes += file.bytes.length) > maxFileBytes) throw new ConnectorInputError('企业微信上传文件超过大小限制。')
    const directory = join(workspace, randomUUID())
    await mkdir(directory, { mode: 0o700 })
    const filename = basename(file.displayName ?? file.path).replace(/[<>:"/\\|?*\p{Cc}\p{Bidi_Control}]/gu, '_').replace(/[. ]+$/u, '').slice(0, 200) || 'attachment'
    const path = join(directory, filename)
    await writeFile(path, file.bytes, { flag: 'wx', mode: 0o600 })
    return path
  }) as Record<string, unknown>
}

export async function publishWecomFiles(name: string, result: ConnectorCommandResult, workspace: string,
  output: ConnectorWorkspaceOutput | undefined, signal: AbortSignal): Promise<ConnectorCommandResult> {
  if (result.isError) return result
  const contract = wecomMethod(name)
  const registered = new Map<string, Promise<string>>()
  let total = 0
  const publish = async (value: string, node: Schema, key: string): Promise<string> => {
    if (!Object.hasOwn(node, 'x-wecom-file-save') && !(key === 'file_path' && Object.hasOwn(node, 'type'))) return value
    if (!output) throw new ConnectorInputError('当前工作无法登记下载文件。')
    const canonicalRoot = await realpath(workspace)
    const rel = relative(workspace, resolve(workspace, value)).replaceAll('\\', '/')
    if (!rel || rel === '..' || rel.startsWith('../') || isAbsolute(rel)) throw new ConnectorInputError('企业微信返回了无效的下载文件。')
    const existing = registered.get(rel)
    if (existing) return existing
    if (registered.size >= 20) throw new ConnectorInputError('企业微信单次返回文件数量超过限制。')
    const pending = (async () => {
      const bytes = await readWorkspaceFile(canonicalRoot, rel, signal, true, maxFileBytes)
      if ((total += bytes.length) > maxFileBytes) throw new ConnectorInputError('企业微信返回文件总量超过限制。')
      signal.throwIfAborted()
      return (await output.publish(basename(rel), bytes, signal)).path
    })()
    registered.set(rel, pending)
    return pending
  }
  const lines = result.text.trim().split(/\r?\n/)
  // A single JSON response or NDJSON pages; reject malformed responses before exposing temp paths.
  let objects: unknown[]
  try { objects = [JSON.parse(result.text)] } catch {
    try { objects = lines.map(line => JSON.parse(line)) } catch { return result }
  }
  try {
    const mapped = await Promise.all(objects.map(async value => {
      if (value && typeof value === 'object' && Object.hasOwn(value, 'data')) {
        const wrapper = value as Record<string, unknown>
        return { ...wrapper, data: await transform(wrapper.data, contract.response, contract, publish) }
      }
      return transform(value, contract.response, contract, publish)
    }))
    return { ...result, text: mapped.map(item => JSON.stringify(item)).join('\n') }
  } catch {
    return { text: '企业微信已返回结果，但下载文件无法安全登记，请在企微核对结果。', isError: true }
  }
}
