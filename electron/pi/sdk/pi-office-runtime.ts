import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, open } from 'node:fs/promises'
import { basename, dirname, isAbsolute, relative, sep } from 'node:path'
import { PYTHON_FILE_LIMIT } from '../../../src/shared/python-tool'
import type { PiAgentSessionConfig, McpServerConfig } from './pi-agent-runtime'
import type { CommonSkillsResult } from './common-skills'
import { createMcpRuntime, type McpRuntime } from './pi-mcp-client'
import { evaluateOfficeCommand, OFFICE_EXPORT_DOC, OFFICE_IMPORT_DOC, OFFICE_TOOL_NAME, type OfficeDecision } from './pi-office-policy'
import { exportLegacyWord, importLegacyWord } from './pi-word-export'
import { managedFilePath, type ToolPolicy } from '../../../pi-extension/guard'

// Shared across employee sessions; independent files can still proceed concurrently.
const fileTails = new Map<string, Promise<void>>()
export async function withOfficeFileLock<T>(key: string, signal: AbortSignal | undefined, run: () => Promise<T>): Promise<T> {
  signal?.throwIfAborted()
  if (!key) return run()
  const previous = fileTails.get(key) ?? Promise.resolve()
  let release!: () => void
  const held = new Promise<void>(done => { release = done })
  const tail = previous.then(() => held)
  fileTails.set(key, tail)
  let onAbort: (() => void) | undefined
  try {
    const cancelled = new Promise<never>((_resolve, reject) => {
      onAbort = () => reject(signal?.reason ?? new Error('Office command cancelled.'))
      signal?.addEventListener('abort', onAbort, { once: true })
    })
    await Promise.race([previous, cancelled])
    signal?.throwIfAborted()
    return await run()
  } finally {
    if (onAbort) signal?.removeEventListener('abort', onAbort)
    release()
    // A cancelled waiter cannot release another session's still-running write.
    void tail.then(() => { if (fileTails.get(key) === tail) fileTails.delete(key) })
  }
}

function normalizedLockPaths(paths: string[]): string[] {
  return [...new Set(paths.map(path => process.platform === 'win32' ? path.toLowerCase() : path))].sort()
}

export async function withOfficeFileLocks<T>(
  paths: string[], signal: AbortSignal | undefined, run: () => Promise<T>,
): Promise<T> {
  signal?.throwIfAborted()
  const keys = normalizedLockPaths(paths)
  const acquire = (index: number): Promise<T> => index === keys.length ? run()
    : withOfficeFileLock(keys[index], signal, () => acquire(index + 1))
  return acquire(0)
}

function sameLockPaths(left: string[], right: string[]): boolean {
  const a = normalizedLockPaths(left)
  const b = normalizedLockPaths(right)
  return a.length === b.length && a.every((path, index) => path === b[index])
}

export function officeTaskPolicy(config: Pick<PiAgentSessionConfig, 'toolPolicy' | 'workspaceDir'>): ToolPolicy {
  return config.toolPolicy ?? { allowedTools: ['read', 'write', 'edit'], allowedPaths: [config.workspaceDir],
    deniedPaths: [], commandPolicy: 'disabled', approvalMode: 'confirm-each', workspaceDir: config.workspaceDir }
}

export function officeMcpServer(executable: string): McpServerConfig {
  return { name: 'officecli', transport: { type: 'stdio', command: executable, args: ['mcp'],
    env: { OFFICECLI_SKIP_UPDATE: '1', OFFICECLI_NO_AUTO_RESIDENT: '1', OFFICECLI_RESIDENT_FLUSH: 'each' } },
    enabledTools: ['officecli'], autoApproveTools: [], timeoutMs: 120_000 }
}

