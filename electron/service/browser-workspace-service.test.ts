import * as assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'
import { browserWorkspaceCommand, browserWorkspaceViewport, type BrowserWorkspaceHostCommand, type BrowserWorkspaceViewport } from '../../src/shared/browser-workspace'
import type { TaskReadView } from '../../src/shared/types'
import { BrowserWorkspaceService } from './browser-workspace-service'

const owner = { enterpriseId: 'enterprise', memberId: 'member' }
const bounds = { x: 100, y: 110, width: 400, height: 350 }

function work(id: string, overrides: Partial<TaskReadView> = {}): TaskReadView {
  return {
    id, title: id, prompt: '', ownerId: owner.memberId, ownerEnterpriseId: owner.enterpriseId,
    status: 'completed', workDir: null, createdAt: 0, startedAt: null, completedAt: null, error: null,
    files: [], logs: [], activeRunId: null, workType: { state: 'resolved', kind: 'conversation' }, ...overrides,
  }
}

function fixture(get = async (id: string) => work(id)) {
  let generation = 1
  const commands: BrowserWorkspaceHostCommand[] = []
  const presented: BrowserWorkspaceViewport[] = []
  const service = new BrowserWorkspaceService({
    command: (_owner, input) => {
      commands.push(input)
      return { revision: 1, activeId: 1, reveal: 0, handoff: false, tabs: [{
        id: 1, title: '\u202eBearer fixture-title-value',
        url: 'https://example.com/items?id=123&accessToken=fixture-access&X-Amz-Signature=fixture-signature&next=https%3A%2F%2Fexample.org%2Freturn%3Fid%3D42%26session_key%3Dfixture-session#fixture-fragment',
        loading: false, error: null, zoomPercent: 100, canGoBack: false, canGoForward: false,
      }] }
    },
    viewport: (_owner, input) => presented.push(input),
  }, () => owner, { get }, () => generation)
  return { service, commands, presented, nextGeneration: () => { generation++ } }
}

test('draft browsing and scheduled login controls are isolated', async () => {
  const { service } = fixture()
  const draft = 'chat-draft-' + randomUUID()
  const run = 'run-login-' + randomUUID()
  await service.command({ taskId: draft, command: { action: 'new' } })
  await service.command({ taskId: draft, command: { action: 'releaseLogin' } })
  await service.command({ taskId: run, command: { action: 'cancelRunLogin' } })
  await service.command({ taskId: run, command: { action: 'confirmHandoff' } })
  assert.equal(browserWorkspaceCommand.safeParse({ taskId: run, command: { action: 'checkRunLogin' } }).success, false)
  await assert.rejects(service.command({ taskId: run, command: { action: 'new' } }))
  await assert.rejects(service.command({ taskId: draft, command: { action: 'cancelRunLogin' } }))
})

test('a late releaseLogin never revokes a newer viewport attach on the same login task', async () => {
  let releaseGate!: () => void
  let calls = 0
  const { presented } = fixture()
  const slow = new BrowserWorkspaceService(
    {
      command: () => ({ revision: 1, activeId: 1, reveal: 0, handoff: false, tabs: [] }),
      viewport: (_owner, input) => presented.push(input),
    },
    () => owner,
    { get: async id => work(id) },
    () => 1,
    async () => {
      if (++calls === 1) await new Promise<void>(resolve => { releaseGate = resolve })
      return true
    },
  )
  const taskId = 'schedule-login-fixture'
  const token = randomUUID()
  const lateRelease = slow.command({ taskId, command: { action: 'releaseLogin' } })
  await slow.command({ taskId, command: { action: 'attach', token } })
  releaseGate()
  await lateRelease
  slow.viewport({ taskId, token, bounds })
  assert.deepEqual(presented, [{ taskId, token, bounds }])
})

