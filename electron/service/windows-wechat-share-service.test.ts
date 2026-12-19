import * as assert from 'node:assert/strict'
import { test } from 'node:test'
import type { WindowsWechatShareStatus } from '../../src/shared/windows-wechat-share-contracts'
import type { TaskOwnerScope } from '../data/scope-path'
import { AppError } from '../errors/app-error'
import { WindowsWechatShareService, type ReportWindowsWechatShareProgress } from './windows-wechat-share-service'

const disabled: WindowsWechatShareStatus = { status: 'disabled', installed: false, certificateAvailable: false, message: 'disabled' }
const enabled: WindowsWechatShareStatus = { status: 'enabled', installed: true, certificateAvailable: false, message: 'enabled' }

test('construction and settings status reads do not install or remove the share target', async () => {
  let reads = 0
  const service = new WindowsWechatShareService({ currentScope: () => ({ memberId: 'u', enterpriseId: 'e' }) }, {
    inspect: async () => { reads++; return disabled },
    install: async () => assert.fail('unexpected install'),
    uninstall: async () => assert.fail('unexpected uninstall'),
    openCertificate: async () => assert.fail('unexpected certificate viewer'),
  })
  assert.equal(reads, 0)
  assert.deepEqual(await service.status(), disabled)
  assert.equal(reads, 1)
})

test('signed-out clients cannot install or remove the share target', async () => {
  const service = new WindowsWechatShareService({ currentScope: () => null }, {
    inspect: async () => assert.fail('unexpected read'),
    install: async () => assert.fail('unexpected install'),
    uninstall: async () => assert.fail('unexpected uninstall'),
    openCertificate: async () => assert.fail('unexpected certificate viewer'),
  })
  const unauthorized = (error: unknown) => error instanceof AppError && error.code === 'AUTH_REQUIRED'
  assert.throws(() => service.status(), unauthorized)
  await assert.rejects(service.enable(), unauthorized)
  await assert.rejects(service.disable(), unauthorized)
  await assert.rejects(service.openCertificate(), unauthorized)
  await assert.rejects(service.cancelSigning(), unauthorized)
})

test('a pending install blocks duplicate enable and disable; a failure allows a later explicit retry', async () => {
  const scope: TaskOwnerScope = { memberId: 'u', enterpriseId: 'e' }
  let rejectInstall!: (reason: Error) => void
  let reportFirst: ReportWindowsWechatShareProgress | undefined
  const firstInstall = new Promise<WindowsWechatShareStatus>((_resolve, reject) => { rejectInstall = reject })
  let installs = 0
  let removals = 0
  let views = 0
  const service = new WindowsWechatShareService({ currentScope: () => scope }, {
    inspect: async () => disabled,
    install: async (_finish, report) => {
      if (++installs !== 1) return enabled
      reportFirst = report
      return firstInstall
    },
    uninstall: async () => { removals++; return disabled },
    openCertificate: async () => { views++; return true },
  })
  const installing = service.enable()
  assert.equal((await service.status()).status, 'busy')
  assert.deepEqual((await service.status()).progress, { phase: 'checking' })
  const download = { phase: 'downloading', receivedBytes: 120, totalBytes: 400 } as const
  assert.ok(reportFirst)
  reportFirst(download)
  assert.deepEqual((await service.status()).progress, download)
  assert.deepEqual((await service.enable()).progress, download)
  assert.equal((await service.disable()).status, 'busy')
  assert.equal(await service.openCertificate(), false)
  assert.equal(installs, 1)
  assert.equal(removals, 0)
  rejectInstall(new Error('Install failed'))
  await assert.rejects(installing, /Install failed/)
  reportFirst({ phase: 'signing' })
  assert.deepEqual(await service.status(), disabled)
  assert.equal(await service.openCertificate(), true)
  assert.equal(views, 1)
  assert.equal(installs, 1)
  assert.deepEqual(await service.enable(), enabled)
  assert.deepEqual(await service.disable(), disabled)
  assert.equal(removals, 1)
})
