import * as assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { compileFunction } from 'node:vm'
import * as ts from 'typescript'
import { z } from 'zod'
import { FORGOT_PASSWORD_OPEN_ERROR } from '../../src/shared/login-feedback'
import { windowCloseCommand } from '../../src/shared/window-close'
import { fileStorageCommand } from '../../src/shared/file-storage'
import { windowsWechatShareStatusSchema } from '../../src/shared/windows-wechat-share-contracts'
import { externalWebLink } from '../common/external-web-link'
import { AppError, appError } from '../errors/app-error'
import { INVOKE_CHANNELS, SEND_CHANNELS } from './channels'
import type { Route } from './router'

function setup(open: (url: string) => Promise<void>, channel: string = INVOKE_CHANNELS.MARKETPLACE_OPEN, webBaseUrl = 'https://sep.example.test') {
  const dependencies: Record<string, unknown> = {
    electron: { dialog: {}, shell: { openExternal: open } },
    'node:path': { isAbsolute: () => false },
    zod: { z },
    '../../common/config': { config: { SEP_WEB_BASE_URL: webBaseUrl } },
    '../../common/external-web-link': { externalWebLink },
    '../../common/logger': { logger: { child: () => ({ error() {}, warn() {}, info() {}, debug() {} }) } },
    '../../errors/app-error': { appError },
    '../../../src/shared/login-feedback': { FORGOT_PASSWORD_OPEN_ERROR },
    '../../../src/shared/window-close': { windowCloseCommand },
    '../../../src/shared/file-storage': { fileStorageCommand },
    '../../../src/shared/windows-wechat-share-contracts': { windowsWechatShareStatusSchema },
    '../../common/window-layout': {},
    '../channels': { INVOKE_CHANNELS, SEND_CHANNELS },
    '../router': {
      NO_INPUT: z.undefined(),
      route: (channel: string, schema: unknown, handle: unknown, options: object) => ({ channel, schema, handle, ...options }),
      listener: () => ({}),
    },
  }
  const filename = fileURLToPath(new URL('./routes/system.ts', import.meta.url))
  const source = ts.transpileModule(readFileSync(filename, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText
  const module = { exports: {} }
  compileFunction(source, ['require', 'exports', 'module'], { filename })(
    (id: string) => { assert.ok(Object.hasOwn(dependencies, id), id); return dependencies[id] }, module.exports, module,
  )
  const routes = (module.exports as { systemRoutes: Route[] }).systemRoutes
  const route = routes.find(item => item.channel === channel)
  assert.ok(route, `${channel} route must be registered`)
  return route
}

test('marketplace opens the configured SEP web page only from the trusted main frame without reading credentials or tasks', async () => {
  const calls: string[] = []
  const route = setup(async url => { calls.push(url) })
  assert.equal(route.trustedMainFrame, true)
  assert.equal(route.errorShape, 'ipc')
  assert.equal(route.schema.safeParse(undefined).success, true)
  for (const input of ['https://other.example', { url: 'file:///private' }, null, []]) {
    assert.equal(route.schema.safeParse(input).success, false)
  }
  const context = new Proxy({}, { get: () => assert.fail('Must not access credentials or task services') })
  const result = await route.handle(context as never, undefined as never)
  assert.deepEqual(result, { success: true })
  assert.deepEqual(calls, ['https://sep.example.test/marketplace'])
})

test('marketplace does not open invalid or credential-bearing SEP web URLs', async () => {
  for (const base of ['file:///private', 'https://user:password@sep.example.test', 'invalid']) {
    let calls = 0
    const route = setup(async () => { calls++ }, INVOKE_CHANNELS.MARKETPLACE_OPEN, base)
    await assert.rejects(() => Promise.resolve(route.handle({} as never, undefined as never)), { code: 'SERVICE_UNAVAILABLE' })
    assert.equal(calls, 0)
  }
})

test('marketplace opening failure has a readable error without exposing OS details', async () => {
  const route = setup(async () => { throw new Error('private browser command') })
  await assert.rejects(async () => route.handle({} as never, undefined as never), error => {
    assert.ok(error instanceof AppError)
    assert.equal(error.userMessage, '无法打开伙伴市场，请重试')
    assert.equal(error.code, 'SERVICE_UNAVAILABLE')
    return true
  })
})

test('password recovery opens the configured SEP web page without credentials or renderer input', async () => {
  for (const [base, expected] of [
    ['https://staging.example.test/?unrelated=1#anchor', 'https://staging.example.test/forgot-password'],
    ['http://localhost:3000', 'http://localhost:3000/forgot-password'],
  ]) {
    const calls: string[] = []
    const route = setup(async url => { calls.push(url) }, INVOKE_CHANNELS.AUTH_OPEN_FORGOT_PASSWORD, base)
    assert.equal(route.trustedMainFrame, true)
    assert.equal(route.errorShape, 'ipc')
    assert.equal(route.schema.safeParse(undefined).success, true)
    for (const input of ['https://other.example', { email: 'fixture@example.test' }, null]) {
      assert.equal(route.schema.safeParse(input).success, false)
    }
    const context = new Proxy({}, { get: () => assert.fail('Must not access credentials or task services') })
    assert.deepEqual(await route.handle(context as never, undefined as never), { success: true })
    assert.deepEqual(calls, [expected])
  }
})

test('password recovery rejects invalid or credential-bearing web URLs and reports browser failures', async () => {
  for (const base of ['file:///private', 'https://user:password@sep.example.test', 'invalid']) {
    let calls = 0
    const route = setup(async () => { calls++ }, INVOKE_CHANNELS.AUTH_OPEN_FORGOT_PASSWORD, base)
    await assert.rejects(() => Promise.resolve(route.handle({} as never, undefined as never)), {
      code: 'SERVICE_UNAVAILABLE', userMessage: FORGOT_PASSWORD_OPEN_ERROR,
    })
    assert.equal(calls, 0)
  }
  const route = setup(async () => { throw new Error('private browser command') }, INVOKE_CHANNELS.AUTH_OPEN_FORGOT_PASSWORD)
  await assert.rejects(() => Promise.resolve(route.handle({} as never, undefined as never)), {
    code: 'SERVICE_UNAVAILABLE', userMessage: FORGOT_PASSWORD_OPEN_ERROR,
  })
})