test('binds viewport geometry to the authorized task and renderer token until release', async () => {
  const { service, presented } = fixture()
  const position = { taskId: 'task', token: randomUUID(), bounds }
  service.viewport(position)
  assert.deepEqual(presented, [])
  await service.command({ taskId: position.taskId, command: { action: 'attach', token: position.token } })
  service.viewport({ ...position, taskId: 'other' })
  service.viewport({ ...position, token: randomUUID() })
  assert.deepEqual(presented, [])
  service.viewport(position)
  service.viewport({ ...position, bounds: null })
  service.viewport(position)
  assert.equal(presented.length, 3, 'a temporary modal hide keeps the binding')
  service.viewport({ ...position, bounds: null, release: true })
  service.viewport(position)
  assert.equal(presented.length, 4, 'a released token cannot reattach the view')
})

test('rejects a late binding when the pane has gone away or another attachment wins', async () => {
  let resume!: (task: TaskReadView) => void
  const lookup = new Promise<TaskReadView>(resolve => { resume = resolve })
  const { service, commands, presented } = fixture(id => id === 'task' ? lookup : Promise.resolve(work(id)))
  const previous = { taskId: 'task', token: randomUUID(), bounds }
  const next = { taskId: 'next', token: randomUUID(), bounds }
  const pending = service.command({ taskId: previous.taskId, command: { action: 'attach', token: previous.token } })
  service.viewport({ ...previous, bounds: null, release: true })
  await service.command({ taskId: next.taskId, command: { action: 'attach', token: next.token } })
  resume(work(previous.taskId))
  await assert.rejects(pending, { code: 'INVALID_STATE' })
  service.viewport(previous)
  service.viewport(next)
  assert.deepEqual(commands.map(command => command.taskId), ['next'])
  assert.deepEqual(presented, [next])
})

test('drops operations across same-member reauthentication and stops immediately during session cleanup', async () => {
  let resume!: (task: TaskReadView) => void
  const lookup = new Promise<TaskReadView>(resolve => { resume = resolve })
  const { service, commands, presented, nextGeneration } = fixture(id => id === 'old' ? lookup : Promise.resolve(work(id)))
  const position = { taskId: 'task', token: randomUUID(), bounds }
  await service.command({ taskId: position.taskId, command: { action: 'attach', token: position.token } })
  service.viewport(position)
  const outdated = service.command({ taskId: 'old', command: { action: 'new' } })
  service.suspend()
  await assert.rejects(service.command({ taskId: position.taskId, command: { action: 'new' } }), { code: 'AUTH_REQUIRED' })
  nextGeneration()
  resume(work('old'))
  await assert.rejects(outdated, { code: 'AUTH_REQUIRED' })
  service.viewport(position)
  assert.deepEqual(presented, [position, { ...position, bounds: null, release: true }])
  assert.deepEqual(commands.map(input => input.command.action), ['state'])
  await service.command({ taskId: position.taskId, command: { action: 'new' } })
  assert.equal(commands.at(-1)?.command.action, 'new')
})

test('verifies resource ownership and projects a sanitized browser toolbar state', async () => {
  const { service, commands } = fixture(async id => work(id, id === 'foreign' ? { ownerEnterpriseId: 'other' } : {}))
  await assert.rejects(service.command({ taskId: 'foreign', command: { action: 'state' } }), { code: 'NOT_FOUND' })
  assert.deepEqual(commands, [])
  const { tabs } = await service.command({ taskId: 'task', command: { action: 'state' } })
  assert.equal(tabs[0]?.title, 'Bearer [redacted]')
  const address = new URL(tabs[0]!.url)
  assert.equal(address.searchParams.get('id'), '123')
  assert.equal(address.searchParams.get('next'), 'https://example.org/return?id=42')
  assert.equal(address.hash, '')
  assert.doesNotMatch(address.href, /fixture/)
  assert.equal(browserWorkspaceCommand.safeParse({ taskId: 'invalid task id', command: { action: 'state' } }).success, false)
  assert.equal(browserWorkspaceViewport.safeParse({ taskId: 'task', token: randomUUID(), bounds, release: true }).success, false)
})
