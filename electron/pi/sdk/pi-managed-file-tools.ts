import { constants } from 'node:fs'
import { createHash, randomUUID } from 'node:crypto'
import { link, lstat, mkdir, open, realpath, rename, unlink } from 'node:fs/promises'
import { basename, dirname, extname, join, resolve } from 'node:path'
import type { PiFileSdk } from './pi-coding-agent-adapter'
import { Type } from 'typebox'
import { z } from 'zod'
import { boundOriginal, canRequestManagedFileWrite, externalEditCandidate, isManagedReadException, managedFilePath, managedFileWriteAccess, managedWriteTarget } from '../../../pi-extension/guard'
import { isManagedTextPath, managedTextMaxBytes as maxBytes } from '../../common/managed-text-files'
import { SCHEDULED_TEXT_DELIVERY_TOOL } from '../../domain/arrangement-delivery'
import { isSafeDeliveryPath } from '../../domain/arrangement-plan'
import type { PiAgentSessionConfig } from './pi-agent-runtime'
import { readManagedFileContents } from './pi-managed-read-tools'
import { isSpreadsheetFormat, spreadsheetFormats } from '../../../src/shared/document-formats'
import { ATTACHMENT_DOCUMENT_PARSE_MAX_BYTES } from '../../domain/attachment-extraction'

const unsupportedFormat = 'Write and edit only support UTF-8 text formats. Use run_python to save binary files.'
const unsupportedNul = 'Text patches do not support NUL characters. Use write to replace the full text.'
const noFollow = (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0)
const committing = new Set<string>()
const scheduledTextInput = z.object({ deliverableId: z.string().min(1).max(128), content: z.string().max(maxBytes) }).strict()
export const PDF_EXPORT_TOOL = 'pdf_export'
export const SPREADSHEET_CONVERT_TOOL = 'spreadsheet_convert'
const pdfExportInput = z.object({ path: z.string().trim().min(1).max(1024), markdown: z.string().min(1).max(maxBytes) }).strict()
const spreadsheetConvertInput = z.object({ source: z.string().min(1).max(1024), path: z.string().trim().min(1).max(1024) }).strict()

export function spreadsheetConvertEnabled(config: PiAgentSessionConfig): boolean {
  return !config.disableTools && !!config.convertSpreadsheet && pdfExportEnabled(config.toolPolicy) &&
    config.toolPolicy!.allowedTools.includes('read')
}

export function pdfExportEnabled(policy: PiAgentSessionConfig['toolPolicy']): boolean {
  return !!policy?.fileAccess && policy.preset !== 'read-only' && policy.allowedTools.includes('write')
}

export function scheduledTextDeliveryEnabled(config: PiAgentSessionConfig): boolean {
  const policy = config.toolPolicy
  return !config.disableTools && policy?.unattended === true && !!policy.fileAccess &&
    policy.workspaceDir === config.workspaceDir && policy.allowedTools.includes('write') &&
    canRequestManagedFileWrite(policy) && !!config.scheduledTextDeliverables?.length
}

