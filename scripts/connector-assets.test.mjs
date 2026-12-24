import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { unzipSync } from 'fflate'
import { createConnectorBundle } from './connector-assets.mjs'
import { connectorArtifactPlan } from './verify-connector-assets.mjs'
import { createCadgenBundle } from './cadgen-assets.mjs'
import { open as openZip } from 'yauzl'

test('connector bundles preserve licenses, publish all targets and detect corruption', async t => {
  const root = await mkdtemp(join(process.env.CSEP_TEST_TEMP ?? tmpdir(), 'connector-bundles-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const input = join(root, 'input')
  const output = join(root, 'connector-assets')
  await mkdir(input)
  await writeFile(join(input, 'tool'), 'native fixture')
  await writeFile(join(input, 'tool.exe'), 'native fixture')
  await writeFile(join(input, 'dws-skills.zip'), 'fixture skills')
  await writeFile(join(input, 'LICENSE'), 'fixture notice')
  let first
  for (const [platform, arch] of [['win32', 'x64'], ['darwin', 'x64'], ['darwin', 'arm64']]) {
    const components = []
    for (const id of ['dingtalk', 'feishu', 'wecom', 'cad-toolbox', 'database']) {
      const component = await createConnectorBundle({ id, version: '1.0.0', binary: 'tool' }, input, output, platform, arch)
      components.push(component)
      first ??= component
    }
    await writeFile(join(output, `${platform}-${arch}.json`), JSON.stringify({ schemaVersion: 1, components }))
  }
  assert.equal((await connectorArtifactPlan(root, { required: true })).length, 15)
  const zip = unzipSync(await readFile(join(output, first.archive)))
  assert.equal(Buffer.from(zip.LICENSE).toString(), 'fixture notice')
  await writeFile(join(output, first.archive), 'tampered')
  await assert.rejects(connectorArtifactPlan(root, { required: true }), /missing or unsafe/)
})

test('missing component sets cannot be published as a complete release', async t => {
  const root = await mkdtemp(join(process.env.CSEP_TEST_TEMP ?? tmpdir(), 'connector-missing-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  assert.deepEqual(await connectorArtifactPlan(root), [])
  await assert.rejects(connectorArtifactPlan(root, { required: true }), { code: 'ENOENT' })
  await mkdir(join(root, 'connector-assets'))
  await writeFile(join(root, 'connector-assets/win32-x64.json'), JSON.stringify({ schemaVersion: 1, components: [] }))
  await assert.rejects(connectorArtifactPlan(root, { required: true }), /Invalid connector manifest/)
})

test('packaging excludes CLI payloads and the trusted manifest is produced before app signing', async () => {
  const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'))
  assert.ok(!pkg.build.extraResources.some(item => /dws-skills/.test(item.from)))
  const hook = await readFile(new URL('./speech-after-pack.cjs', import.meta.url), 'utf8')
  assert.match(hook, /afterConnectorPack/)
  assert.doesNotMatch(hook, /afterDingTalkPack|afterFeishuPack|afterWecomPack/)
})

test('database packaging rejects invalid offline input without fetching or staging an executable', async t => {
  const { databaseRelease, prepareDatabase } = await import('./database-assets.mjs')
  const root = await mkdtemp(join(process.env.CSEP_TEST_TEMP ?? tmpdir(), 'database-archive-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const output = join(root, 'output')
  const request = () => assert.fail('An explicit local input must not silently fall back to the network')
  const [name, size] = databaseRelease.targets['win32-x64']
  await assert.rejects(prepareDatabase(output, 'win32', 'x64', request, 'relative'), /must be absolute/)
  await assert.rejects(prepareDatabase(output, 'win32', 'x64', request, root), { code: 'ENOENT' })
  await writeFile(join(root, name), 'too short')
  await assert.rejects(prepareDatabase(output, 'win32', 'x64', request, root), /file or size/)
  await writeFile(join(root, name), Buffer.alloc(size))
  await assert.rejects(prepareDatabase(output, 'win32', 'x64', request, root), /checksum mismatch/)
  await assert.rejects(readFile(join(output, 'db-mcp-server.exe')), { code: 'ENOENT' })
})

test('CAD bundle includes Python and wheels and signs native wheel entries with an updated RECORD', async t => {
  const { zipSync, strToU8 } = await import('fflate')
  const root = await mkdtemp(join(process.env.CSEP_TEST_TEMP ?? tmpdir(), 'cadgen-bundle-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const input = join(root, 'runtime')
  await mkdir(join(input, 'python'), { recursive: true })
  await mkdir(join(input, 'python/__pycache__'))
  await mkdir(join(input, 'wheels'))
  await writeFile(join(input, 'uvx.exe'), 'uv launcher')
  await writeFile(join(input, 'LICENSE'), 'license')
  await writeFile(join(input, 'python/python.exe'), 'python')
  await writeFile(join(input, 'python/__pycache__/module.pyc'), 'build-host bytecode')
  const wheel = 'test-1.0.0-cp313-win_amd64.whl'
  const macNode = Uint8Array.from([0xcf, 0xfa, 0xed, 0xfe, 0x01, 0x02, 0x03, 0x04])
  await writeFile(join(input, 'wheels', wheel), zipSync({
    'native.pyd': strToU8('MZnative'), 'test.dist-info/RECORD': strToU8('native.pyd,,\n'),
    'playwright/driver/node': [macNode, { os: 3, attrs: (0o100755 << 16) >>> 0 }],
    'playwright/driver/script': [strToU8('#!/bin/sh\n'), { os: 3, attrs: (0o100755 << 16) >>> 0 }],
  }))
  const component = await createCadgenBundle(input, join(root, 'output'), 'win32', 'x64', async path => {
    await writeFile(path, Buffer.concat([await readFile(path), Buffer.from('-signed')]))
  })
  const files = unzipSync(await readFile(join(root, 'output', component.archive)))
  const signedWheel = unzipSync(files['wheels/' + wheel])
  assert.equal(Buffer.from(signedWheel['native.pyd']).toString(), 'MZnative-signed')
  assert.deepEqual(Buffer.from(signedWheel['playwright/driver/node']), Buffer.concat([Buffer.from(macNode), Buffer.from('-signed')]))
  assert.equal(Buffer.from(signedWheel['playwright/driver/script']).toString(), '#!/bin/sh\n')
  assert.match(Buffer.from(signedWheel['test.dist-info/RECORD']).toString(), /native.pyd,sha256=.+,15/)
  const signedPath = join(root, 'signed.whl')
  await writeFile(signedPath, files['wheels/' + wheel])
  const zip = await new Promise((resolve, reject) => openZip(signedPath, { lazyEntries: true }, (error, value) => error ? reject(error) : resolve(value)))
  try {
    const modes = new Map()
    await new Promise((resolve, reject) => {
      zip.on('error', reject)
      zip.on('end', resolve)
      zip.on('entry', entry => { modes.set(entry.fileName, entry.externalFileAttributes >>> 16); zip.readEntry() })
      zip.readEntry()
    })
    assert.equal(modes.get('playwright/driver/node') & 0o777, 0o755)
    assert.equal(modes.get('playwright/driver/script') & 0o777, 0o755)
  } finally { zip.close() }
  assert.ok(component.files.some(file => file.name === 'python/python.exe' && file.executable))
  assert.ok(component.files.every(file => !file.name.includes('__pycache__')))
})
