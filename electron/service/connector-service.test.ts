import { test } from 'node:test'
import * as assert from 'node:assert/strict'
import { ConnectorService } from './connector-service'
import { AppError } from '../errors/app-error'
import { ConnectorRegistry } from '../runtime/connector-registry'
import type { TaskOwnerScope } from '../data/scope-path'
import type { ConnectorRuntimePort } from '../domain/connectors'
import type { ConnectorId } from '../../src/shared/connectors'

test('connector service forwards provider ID and authenticated scope for every action', async () => {
  let scope: TaskOwnerScope | null = { enterpriseId: 'company', memberId: 'person' }
  const calls: string[] = []
  const provider = (id: ConnectorId): ConnectorRuntimePort => ({ state: async owner => { calls.push(`state:${id}:${owner.memberId}`); return { id, status: 'disconnected' } }, connect: async owner => { calls.push(`connect:${id}:${owner.memberId}`) }, disconnect: async owner => { calls.push(`disconnect:${id}:${owner.memberId}`) }, cancel: () => {}, binding: async () => undefined })
  const registry = new ConnectorRegistry({ dingtalk: async () => provider('dingtalk'), feishu: async () => provider('feishu'), wecom: async () => provider('wecom'), douyin: async () => provider('douyin'), tmeet: async () => provider('tmeet'), qqmail: async () => provider('qqmail'), 'mail-assistant': async () => provider('mail-assistant'), kdocs: async () => provider('kdocs'), github: async () => provider('github'), yutong: async () => provider('yutong'), wangdiantong: async () => provider('wangdiantong'), 'cad-toolbox': async () => provider('cad-toolbox'), database: async () => provider('database') })
  const service = new ConnectorService({ currentScope: () => scope }, async () => registry)
  assert.equal((await service.state('feishu')).id, 'feishu')
  await service.connect('feishu'); await service.disconnect('dingtalk')
  assert.deepEqual(calls, ['state:feishu:person', 'connect:feishu:person', 'disconnect:dingtalk:person'])
  await service.connect('kdocs'); await service.disconnect('kdocs')
  assert.deepEqual(calls.slice(-2), ['connect:kdocs:person', 'disconnect:kdocs:person'])
  scope = null
  await assert.rejects(service.connect('feishu'))
  assert.equal(calls.length, 5)
})

test('GitHub credentials require a logged-in member, valid schema and the dedicated connection action', async () => {
  let scope: TaskOwnerScope | null = { enterpriseId: 'company', memberId: 'person' }
  const calls: unknown[] = []
  const credentials = { token: 'github_pat_private_fixture_123456789', readOnly: true }
  const runtime: ConnectorRuntimePort = { state: async () => ({ id: 'github', status: 'disconnected' }), connect: async (owner, input) => { calls.push([owner, input]) }, disconnect: async () => {}, cancel: () => {}, binding: async () => undefined }
  const service = new ConnectorService({ currentScope: () => scope }, async () => ({ provider: async id => { assert.equal(id, 'github'); return runtime },
    binding: async () => undefined, bindingFor: async () => undefined,
    scheduledCatalog: async () => ({ revision: null, catalog: { version: 1, connectors: [] } }), cancel: () => {} }))
  await assert.rejects(service.connect('github'))
  await assert.rejects(service.connectGitHub({ ...credentials, token: 'invalid' }))
  assert.equal(calls.length, 0)
  await service.connectGitHub(credentials)
  assert.deepEqual(calls, [[scope, credentials]])
  scope = null
  await assert.rejects(service.connectGitHub(credentials))
  assert.equal(calls.length, 1)
})

test('public Douyin link resolution requires an active CSEP member and drops a result for a previous member', async t => {
  let scope: TaskOwnerScope | null = null
  const url = 'https://v.douyin.com/example/'
  const id = '7715655394504314127'
  const response = (): Response => new Response(null, { status: 302, headers: { location: `https://www.iesdouyin.com/share/video/${id}/` } })
  const request = t.mock.method(globalThis, 'fetch', async () => response())
  const service = new ConnectorService({ currentScope: () => scope }, async () => { throw new Error('CLI must not be loaded') })
  const auth = (error: unknown): boolean => error instanceof AppError && error.code === 'AUTH_REQUIRED'
  await assert.rejects(service.resolveDouyinShare(url), auth)
  assert.equal(request.mock.callCount(), 0)
  scope = { enterpriseId: 'company', memberId: 'person' }
  assert.deepEqual(await service.resolveDouyinShare(url), { id })
  request.mock.mockImplementationOnce(async () => {
    scope = { enterpriseId: 'company', memberId: 'another' }
    return response()
  })
  await assert.rejects(service.resolveDouyinShare(url), auth)
  request.mock.mockImplementationOnce(async () => new Response(null, { status: 404 }))
  await assert.rejects(service.resolveDouyinShare(url), /未能从短链识别抖音作品/)
  request.mock.mockImplementationOnce(async () => { throw new Error('sensitive request details') })
  await assert.rejects(service.resolveDouyinShare(url), /暂时无法连接抖音解析短链/)
})
