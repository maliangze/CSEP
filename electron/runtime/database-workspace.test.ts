import { test } from 'node:test'
import * as assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ConnectorStore, type ConnectorEncryption } from '../data/connector-store'
import { ConnectorProcessDirectories } from '../data/connector-process-directories'
import { createConnectorRegistry } from '../bootstrap/create-connectors'
import { randomUUID } from 'node:crypto'
import { DatabaseWorkspaceRuntime } from './database-workspace'

const binary = process.env.CSEP_TEST_DATABASE_BINARY

test('Oracle writable queries require approval and cannot run in scheduled tasks', async () => {
  const scope = { enterpriseId: 'enterprise', memberId: 'member' }
  const credentials = { type: 'oracle' as const, host: 'localhost', port: 1521, serviceName: 'FREEPDB1',
    user: 'writer', password: 'secret', readOnly: false }
  const runtime = new DatabaseWorkspaceRuntime({
    read: async () => ({ revision: randomUUID(), connectedAt: Date.now(), credentials }), write: async () => {},
  }, { run: async () => { throw new Error('Must not start a database process') } }, () => scope, 'db-mcp-server')
  const command = (await runtime.binding(scope))!.commands![0]!
  assert.equal(command.evaluateCommand?.(['query', 'SELECT 1 FROM DUAL'])?.kind, 'approval')
  assert.equal(command.evaluateCommand?.(['query', 'DELETE FROM ledger'])?.kind, 'approval')
  assert.equal(command.evaluateCommand?.(['health', ''])?.kind, 'read')
  assert.equal(command.evaluateCommand?.(['schema', ''])?.kind, 'read')
  assert.match(await command.reference('database'), /query 也需要确认/)
  assert.match((await command.schema('database')).text, /SQL，需要确认/)
  await assert.rejects(command.execute(['query', 'SELECT 1 FROM DUAL'], '', undefined, true), /只读账号/)
  await assert.rejects(command.execute(['describe', "ledger' OR '1'='1"], ''), /Oracle 表名/)
  await assert.rejects(command.execute(['describe', 'other.schema.ledger'], ''), /Oracle 表名/)
  credentials.readOnly = true
  const readOnly = (await runtime.binding(scope))!.commands![0]!
  assert.equal(readOnly.evaluateCommand?.(['query', 'SELECT 1 FROM DUAL'])?.kind, 'read')
  assert.equal(readOnly.evaluateCommand?.(['execute', 'DELETE FROM ledger']), undefined)
  runtime.cancel()
})

test('Oracle describes columns for writable and schema-qualified read-only accounts', {
  skip: !binary || !process.env.CSEP_TEST_ORACLE_PORT,
}, async t => {
  const root = await mkdtemp(join(process.env.CSEP_TEST_TEMP ?? tmpdir(), 'csep-oracle-'))
  const scope = { enterpriseId: 'oracle-test', memberId: 'member' }
  const credentials = { type: 'oracle' as const, host: '127.0.0.1', port: Number(process.env.CSEP_TEST_ORACLE_PORT),
    serviceName: 'FREEPDB1', user: 'csep', password: process.env.CSEP_TEST_ORACLE_PASSWORD ?? '', readOnly: false }
  const table = `CSEP_TEST_${randomUUID().replaceAll('-', '').slice(0, 8).toUpperCase()}`
  const runtime = new DatabaseWorkspaceRuntime(new ConnectorStore(root, {
    available: () => true, encrypt: value => value, decrypt: value => value,
  }, 'database'), new ConnectorProcessDirectories(root, 'database'), () => scope, binary)
  let created = false
  t.after(async () => {
    try {
      if (created) {
        await runtime.connect(scope, credentials)
        const command = (await runtime.binding(scope))!.commands![0]!
        assert.equal((await command.execute(['execute', `DROP TABLE ${table}`], root)).isError, false)
      }
    } finally { runtime.cancel(); await rm(root, { recursive: true, force: true }) }
  })
  await runtime.connect(scope, credentials)
  assert.match((await runtime.state(scope)).notice!, /查询和写入时都需要确认/)
  assert.match((await runtime.localAuthorization(scope))!.command!.instructions.execute, /不能在定时任务中查询/)
  let command = (await runtime.binding(scope))!.commands![0]!
  assert.equal((await command.execute(['execute', `CREATE TABLE ${table} (id INTEGER, amount INTEGER)`], root)).isError, false)
  created = true
  let result = await command.execute(['describe', table.toLowerCase()], root)
  assert.equal(result.isError, false, result.text)
  assert.match(result.text, /AMOUNT/)
  assert.equal((await command.execute(['execute', `GRANT SELECT ON ${table} TO csep_ro`], root)).isError, false)
  await assert.rejects(runtime.connect(scope, { ...credentials, readOnly: true }), /未能验证/)
  await runtime.connect(scope, { ...credentials, user: 'csep_ro', password: process.env.CSEP_TEST_ORACLE_READ_PASSWORD ?? '', readOnly: true })
  command = (await runtime.binding(scope))!.commands![0]!
  assert.equal(command.evaluateCommand?.(['describe', `csep.${table.toLowerCase()}`])?.kind, 'read')
  result = await command.execute(['describe', `csep.${table.toLowerCase()}`], root)
  assert.equal(result.isError, false, result.text)
  assert.match(result.text, /AMOUNT/)
})

