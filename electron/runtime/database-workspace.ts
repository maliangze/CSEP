import { randomUUID } from 'node:crypto'
import { realpath, stat } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import { z } from 'zod'
import { version } from '../../resources/database-mcp-release.json'
import { databaseCredentialsSchema, databaseTypeNames, type DatabaseCredentials, type ConnectorCredentials, type ConnectorState } from '../../src/shared/connectors'
import type { TaskOwnerScope } from '../data/scope-path'
import type { ConnectorStore } from '../data/connector-store'
import type { ConnectorProcessDirectories } from '../data/connector-process-directories'
import { WriteChain } from '../data/write-chain'
import { ConnectorInputError, type ConnectorBinding, type ConnectorCommandBinding, type ConnectorCommandResult, type ConnectorRuntimePort, type ConnectorStdioServer, type LocalConnectorAuthorization } from '../domain/connectors'
import { createMcpRuntime } from '../pi/sdk/pi-mcp-client'
import { mcpToolName } from '../common/mcp-tool-name'

const id = 'database'
const passwordKey = 'CSEP_DATABASE_PASSWORD'
const recordSchema = z.object({ revision: z.uuid(), connectedAt: z.number(), credentials: databaseCredentialsSchema }).strict()
const commandSchema = z.tuple([z.enum(['query', 'execute', 'describe', 'schema', 'health']), z.string().max(64000)])
const instructions = {
  reference: '查看数据库连接器操作说明，path 为 database。',
  schema: '查看数据库操作参数，path 为 database。',
  execute: '操作已连接的数据库。args 为 [操作, 参数]。schema 和 health 的参数为空字符串，describe 的参数为表名，query 的参数为只读 SQL，execute 的参数为待确认的写入 SQL。',
}
const commandDefinition: NonNullable<LocalConnectorAuthorization['command']> = { id, name: '数据库', instructions }
const tools = {
  query: '只读 SQL',
  execute: '写入 SQL',
  describe: '表名，可包含 schema',
  schema: '空字符串，返回数据库结构',
  health: '空字符串，检查连接',
}
type Operation = keyof typeof tools