export function managedFileTools(sdk: PiFileSdk, config: PiAgentSessionConfig,
  renderPdf: typeof import('../../runtime/pdf-export').renderMarkdownPdf = async (...args) =>
    (await import('../../runtime/pdf-export')).renderMarkdownPdf(...args)) {
  const { createEditToolDefinition, createWriteToolDefinition, defineTool } = sdk
  const policy = config.toolPolicy!
  const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
  const created = new Map<string, { dev: bigint; ino: bigint }>()
  const pendingCreates = new Map<string, { bytes: Buffer; result: ReturnType<typeof create> }>()
  const workspace = config.isolatedWorkspace
  const access = (input: string, selected = false, tool: 'write' | 'edit' = 'write') => {
    const decision = managedFileWriteAccess(input, policy, { tool, allowSinglePathApproval: selected,
      confirmWorkspaceWrite: !!workspace && !workspace.allowWorkspaceWritesWithoutApproval })
    if (!decision) throw new Error('File access denied by task policy.')
    return decision
  }
  const safe = (input: string, selected = false, tool: 'write' | 'edit' = 'write') => access(input, selected, tool).path
  const inspect = async (path: string) => {
    const before = await lstat(path, { bigint: true })
    if (!before.isFile() || before.nlink !== 1n || before.ino === 0n) throw new Error('Unsupported text file.')
    if (before.size > maxBytes) throw new Error('Existing text exceeds the 128 KiB limit.')
    const handle = await open(path, constants.O_RDONLY | noFollow)
    try {
      const info = await handle.stat({ bigint: true })
      if (!info.isFile() || info.dev !== before.dev || info.ino !== before.ino || info.size !== before.size || await realpath(path) !== path) throw new Error('File changed.')
      const buffer = Buffer.alloc(maxBytes + 1)
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0)
      const after = await handle.stat({ bigint: true })
      if (bytesRead > maxBytes || BigInt(bytesRead) !== info.size || after.mtimeNs !== info.mtimeNs || after.ctimeNs !== info.ctimeNs) throw new Error('File changed.')
      return { info, bytes: buffer.subarray(0, bytesRead) }
    } finally { await handle.close() }
  }
  const read = async (path: string) => {
    if (!isManagedTextPath(path)) throw new Error(unsupportedFormat)
    const result = await inspect(path)
    try { text.decode(result.bytes) } catch { throw new Error('The existing file is not valid UTF-8 text.') }
    return result
  }
  const register = async (path: string, bytes: Buffer, info: { dev: bigint; ino: bigint; birthtimeNs: bigint }) => {
    if (!config.registerWrittenFile) return
    if (managedFilePath(path, { ...policy, fileAccess: 'workspace' }, true)) {
      await config.registerWrittenFile(path)
    } else if (info.ino !== 0n) {
      await config.registerWrittenFile(path, {
        identity: `${info.dev}:${info.ino}:${info.birthtimeNs}`, size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex'),
      })
    }
  }
  const create = async (path: string, bytes: Buffer, signal: AbortSignal | undefined, external = false) => {
    signal?.throwIfAborted()
    config.isolatedWorkspace?.assertCurrent()
    config.assertToolCurrent?.()
    if (!external) await mkdir(dirname(path), { recursive: true })
    if (safe(path, external) !== path || await realpath(dirname(path)) !== dirname(path)) throw new Error('Output path changed.')
    signal?.throwIfAborted()
    config.isolatedWorkspace?.assertCurrent()
    config.assertToolCurrent?.()
    const handle = await open(path, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | noFollow)
    let info
    try {
      info = await handle.stat({ bigint: true })
      if (await realpath(path) !== path) throw new Error('Output path changed.')
      await handle.writeFile(bytes)
      await register(path, bytes, info)
    } finally { await handle.close() }
    created.set(path, info)
    return info
  }
  const textBytes = (value: string) => {
    const bytes = Buffer.from(value, 'utf8')
    if (bytes.length > maxBytes) throw new Error('Text output exceeds the 128 KiB limit. If run_python can save files in this task, use it to save the complete text to an authorized new path. Do not split the file into multiple write calls.')
    return bytes
  }
  const write = async (input: string, value: string, signal: AbortSignal | undefined, selected: boolean, expected?: Awaited<ReturnType<typeof read>>, approvedExternalEdit = false, tool: 'write' | 'edit' = 'write') => {
    const { path, requiresApproval } = access(input, selected, tool)
    const bytes = textBytes(value)
    // Keep unattended writes create-only unless explicitly editing a permitted external original.
    const createOnly = policy.unattended && !(tool === 'edit' && policy.fileAccess === 'local' && !managedFilePath(path, { ...policy, fileAccess: 'workspace' }, true))
    const conflict = async (): Promise<never> => {
      await config.reportPolicyEvent?.('tool_call_blocked', { reason: 'scheduled-file-exists' })
      throw new Error('同名文件已存在，定时任务未覆盖。')
    }
    const pending = policy.unattended ? pendingCreates.get(path) : undefined
    if (pending) {
      signal?.throwIfAborted()
      const owned = await pending.result
      signal?.throwIfAborted()
      if (selected || expected || !pending.bytes.equals(bytes) || safe(input, selected, tool) !== path) return conflict()
      const existing = await read(path).catch(() => null)
      signal?.throwIfAborted()
      workspace?.assertCurrent()
      config.assertToolCurrent?.()
      if (!existing || owned.dev !== existing.info.dev || owned.ino !== existing.info.ino ||
          owned.birthtimeNs !== existing.info.birthtimeNs || !existing.bytes.equals(bytes) || safe(input, selected, tool) !== path) return conflict()
      return path
    }
    // Exclusive creation also catches files appearing after admission.
    if (createOnly && !created.has(path)) {
      if (expected) return conflict()
      // Publish the in-flight creation before either tool can begin filesystem work.
      const result = Promise.resolve().then(() => create(path, bytes, signal)).catch(error => {
        if ((error as NodeJS.ErrnoException).code === 'EEXIST') return conflict()
        throw error
      })
      pendingCreates.set(path, { bytes, result })
      try { await result } finally { pendingCreates.delete(path) }
      return path
    }
    let existing = expected
    if (!existing) {
      try { existing = await read(path) } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
      if (!existing && selected) throw new Error('Only existing files can be edited outside the workspace. Use Save As for new files.')
    }
    if (!existing) {
      if (requiresApproval && !await config.authorizeTool({ toolName: 'file_edit_once', input: { path, before: null, after: value } })) {
        throw new Error('File creation was not approved.')
      }
      await create(path, bytes, signal)
      return path
    }
    const owned = created.get(path)
    if (createOnly && (selected || owned?.dev !== existing.info.dev || owned.ino !== existing.info.ino)) return conflict()
    const identical = existing.bytes.equals(bytes)
    if (identical && (!selected || expected)) return path
    if (!approvedExternalEdit && requiresApproval) {
      const approved = await config.authorizeTool({ toolName: 'file_edit_once', input: { path, before: text.decode(existing.bytes), after: value },
        ...(!selected && !policy.confirmFileWrites ? { registeredTool: true as const } : {}) })
      if (!approved) throw new Error('File change was not approved.')
    }
    if (identical) {
      signal?.throwIfAborted()
      return path
    }
    const key = process.platform === 'win32' ? path.toLowerCase() : path
    if (committing.has(key)) throw new Error('Another change is being saved. Request approval again.')
    committing.add(key)
    const temporary = join(dirname(path), `.csep-edit-${randomUUID()}.tmp`)
    let staged = false
    try {
      signal?.throwIfAborted()
      workspace?.assertCurrent()
      config.assertToolCurrent?.()
      if (safe(input, selected, tool) !== path) throw new Error('File changed; prepare the edit again.')
      const handle = await open(temporary, 'wx', 0o600)
      staged = true
      let identity
      try {
        await handle.writeFile(bytes)
        await handle.chmod(Number(existing.info.mode & 0o777n))
        await handle.sync()
        identity = await handle.stat({ bigint: true })
      } finally { await handle.close() }
      const current = await inspect(path)
      if (current.info.ino !== existing.info.ino || current.info.dev !== existing.info.dev || current.info.mtimeNs !== existing.info.mtimeNs ||
          current.info.ctimeNs !== existing.info.ctimeNs || !current.bytes.equals(existing.bytes) || safe(input, selected, tool) !== path) {
        throw new Error('File changed; prepare the edit again.')
      }
      signal?.throwIfAborted()
      workspace?.assertCurrent()
      config.assertToolCurrent?.()
      await rename(temporary, path)
      staged = false
      if (owned) created.set(path, identity)
      await register(path, bytes, identity)
    } finally {
      if (staged) await unlink(temporary).catch(() => undefined)
      committing.delete(key)
    }
    return path
  }
  const saveNewExternal = async (input: string, value: string, signal?: AbortSignal) => {
    const external = policy.allowExternalSaveAs && externalEditCandidate(input, policy)
    if (!external) return undefined
    const path = safe(input, true)
    try { await lstat(path); return undefined }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
    if (!isManagedTextPath(path)) throw new Error(unsupportedFormat)
    const bytes = textBytes(value)
    if (await realpath(dirname(path)) !== dirname(path)) throw new Error('Output folder changed.')
    signal?.throwIfAborted()
    if (!await config.authorizeTool({ toolName: 'file_save_as', input: { path } })) {
      throw new Error('Save As was not confirmed. No file was saved to the requested location.')
    }
    await create(path, bytes, signal, true)
    return path
  }
  const target = async (input: string, signal?: AbortSignal) => {
    signal?.throwIfAborted()
    if (!input.startsWith('@original/')) {
      const external = externalEditCandidate(input, policy) !== null
      return { input, selected: external, existing: undefined, external }
    }
    const binding = boundOriginal(input, policy)
    if (!binding) throw new Error('The attachment original is unavailable. Select the original file again.')
    const existing = await read(binding.path)
    if (`${existing.info.dev}:${existing.info.ino}:${existing.info.birthtimeNs}` !== binding.identity) {
      throw new Error('The attachment original changed. Select the original file again.')
    }
    return { input: binding.path, selected: true, existing, external: false }
  }
  const baseWrite = createWriteToolDefinition(config.workspaceDir)
  const baseEdit = { ...createEditToolDefinition(config.workspaceDir), renderCall: undefined, renderResult: undefined }
  const spreadsheetConvertTool = spreadsheetConvertEnabled(config) && defineTool({
    name: SPREADSHEET_CONVERT_TOOL,
    label: '转换表格为 XLSX',
    description: `Convert an authorized spreadsheet (${spreadsheetFormats.join(', ')}) into a new editable .xlsx data copy. Use an attachment's readOnlyPath or an authorized workspace path as source. Copies visible sheets, values and saved formula results; formulas, charts, macros and original styling may be lost. Choose a new destination filename.`,
    parameters: Type.Object({ source: Type.String({ minLength: 1, maxLength: 1024 }), path: Type.String({ minLength: 1, maxLength: 1024 }) }, { additionalProperties: false }),
    async execute(_id, raw, signal) {
      const parsed = spreadsheetConvertInput.safeParse(raw)
      if (!parsed.success || !spreadsheetConvertEnabled(config)) throw new Error('Invalid spreadsheet conversion request.')
      const { source, path: input } = parsed.data
      if (extname(input).toLowerCase() !== '.xlsx' || input.startsWith('@original/')) throw new Error('Provide a new .xlsx destination.')
      const sourcePath = managedFilePath(source, policy) ?? (isManagedReadException(source, policy) ? await realpath(resolve(config.workspaceDir, source)) : null)
      if (!sourcePath) throw new Error('Source file access denied by task policy.')
      const format = extname(policy.attachmentNamesByPath?.get(sourcePath) ?? sourcePath).slice(1).toLowerCase()
      if (!isSpreadsheetFormat(format)) throw new Error('Unsupported spreadsheet format.')
      const requested = managedWriteTarget(input, policy)
      if (!requested) throw new Error('The default conversation output folder is unavailable.')
      const external = !!policy.allowExternalSaveAs && !!externalEditCandidate(requested, policy)
      const { path, requiresApproval } = access(requested, external)
      const check = async () => {
        signal?.throwIfAborted()
        workspace?.assertCurrent()
        config.assertToolCurrent?.()
        if (safe(requested, external) !== path) throw new Error('Output path changed.')
        if (managedFilePath(source, policy) !== sourcePath &&
          !(isManagedReadException(source, policy) && await realpath(resolve(config.workspaceDir, source)) === sourcePath)) throw new Error('Source file access denied by task policy.')
      }
      await check()
      try { await lstat(path); throw new Error('A file already exists at the destination. Choose a new filename.') }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
      if (requiresApproval && !await config.authorizeTool({ toolName: 'file_save_as', input: { path } })) throw new Error('Spreadsheet conversion was not approved.')
      await check()
      const bytes = await readManagedFileContents(sourcePath, ATTACHMENT_DOCUMENT_PARSE_MAX_BYTES, true)
      await check()
      const output = Buffer.from(await config.convertSpreadsheet!(bytes, format, signal))
      await check()
      if (!external) await mkdir(dirname(path), { recursive: true })
      if (await realpath(dirname(path)) !== dirname(path)) throw new Error('Output folder changed.')
      const temporary = join(dirname(path), `.csep-spreadsheet-${randomUUID()}.tmp`)
      const handle = await open(temporary, 'wx', 0o600)
      let info
      try {
        try { await handle.writeFile(output); await handle.sync(); info = await handle.stat({ bigint: true }) }
        finally { await handle.close() }
        await check()
        await link(temporary, path)
      } finally { await unlink(temporary).catch(() => undefined) }
      await register(path, output, info)
      return { content: [{ type: 'text' as const, text: JSON.stringify({ path, sourceFormat: format, format: 'xlsx', warning: 'VISIBLE_DATA_COPY_FORMULAS_AND_STYLING_MAY_BE_LOST' }) }], details: undefined }
    },
  })
  const pdfExportTool = !config.disableTools && pdfExportEnabled(policy) && defineTool({
    name: PDF_EXPORT_TOOL,
    label: '导出 PDF 文档',
    description: 'Create a new local PDF from Markdown, including Chinese text, headings, lists, and tables. Use a new .pdf path, or a filename for the default conversation output folder. The tool returns the saved path and page count. Existing documents are preserved. Images use their alternative text. Use this tool for new PDF reports and deliverables.',
    parameters: Type.Object({ path: Type.String({ minLength: 1, maxLength: 1024 }), markdown: Type.String({ minLength: 1, maxLength: maxBytes }) }, { additionalProperties: false }),
    async execute(_id, raw, signal) {
      const parsed = pdfExportInput.safeParse(raw)
      if (!parsed.success || !parsed.data.markdown.trim() || parsed.data.markdown.includes('\0')) throw new Error('Provide a .pdf path and non-empty Markdown.')
      const { path: input, markdown } = parsed.data
      textBytes(markdown)
      if (extname(input).toLowerCase() !== '.pdf' || input.startsWith('@original/')) throw new Error('Provide a new .pdf path.')
      const requested = managedWriteTarget(input, policy)
      if (!requested) throw new Error('The default conversation output folder is unavailable.')
      const external = !!policy.allowExternalSaveAs && !!externalEditCandidate(requested, policy)
      const { path, requiresApproval } = access(requested, external)
      const check = () => {
        signal?.throwIfAborted()
        workspace?.assertCurrent()
        config.assertToolCurrent?.()
        if (safe(requested, external) !== path) throw new Error('Output path changed.')
      }
      check()
      try { await lstat(path); throw new Error('A file already exists at the PDF destination. Choose a new filename.') }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
      if (requiresApproval && !await config.authorizeTool({ toolName: 'file_save_as', input: { path } })) throw new Error('PDF export was not approved.')
      check()
      const { bytes, pages } = await renderPdf(markdown, basename(path, extname(path)), signal)
      check()
      if (!external) await mkdir(dirname(path), { recursive: true })
      if (await realpath(dirname(path)) !== dirname(path)) throw new Error('Output folder changed.')
      const temporary = join(dirname(path), `.csep-pdf-${randomUUID()}.tmp`)
      const handle = await open(temporary, 'wx', 0o600)
      let info
      try {
        try { await handle.writeFile(bytes); await handle.sync(); info = await handle.stat({ bigint: true }) }
        finally { await handle.close() }
        check()
        try { await link(temporary, path) }
        catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new Error('A file already exists at the PDF destination. Choose a new filename.')
          throw error
        }
      } finally { await unlink(temporary).catch(() => undefined) }
      await register(path, bytes, info)
      return { content: [{ type: 'text' as const, text: JSON.stringify({ path, pages }) }], details: undefined }
    },
  })
  const deliveryFiles = scheduledTextDeliveryEnabled(config) ? new Map(config.scheduledTextDeliverables!.map(file => [file.id, file])) : null
  const scheduledDeliveryTool = deliveryFiles && defineTool({
    name: SCHEDULED_TEXT_DELIVERY_TOOL,
    label: '保存定时任务文本成果',
    description: 'Save a planned UTF-8 text deliverable (up to 128 KiB) by ID in this scheduled run. The host chooses the workspace and planned path. Pass the complete content, not a path or an attachment. Reuse the returned relative path when verifying or submitting the file.',
    parameters: Type.Object({ deliverableId: Type.Union([...deliveryFiles.keys()].map(id => Type.Literal(id))),
      content: Type.String({ maxLength: maxBytes }) }, { additionalProperties: false }),
    async execute(_id, input, signal) {
      const parsed = scheduledTextInput.safeParse(input)
      if (!parsed.success) throw new Error('请仅提供本节点的交付物 ID（deliverableId）和完整文本（content），不要提供文件路径。')
      const file = deliveryFiles.get(parsed.data.deliverableId)
      if (!file || !isSafeDeliveryPath(file.path) || !isManagedTextPath(file.path)) throw new Error('此交付物不可通过文本保存工具写入。')
      if (file.contentPolicy === 'empty' && parsed.data.content !== '') throw new Error('此交付物必须为 0 字节，请提交空字符串。')
      await write(file.path, parsed.data.content, signal, false)
      return { content: [{ type: 'text' as const, text: JSON.stringify({ deliverableId: file.id, path: file.path }) }], details: undefined }
    },
  })
  return [defineTool({
    ...baseWrite,
    description: 'Save or replace a complete UTF-8 text file up to 128 KiB when encoded. Supports NUL in text. For larger new text files, binary files, or unsupported formats, use run_python if available. Do not split a file across write calls.',
    async execute(_id, input, signal) {
      const requested = managedWriteTarget(input.path, policy)
      if (!requested) throw new Error('The default conversation output folder is unavailable.')
      let path = await saveNewExternal(requested, input.content, signal)
      if (!path) {
        const file = await target(requested, signal)
        path = await write(file.input, input.content, signal, file.selected, file.existing)
      }
      return { content: [{ type: 'text', text: `File saved: ${path}` }], details: undefined }
    },
  }), defineTool({
    ...baseEdit,
    promptGuidelines: [...(baseEdit.promptGuidelines ?? []), 'When the user has already provided the exact file path and replacement text, use edit directly rather than calling read just to select the file.'],
    async execute(id, input, signal, onUpdate, ctx) {
      const file = await target(input.path, signal)
      const path = safe(file.input, file.selected, 'edit')
      const existing = file.existing ?? await read(path)
      if (text.decode(existing.bytes).includes('\0') || input.edits.some(edit => edit.oldText.includes('\0') || edit.newText.includes('\0'))) {
        throw new Error(unsupportedNul)
      }
      if (file.external) {
        // Approve the proposed replacements before matching them against a file the model cannot read directly.
        const preview = (key: 'oldText' | 'newText') => input.edits.length === 1 ? input.edits[0][key]
          : input.edits.map((edit, index) => `[${index + 1}]\n${edit[key]}`).join('\n\n')
        signal?.throwIfAborted()
        if (!await config.authorizeTool({ toolName: 'file_edit_once', input: { path, before: preview('oldText'), after: preview('newText') } })) {
          throw new Error('File change was not approved.')
        }
        signal?.throwIfAborted()
      }
      const edit = createEditToolDefinition(config.workspaceDir, { operations: {
        access: async () => undefined,
        readFile: async () => existing.bytes,
        writeFile: async (_path, content) => { await write(file.input, content, signal, file.selected, existing, file.external, 'edit') },
      } })
      const result = await edit.execute(id, input, signal, onUpdate, ctx)
      return file.external ? { ...result, details: undefined } : result
    },
  }), ...(scheduledDeliveryTool ? [scheduledDeliveryTool] : []), ...(pdfExportTool ? [pdfExportTool] : []), ...(spreadsheetConvertTool ? [spreadsheetConvertTool] : [])] as const
}