test('database connector downloads once and manages SQLite reads and writes', { skip: !binary }, async t => {
  const { DatabaseSync } = await import('node:sqlite')
  const root = await mkdtemp(join(process.env.CSEP_TEST_TEMP ?? tmpdir(), 'csep-database-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const scope = { enterpriseId: 'enterprise', memberId: 'member' }
  let current = scope
  let downloads = 0
  const source = Uint8Array.from(await readFile(binary!))
  const encryption: ConnectorEncryption = { available: () => true, encrypt: value => Buffer.from(value).toString('base64'),
    decrypt: value => Buffer.from(value, 'base64').toString() }
  const registry = createConnectorRegistry({ userDataDir: root, resourcesPath: root, encryption, packaged: false,
    currentScope: () => current, open: async () => {}, request: async url => {
      assert.ok(String(url).startsWith('https://github.com/FreePeak/db-mcp-server/releases/download/'))
      downloads += 1
      return new Response(source)
    } })
  t.after(() => registry.cancel())
  const path = join(root, 'ledger.sqlite')
  const sqlite = new DatabaseSync(path)
  sqlite.exec('CREATE TABLE ledger (amount INTEGER); INSERT INTO ledger VALUES (42);')
  sqlite.close()
  const provider = await registry.provider('database')
  assert.equal(downloads, 0)
  const connect = async (readOnly: boolean) => {
    await provider.connect(scope, { type: 'sqlite', databasePath: path, readOnly })
    const state = await provider.state(scope)
    assert.equal(state.status, 'connected')
    assert.equal(state.readOnly, readOnly)
  }
  await connect(true)
  await assert.rejects(provider.connect(scope, { type: 'sqlite', databasePath: join(root, 'missing.sqlite'), readOnly: false }), /SQLite 数据库文件/)
  assert.equal((await provider.state(scope)).readOnly, true)
  let command = (await registry.bindingFor('database', scope))!.commands![0]!
  assert.match((await command.execute(['query', 'SELECT amount FROM ledger'], root)).text, /42/)
  assert.match((await command.execute(['schema', ''], root)).text, /ledger/)
  assert.match((await command.execute(['describe', 'ledger'], root)).text, /Table ledger/)
  assert.equal((await command.execute(['query', 'DELETE FROM ledger'], root)).isError, true)
  assert.equal(command.evaluateCommand?.(['execute', 'DELETE FROM ledger']), undefined)
  await assert.rejects(command.execute(['execute', 'DELETE FROM ledger'], root), /只读/)
  await connect(false)
  await assert.rejects(command.execute(['query', 'SELECT 1'], root), /变化/)
  command = (await registry.bindingFor('database', scope))!.commands![0]!
  assert.equal(command.evaluateCommand?.(['execute', 'INSERT INTO ledger VALUES (12)'])?.kind, 'approval')
  assert.equal((await command.execute(['execute', 'INSERT INTO ledger VALUES (12)'], root)).isError, false)
  assert.equal((await command.execute(['query', 'DELETE FROM ledger'], root)).isError, true)
  assert.match((await command.execute(['query', 'SELECT sum(amount) AS total FROM ledger'], root)).text, /54/)
  current = { enterpriseId: 'enterprise', memberId: 'other' }
  await assert.rejects(command.execute(['query', 'SELECT 1'], root), /Connector account changed/)
  current = scope
  await provider.disconnect(scope)
  assert.equal(await registry.bindingFor('database', scope), undefined)
  assert.equal(downloads, 1)
})

test('database connection rejects missing SQLite files before saving credentials', async t => {
  const root = await mkdtemp(join(process.env.CSEP_TEST_TEMP ?? tmpdir(), 'csep-database-state-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const scope = { enterpriseId: 'enterprise', memberId: 'member' }
  const store = new ConnectorStore(root, { available: () => true, encrypt: value => value, decrypt: value => value }, 'database')
  const runtime = new (await import('./database-workspace')).DatabaseWorkspaceRuntime(store,
    new ConnectorProcessDirectories(root, 'database'), () => scope, process.execPath)
  await assert.rejects(runtime.connect(scope, { type: 'sqlite', databasePath: join(root, 'missing.sqlite'), readOnly: true }), /SQLite 数据库文件/)
  assert.equal((await runtime.state(scope)).status, 'disconnected')
})
