import { randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import { z } from 'zod'
import type { ConnectorState } from '../../src/shared/connectors'
import { logger } from '../common/logger'
import type { ConnectorStore } from '../data/connector-store'
import type { TaskOwnerScope } from '../data/scope-path'
import { WriteChain } from '../data/write-chain'
import { ConnectorInputError, type ConnectorBinding, type ConnectorRuntimePort, type ConnectorStdioServer, type LocalConnectorAuthorization,
  type ConnectorWorkspaceOutput } from '../domain/connectors'
import { probeMcpServer } from '../pi/sdk/pi-mcp-client'
import { cadgenEnvironment, cadgenUvArgs, cadgenVersion, findUvx, prepareCadgenEnvironment } from './cadgen-environment'
import { cadgenJobSchema, runCadgenPython, type CadgenJob } from './cadgen-python'

const id = 'cad-toolbox'
const version = cadgenVersion
const recordSchema = z.object({ revision: z.uuid(), connectedAt: z.number(), cadgenVersion: z.literal(version) })
const missingUv = 'CAD 运行组件尚未准备完成，请点击连接以下载组件。'
const cancelled = 'CAD 建模工具箱连接已取消。'
const probeTimeoutMs = 45_000
const log = logger.child('cadgen-workspace')
const disconnected = { id, status: 'disconnected', notice: '用本机 cadgen 环境建模，在对话中查看 STEP 模型。' } as const
const command = {
  id, name: 'CAD 建模工具箱', requiresWorkspaceOutput: true,
  instructions: {
    reference: '读取 build123d 建模和 cadgen 工程图的工作流，path=workflow。',
    schema: '读取 CAD 建模任务的 JSON Schema，path=build。',
    execute: '通过本机 uvx 运行 build123d 和 cadgen Python 脚本，交付源脚本及 STEP 或工程图 PDF。先读 workflow，args=["build", JSON 字符串]。',
  },
} as const
const workflow = [
  '用 build123d 编写一份独立的 Python 脚本。在 cad_toolbox_execute 传 ["build", JSON 字符串]，JSON 包含 name、code、formats。',
  '脚本通过 uvx 在本机临时工作目录运行。STEP 用 build123d.export_step(shape, "part.step") 导出。文件名可自定义，STEP 支持 .step 或 .stp，PDF 支持 .pdf，扩展名不区分大小写。每种声明的格式只在当前工作目录直接导出一个文件。需要 PDF 时用 cadgen.eng_drawing 的 Sheet 和 eng_drawing。',
  '工程图示例：from cadgen.eng_drawing import Sheet, eng_drawing；构建 Sheet(size="A4")，用 sheet.three_views(shape, iso=True) 排视图，将 Sheet 作为 @eng_drawing(out="drawing.pdf") 装饰函数的返回值，并调用该函数。注意使用实际 API，示例见 README。',
  '完整螺旋螺纹和密集重复特征的精确投影可能超过两分钟。常规螺纹工程图用单独的出图几何保留外形、孔位和倒角，省去螺旋牙型。内螺纹可用 View.hole(center, diameter, thread="M10×1.5 RH", thru=True) 标注。按零件的实际规格、旋向、通孔或深度填写，并用 View.dim 标注关键尺寸。',
  '已有 STEP 时，只请求 ["pdf"] 并保留原 STEP。首次同时交付完整螺纹 STEP 和工程图时，先请求 ["step"] 导出完整实体，再单独请求 ["pdf"]，避免投影超时影响 STEP 交付。若明确要求图中显示完整牙型，优先从可读取的现有 STEP 导入几何，并只对需要详细牙型的视图使用完整几何。',
  'formats 可填 ["step"]、["pdf"] 或 ["step","pdf"]。只登记声明的文件及原始 Python 脚本，最终交付文件按 name 参数命名。脚本以当前用户权限执行，建模请使用本次请求提供的参数和临时目录。',
  '执行成功后以工具返回的文件清单为准。已登记的 STEP 会在这条回复中显示交互式预览。在回复中说明交付结果即可。正式生产前需复核工程图尺寸、公差及适用标准。',
].join('\n')

async function publishResult(output: ConnectorWorkspaceOutput, name: string, bytes: Uint8Array, extension: string, signal: AbortSignal) {
  for (let version = 1; version <= 100; version++) {
    const suffix = version === 1 ? '' : ' - ' + version
    try { return await output.publish(name + suffix + '.' + extension, bytes, signal) }
    catch (error) {
      if (signal.aborted || (error as NodeJS.ErrnoException)?.code !== 'EEXIST') throw error
    }
  }
  throw new ConnectorInputError('同名 CAD 文件过多，请使用另一个模型名称。')
}

function server(executable: string): ConnectorStdioServer {
  return {
    name: 'cadgen',
    transport: { type: 'stdio', command: executable, cwd: tmpdir(),
      args: [...cadgenUvArgs, 'cadgen', 'mcp'],
      env: { ...cadgenEnvironment(executable), CADGEN_MCP_PRESENTATION: 'text' } },
    enabledTools: ['cad_show'], timeoutMs: probeTimeoutMs,
  }
}

export class CadgenWorkspaceRuntime implements ConnectorRuntimePort {
  private readonly writes = new WriteChain()
  private lease = new AbortController()
  private preparing?: AbortSignal

  constructor(private readonly store: Pick<ConnectorStore, 'read' | 'write'>,
    private readonly currentScope: () => TaskOwnerScope | null,
    private readonly executable = findUvx, private readonly probe = probeMcpServer,
    private readonly build = runCadgenPython,
    private readonly prepare = prepareCadgenEnvironment) {}
  private current(scope: TaskOwnerScope, lease = this.lease.signal): boolean {
    const owner = this.currentScope()
    return !lease.aborted && owner?.enterpriseId === scope.enterpriseId && owner.memberId === scope.memberId
  }

  async state(scope: TaskOwnerScope): Promise<ConnectorState> {
    const lease = this.lease.signal
    if (!this.current(scope, lease)) return disconnected
    if (this.preparing === lease) return { id, status: 'preparing', notice: '正在准备 CAD 建模环境，首次下载可能需要几分钟。' }
    try {
      const record = recordSchema.safeParse(await this.store.read(scope))
      if (!this.current(scope, lease) || !record.success) return disconnected
      const command = await this.executable()
      if (!this.current(scope, lease)) return disconnected
      return command
        ? { id, status: 'connected', connectedAt: record.data.connectedAt, notice: '生成的 STEP 模型可在对话中查看。' }
        : { id, status: 'error', error: missingUv, canDisconnect: true }
    } catch { return { id, status: 'error', error: '无法读取 CAD 建模工具箱连接状态。' } }
  }

  async connect(scope: TaskOwnerScope): Promise<void> {
    const lease = this.lease.signal
    const check = (): void => {
      if (!this.current(scope, lease)) throw new ConnectorInputError(cancelled)
    }
    await this.writes.run(id, async () => {
      check()
      this.preparing = lease
      const command = await this.executable()
      check()
      if (!command) throw new ConnectorInputError(missingUv)
      try { await this.prepare(command, lease) }
      catch (error) { check(); throw error }
      check()
      const deadline = AbortSignal.timeout(probeTimeoutMs)
      try { await this.probe(server(command), tmpdir(), version, AbortSignal.any([lease, deadline])) }
      catch {
        check()
        log.warn('CAD MCP validation failed', { timedOut: deadline.aborted })
        throw new ConnectorInputError(deadline.aborted
          ? '启动 CAD 服务超时，请重试连接。'
          : `CAD 环境已准备，但 cadgen MCP ${version} 启动或校验失败，请重试连接。`)
      }
      check()
      const previous = await this.store.read(scope)
      check()
      await this.store.write(scope, { revision: randomUUID(), connectedAt: Date.now(), cadgenVersion: version })
      if (!this.current(scope, lease)) {
        await this.store.write(scope, previous ?? null)
        throw new ConnectorInputError(cancelled)
      }
      this.cancel()
    }).finally(() => { if (this.preparing === lease) this.preparing = undefined })
  }

  async disconnect(scope: TaskOwnerScope): Promise<void> {
    if (!this.current(scope)) throw new ConnectorInputError(cancelled)
    this.cancel()
    await this.writes.run(id, () => this.store.write(scope, null))
  }

  async localAuthorization(scope: TaskOwnerScope): Promise<LocalConnectorAuthorization | undefined> {
    const signal = this.lease.signal
    if (!this.current(scope, signal) || this.preparing === signal) return
    const record = recordSchema.safeParse(await this.store.read(scope))
    if (record.success && this.current(scope, signal) && this.preparing !== signal) {
      return { revision: record.data.revision, command }
    }
  }

  async binding(scope: TaskOwnerScope): Promise<ConnectorBinding | undefined> {
    const signal = this.lease.signal
    const authorization = await this.localAuthorization(scope)
    if (!authorization || !this.current(scope, signal)) return
    const executable = await this.executable()
    if (!executable || !this.current(scope, signal)) return
    return {
      revision: authorization.revision, servers: [], fetch,
      commands: [{
        ...command,
        reference: async path => {
          signal.throwIfAborted()
          if (path !== 'workflow') throw new ConnectorInputError('使用 workflow 读取 CAD 工作流。')
          return workflow
        },
        schema: async path => {
          signal.throwIfAborted()
          if (path !== 'build') throw new ConnectorInputError('使用 build 读取 CAD 参数规范。')
          return { text: JSON.stringify(z.toJSONSchema(cadgenJobSchema)), isError: false }
        },
        execute: async (args, _workspace, taskSignal, scheduled, output) => {
          if (scheduled || !output || !this.current(scope, signal)) throw new ConnectorInputError(cancelled)
          const active = taskSignal ? AbortSignal.any([signal, taskSignal]) : signal
          let job: CadgenJob
          try {
            if (args.length !== 2 || args[0] !== 'build') throw new Error('Invalid tool action')
            job = cadgenJobSchema.parse(JSON.parse(args[1]!))
            if (new Set(job.formats).size !== job.formats.length) throw new Error('Duplicate formats')
          } catch { throw new ConnectorInputError('请按 build schema 提供脚本、文件名和输出格式。') }
          const artifacts = await this.build(job, active, executable)
          const saved: string[] = []
          const registered: string[] = []
          const files = [...artifacts, { format: 'py', bytes: Buffer.from(job.code, 'utf8') }]
          for (const artifact of files) {
            try {
              active.throwIfAborted()
              if (!this.current(scope, signal)) throw new ConnectorInputError(cancelled)
              const result = await publishResult(output, job.name, artifact.bytes, artifact.format, active)
              saved.push(result.path)
              if (result.registered) registered.push(result.path)
            } catch (error) {
              if (!saved.length) throw error
              break
            }
          }
          const status = saved.length === files.length
            ? registered.length === saved.length ? 'ok' : 'registration_incomplete'
            : 'partial'
          return { text: JSON.stringify({ status, outputFiles: saved, registeredFiles: registered }), isError: status !== 'ok' }
        },
      }],
    }
  }

  cancel(): void {
    this.lease.abort()
    this.lease = new AbortController()
  }
}