async function registerOfficeResult(config: PiAgentSessionConfig, policy: ToolPolicy, path: string, external: boolean, signal?: AbortSignal) {
  if (!config.registerWrittenFile || managedFilePath(path, policy, true) !== path) throw new Error('Office result path changed.')
  signal?.throwIfAborted()
  config.assertToolCurrent?.()
  const initial = await lstat(path, { bigint: true })
  if (!initial.isFile() || initial.nlink !== 1n) throw new Error('Office result is not a regular file.')
  if (!external) {
    await config.registerWrittenFile(path)
    return
  }
  if (initial.size > BigInt(PYTHON_FILE_LIMIT) || initial.ino === 0n) throw new Error('Office result exceeds registration limits.')
  const identity = `${initial.dev}:${initial.ino}:${initial.birthtimeNs}`
  const matches = (info: typeof initial) => info.isFile() && info.nlink === 1n && `${info.dev}:${info.ino}:${info.birthtimeNs}` === identity &&
    info.mtimeNs === initial.mtimeNs && info.ctimeNs === initial.ctimeNs && info.size === initial.size
  const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
  try {
    if (!matches(await handle.stat({ bigint: true }))) throw new Error('Office result changed.')
    const hash = createHash('sha256')
    const buf = Buffer.alloc(64 * 1024)
    const size = Number(initial.size)
    for (let pos = 0; pos < size;) {
      signal?.throwIfAborted()
      const { bytesRead } = await handle.read(buf, 0, Math.min(buf.length, size - pos), pos)
      if (!bytesRead) throw new Error('Office result changed.')
      hash.update(buf.subarray(0, bytesRead))
      pos += bytesRead
    }
    if (!matches(await handle.stat({ bigint: true })) || !matches(await lstat(path, { bigint: true })) ||
        managedFilePath(path, policy, true) !== path) throw new Error('Office result changed.')
    signal?.throwIfAborted()
    config.assertToolCurrent?.()
    await config.registerWrittenFile(path, { identity, size, sha256: hash.digest('hex') })
  } finally { await handle.close() }
}