async function sqlitePath(path: string): Promise<string> {
  if (!isAbsolute(path)) throw new ConnectorInputError('请选择已有的 SQLite 数据库文件。')
  let resolved: string
  try {
    resolved = await realpath(path)
    if (!(await stat(resolved)).isFile()) throw new Error('Expected regular file')
  } catch { throw new ConnectorInputError('无法访问 SQLite 数据库文件，请重新选择。') }
  // FreePeak builds a file URI from this path without escaping its delimiters.
  if (/[%?#]/.test(resolved)) throw new ConnectorInputError('SQLite 文件路径不能包含 %、? 或 #。')
  return resolved
}

export class DatabaseWorkspaceRuntime implements ConnectorRuntimePort {
  private lease = new AbortController()
  private readonly writes = new WriteChain()
  private verifying?: AbortSignal

  constructor(
    private readonly store: Pick<ConnectorStore, 'read' | 'write'>,
    private readonly directories: Pick<ConnectorProcessDirectories, 'run'>,
    private readonly currentScope: () => TaskOwnerScope | null,
    private readonly executable?: string,
  ) {}

  private current(scope: TaskOwnerScope, signal: AbortSignal): boolean {
    const owner = this.currentScope()
    return !signal.aborted && owner?.enterpriseId === scope.enterpriseId && owner.memberId === scope.memberId
  }

  private assertCurrent(scope: TaskOwnerScope, signal: AbortSignal): void {
    if (!this.current(scope, signal)) throw new ConnectorInputError('数据库连接已取消或已变化。')
  }

  private async call(scope: TaskOwnerScope, credentials: DatabaseCredentials, operation: Operation, input: string, signal: AbortSignal, verifying = false): Promise<ConnectorCommandResult> {
    const binary = this.executable
    if (!binary) throw new ConnectorInputError('当前系统暂无数据库连接组件。')
    this.assertCurrent(scope, signal)
    const shortCall = verifying || operation === 'health'
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(shortCall ? 15_000 : 35_000)])
    const mysqlDescribe = operation === 'describe' && (credentials.type === 'mysql' || credentials.type === 'mariadb')
    const oracleDescribe = operation === 'describe' && credentials.type === 'oracle'
    const serverOperation = mysqlDescribe || oracleDescribe ? 'query' : operation
    // Oracle enforces read-only by rejecting write-capable accounts, unlike other engines.
    const readOnly = credentials.readOnly || serverOperation === 'query' && !verifying && credentials.type !== 'oracle'
    const base = { id: 'active', read_only: readOnly, max_rows: 200, connect_timeout: 8, query_timeout: 25 }
    const env: Record<string, string> = {}
    let connection
    if (credentials.type === 'sqlite') {
      connection = { ...base, type: 'sqlite', database_path: await sqlitePath(credentials.databasePath) }
    } else {
      const type = credentials.type === 'timescaledb' ? 'postgres' : credentials.type === 'mariadb' ? 'mysql' : credentials.type
      const fields = credentials.type === 'oracle' ? { service_name: credentials.serviceName } : { name: credentials.database }
      connection = { ...base, ...fields, type, host: credentials.host, port: credentials.port, user: credentials.user,
        ...(credentials.password ? { password_env: passwordKey } : {}) }
      if (credentials.password) env[passwordKey] = credentials.password
    }
    env.DB_CONFIG = JSON.stringify({ connections: [connection] })
    const params: Record<string, unknown> = { database: base.id }
    if (mysqlDescribe) {
      const segments = input.split('.')
      const table = segments.pop()
      if (!table || segments.length > 1 || segments.length && segments[0] !== credentials.database) {
        throw new ConnectorInputError('请输入当前数据库中的表名。')
      }
      const encodedTable = Buffer.from(table, 'utf8').toString('hex')
      params.query = `SELECT COLUMN_NAME AS column_name, COLUMN_TYPE AS data_type, IS_NULLABLE AS is_nullable, COLUMN_DEFAULT AS column_default, COLUMN_KEY AS column_key, EXTRA AS extra FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = CONVERT(0x${encodedTable} USING utf8mb4) ORDER BY ORDINAL_POSITION`
    } else if (oracleDescribe) {
      const segments = input.split('.')
      if (segments.length > 2 || segments.some(segment => !/^[A-Za-z][A-Za-z0-9_$#]*$/.test(segment))) {
        throw new ConnectorInputError('请输入 Oracle 表名，可包含 schema。')
      }
      const table = segments.pop()!.toUpperCase()
      const owner = segments.length ? `'${segments[0]!.toUpperCase()}'` : "SYS_CONTEXT('USERENV', 'CURRENT_SCHEMA')"
      params.query = `SELECT column_name AS "column_name", data_type AS "data_type", data_length AS "data_length", nullable AS "is_nullable", data_default AS "column_default" FROM all_tab_columns WHERE owner = ${owner} AND table_name = '${table}' ORDER BY column_id`
    } else if (operation === 'query') params.query = input
    if (operation === 'execute') params.statement = input
    if (operation === 'describe' && !mysqlDescribe && !oracleDescribe) params.table = input
    return this.directories.run(scope, async directory => {
      this.assertCurrent(scope, deadline)
      env.DISABLE_LOGGING = 'true'
      const config: ConnectorStdioServer = {
        name: id, enabledTools: [serverOperation], timeoutMs: shortCall ? 12_000 : 30_000,
        transport: { type: 'stdio', command: binary, cwd: directory, env,
          args: ['-t', 'stdio', '--unified-tools', '-c', join(directory, 'config.json'), '-log-dir', directory] },
      }
      const runtime = await createMcpRuntime([config], directory, undefined, undefined, { signal: deadline, expectedVersion: version })
      try {
        this.assertCurrent(scope, deadline)
        const tool = runtime.tools.find(item => item.name === mcpToolName(id, serverOperation))
        if (!tool) throw new ConnectorInputError('数据库组件缺少所需工具。')
        const result = await tool.execute(randomUUID(), params, deadline)
        return { text: result.content.map(item => item.text).join('\n'), isError: result.details.isError,
          executionUncertain: result.details.executionUncertain, notExecuted: result.details.notExecuted }
      } finally { await runtime.dispose() }
    })
  }

  async state(scope: TaskOwnerScope): Promise<ConnectorState> {
    const signal = this.lease.signal
    const disconnected: ConnectorState = { id, status: 'disconnected', unavailable: !this.executable }
    if (!this.current(scope, signal)) return disconnected
    if (this.verifying === signal) return { id, status: 'authorizing', notice: '正在验证数据库连接。' }
    try {
      const record = recordSchema.safeParse(await this.store.read(scope))
      if (!this.current(scope, signal) || !record.success) return disconnected
      const { connectedAt, credentials } = record.data
      return { id, status: 'connected', connectedAt, readOnly: credentials.readOnly,
        accountLabel: databaseTypeNames[credentials.type], unavailable: !this.executable,
        notice: credentials.readOnly ? '只读查询已启用。'
          : credentials.type === 'oracle' ? '执行 Oracle SQL 查询和写入时都需要确认。定时查询请使用只读账号。'
            : '执行写入 SQL 时需要确认。' }
    } catch { return { id, status: 'error', error: '无法读取数据库连接状态。' } }
  }

  async connect(scope: TaskOwnerScope, value?: ConnectorCredentials): Promise<void> {
    const parsed = databaseCredentialsSchema.safeParse(value)
    if (!parsed.success) throw new ConnectorInputError('请填写有效的数据库连接信息。')
    const signal = this.lease.signal
    this.assertCurrent(scope, signal)
    this.verifying = signal
    try {
      const credentials = parsed.data.type === 'sqlite'
        ? { ...parsed.data, databasePath: await sqlitePath(parsed.data.databasePath) }
        : parsed.data
      const probe = credentials.type === 'oracle' ? 'SELECT 1 FROM DUAL'
        : credentials.type === 'sqlite' ? 'SELECT name FROM sqlite_schema LIMIT 1' : 'SELECT 1'
      const result = await this.call(scope, credentials, 'query', probe, signal, true).catch(() => undefined)
      this.assertCurrent(scope, signal)
      if (!result || result.isError) {
        throw new ConnectorInputError('未能验证数据库连接，请检查连接信息、网络和数据库账号权限。')
      }
      await this.writes.run(JSON.stringify(scope), async () => {
        this.assertCurrent(scope, signal)
        const previous = await this.store.read(scope)
        this.assertCurrent(scope, signal)
        await this.store.write(scope, { revision: randomUUID(), connectedAt: Date.now(), credentials })
        if (!this.current(scope, signal)) {
          await this.store.write(scope, previous ?? null)
          throw new ConnectorInputError('数据库连接已取消或已变化。')
        }
        this.cancel()
      })
    } finally { if (this.verifying === signal) this.verifying = undefined }
  }

  async disconnect(scope: TaskOwnerScope): Promise<void> {
    this.assertCurrent(scope, this.lease.signal)
    this.cancel()
    await this.writes.run(JSON.stringify(scope), () => this.store.write(scope, null))
  }

  async localAuthorization(scope: TaskOwnerScope): Promise<LocalConnectorAuthorization | undefined> {
    const record = await this.readBindingRecord(scope)
    if (!record) return undefined
    const oracleWritable = record.credentials.type === 'oracle' && !record.credentials.readOnly
    const execute = oracleWritable
      ? 'Oracle 可写账号查询和写入 SQL 均需确认，不能在定时任务中查询；定时查询请连接只读账号。'
      : '只读访问已连接的数据库。args 为 [操作, 参数]。query 接收只读 SQL，describe 接收表名，schema 和 health 接收空字符串。'
    return { revision: record.revision, command: { ...commandDefinition, instructions: { ...instructions, execute } } }
  }

  private readBindingRecord(scope: TaskOwnerScope) {
    const lease = this.lease.signal
    return this.writes.run(JSON.stringify(scope), async () => {
      if (!this.executable || !this.current(scope, lease)) return
      const record = recordSchema.safeParse(await this.store.read(scope))
      if (record.success && this.current(scope, lease)) return { ...record.data, lease }
    })
  }

  async binding(scope: TaskOwnerScope): Promise<ConnectorBinding | undefined> {
    const binding = await this.readBindingRecord(scope)
    if (!binding) return
    const { credentials, revision, lease } = binding
    const oracleWritable = credentials.type === 'oracle' && !credentials.readOnly
    const commandInstructions = oracleWritable ? { ...instructions,
      execute: `${instructions.execute} Oracle 可写账号的 query 也需要确认；定时查询请使用只读账号。`,
    } : instructions
    const command: ConnectorCommandBinding = {
      ...commandDefinition,
      instructions: commandInstructions,
      reference: async () => commandInstructions.execute,
      schema: async () => ({ text: JSON.stringify({ ...tools,
        ...(oracleWritable ? { query: 'SQL，需要确认' } : {}),
        ...(credentials.readOnly ? { execute: undefined } : {}),
      }), isError: false }),
      evaluateCommand: args => {
        const parsed = commandSchema.safeParse(args)
        if (!parsed.success) return
        const [operation, input] = parsed.data
        if (operation !== 'execute' && !(oracleWritable && operation === 'query')) return { kind: 'read' }
        if (!credentials.readOnly && input.trim()) return {
          kind: 'approval', summary: { kind: 'database-write', database: databaseTypeNames[credentials.type], statement: input },
        }
      },
      execute: async (args, _workspace, source, scheduled) => {
        const parsed = commandSchema.safeParse(args)
        if (!parsed.success) throw new ConnectorInputError('请通过 database_schema 查看数据库工具参数。')
        const [operation, input] = parsed.data
        const signal = source ? AbortSignal.any([lease, source]) : lease
        this.assertCurrent(scope, signal)
        if (scheduled && oracleWritable && operation === 'query') {
          throw new ConnectorInputError('Oracle 可写账号的 SQL 需要确认，定时查询请连接只读账号。')
        }
        if (operation === 'execute' && (credentials.readOnly || scheduled)) throw new ConnectorInputError('当前连接或运行模式仅允许只读查询。')
        if ((operation === 'query' || operation === 'execute' || operation === 'describe') && !input.trim()) {
          throw new ConnectorInputError('请输入 SQL 或表名。')
        }
        return this.call(scope, credentials, operation, input, signal)
      },
    }
    return { revision, servers: [], fetch, commands: [command] }
  }

  cancel(): void {
    this.lease.abort()
    this.lease = new AbortController()
  }
}