/** Optional Office startup cannot take down unrelated tools or employee tasks. */
export async function attachOfficeRuntime(
  base: McpRuntime, common: CommonSkillsResult, config: PiAgentSessionConfig,
): Promise<{ runtime: McpRuntime; enabled: boolean }> {
  if (!common.office) return { runtime: base, enabled: false }
  let office: McpRuntime
  try { office = await createMcpRuntime([officeMcpServer(common.office.executable)], config.workspaceDir) }
  catch {
    await config.reportPolicyEvent?.('common_skill_unavailable', { skillId: 'officecli', reason: 'Office MCP startup failed.' })
    return { runtime: base, enabled: false }
  }
  let interrupted = false
  let officeClosing: Promise<void> | undefined
  const closeOffice = (): Promise<void> => officeClosing ??= office.dispose()
  const resultNotes = async (decision: OfficeDecision, signal: AbortSignal | undefined) => {
    if (!config.registerWrittenFile || signal?.aborted || decision.args[0] === OFFICE_IMPORT_DOC) return []
    const policy = officeTaskPolicy(config)
    if (!policy.fileAccess || policy.unattended) return []
    const notes: Array<{ type: 'text'; text: string }> = []
    for (const path of decision.writePaths ?? []) {
      const tail = relative(config.workspaceDir, path)
      const external = isAbsolute(tail) || tail === '..' || tail.startsWith(`..${sep}`)
      const published = decision.outputPaths?.includes(path)
      const outputDir = policy.conversationOutput?.relativePath.replaceAll('/', sep)
      const inOutput = outputDir && tail.startsWith(`${outputDir}${sep}`)
      // A separate working subdirectory is for intermediate Office documents, not user deliverables.
      if (!external && !inOutput && !(published && (decision.args[0] !== 'create' || relative(config.workspaceDir, dirname(path)) === ''))) continue
      try {
        await registerOfficeResult(config, policy, path, external, signal)
        if (published) notes.push({ type: 'text', text: `Office file saved and added to task results: ${path}` })
      } catch {
        if (published) notes.push({ type: 'text', text: `Could not add Office file to task results: ${basename(path)}. Verify the saved file before retrying; do not repeat the write just to register it.` })
      }
    }
    return notes
  }
  const tools = office.tools.map(tool => ({
    ...tool,
    description: tool.description +
      ' Call this tool directly with a command argument array. Use ["help","xlsx","cell","--json"] for spreadsheet cell options. For new DOCX, XLSX and PPTX files use create, then supported document edits such as batch with inline --commands. This tool does not run load_skill or shell commands. Save, close and read back the document before reporting delivery.' +
      (process.platform === 'win32' ? ' On Windows with Microsoft Word, use ["import-doc", "source.doc or exact approved attachment path", "working.docx"] to make an editable copy of a trusted .doc. File operations follow the active file permission. For a real Word 97-2003 file, create the DOCX working copy in a separate workspace subdirectory, edit, save and close it, then use ["export-doc", "path/to/working.docx", "output.doc"]. Use an explicit destination when the user specifies one. If export fails, do not rename files to .doc or claim delivery; when a DOCX fallback is appropriate, use a verified copy in the task delivery directory and report the actual format and path.' : ''),
    async execute(...args: Parameters<typeof tool.execute>) {
      let decision = evaluateOfficeCommand(args[1], officeTaskPolicy(config))
      if (!decision.allowed) return { content: [{ type: 'text' as const, text: decision.reason ?? 'Office command denied.' }],
        details: { serverName: 'officecli', toolName: 'officecli', isError: true } }
      for (let attempt = 0; attempt < 3; attempt++) {
        const outcome = await withOfficeFileLocks(decision.lockPaths, args[2], async () => {
          if (interrupted) return { result: { content: [{ type: 'text' as const,
            text: 'Office connection was closed after an interrupted call. Check the file before continuing in a new session.' }],
            details: { serverName: 'officecli', toolName: 'officecli', isError: true } } }
          // Recheck the original request after waiting; files or symlinks might have changed during approval/queuing.
          const current = evaluateOfficeCommand(args[1], officeTaskPolicy(config))
          if (!current.allowed) throw new Error(current.reason)
          if (!decision.requiresApproval && current.requiresApproval) throw new Error('Office authorization changed. Submit the operation again.')
          if (!sameLockPaths(decision.lockPaths, current.lockPaths)) return { retry: current }
          config.assertToolCurrent?.()
          if (current.args[0] === OFFICE_EXPORT_DOC || current.args[0] === OFFICE_IMPORT_DOC) {
            const [verb, source, destination] = current.args
            const importing = verb === OFFICE_IMPORT_DOC
            const convert = importing ? importLegacyWord : exportLegacyWord
            try {
              await withOfficeFileLock('windows-word-export', args[2], () => convert(source, destination, () => {
                config.assertToolCurrent?.()
                const updated = evaluateOfficeCommand(args[1], officeTaskPolicy(config))
                if (!updated.allowed || (!current.requiresApproval && updated.requiresApproval) ||
                    updated.args[1] !== source || updated.args[2] !== destination) throw new Error(updated.reason ?? 'The Word paths or authorization changed during conversion.')
              }, args[2]))
              const message = importing ? 'Created editable DOCX working copy' : 'Exported Word 97-2003 document'
              return { result: { content: [{ type: 'text' as const, text: message + ': ' + destination }, ...await resultNotes(current, args[2])],
                details: { serverName: 'officecli', toolName: 'officecli', isError: false } } }
            } catch (error) {
              const ioError = !!error && typeof error === 'object' && 'code' in error
              return { result: { content: [{ type: 'text' as const, text: !ioError && error instanceof Error ? error.message : 'Could not publish the converted file. Check the destination directory and choose a new filename.' }],
                details: { serverName: 'officecli', toolName: 'officecli', isError: true } } }
            }
          }
          const result = await tool.execute(args[0], { command: current.args }, args[2])
          if (result.details.executionUncertain) {
            interrupted = true
            // A cancellation response is not proof that the upstream write has stopped.
            await closeOffice()
            result.content.push({ type: 'text', text: 'Office connection closed. The write may have completed; verify the file before any retry.' })
          } else if (!result.details.isError) {
            result.content.push(...await resultNotes(current, args[2]))
          }
          return { result }
        })
        if (outcome.result) return outcome.result
        if (!outcome.retry) throw new Error('Office command lock validation failed.')
        decision = outcome.retry
      }
      throw new Error('Office command paths changed repeatedly while waiting for the file lock.')
    },
  }))
  let closing: Promise<void> | undefined
  return { enabled: true, runtime: { ...base, builtinOffice: true, tools: [...base.tools, ...tools],
    permissions: new Map([...base.permissions, [OFFICE_TOOL_NAME, 'confirm-each' as const]]),
    dispose: () => closing ??= Promise.all([base.dispose(), closeOffice()]).then(() => undefined) } }
}
