import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, truncateSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { resolve } from 'node:path'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'
import yaml from 'js-yaml'
import { getConfig, validateConfiguration } from 'app-builder-lib/out/util/config/config.js'
import { Arch, DebugLogger } from 'builder-util'
import { normalizeOptions } from 'electron-builder/out/builder.js'
import { computeArchToTargetNamesMap } from 'app-builder-lib/out/targets/targetFactory.js'
import { createBuilderConfig } from './generate-builder-config.mjs'
import { afterMacNativePythonPack, verifyMacNativePythonPack, verifyMacScriptArchives } from './mac-native-python-assets.mjs'
import { checkMacNativeResults, macCrashSummaries, macFailureAnnotations } from './check-mac-native-results.mjs'
import signAdhoc from './mac-adhoc-sign.cjs'
import macPythonLock from '../electron/runtime/mac-native-python.lock.json' with { type: 'json' }
import macPowerShellLock from '../electron/runtime/mac-native-powershell.lock.json' with { type: 'json' }

const root = process.cwd()

test('release validates version notes before packaging and uses the same version source for publication', () => {
  const workflow = yaml.load(readFileSync(resolve(root, '.github/workflows/client-release.yml'), 'utf8'))
  const steps = workflow.jobs.validate.steps
  const checkIndex = steps.findIndex(step => step.run === 'npm run release:notes:check')
  assert.ok(checkIndex >= 0)
  assert.equal(steps[checkIndex].if, undefined)
  assert.ok(checkIndex < steps.findIndex(step => step.run === 'npm run test:packaging'))
  const pkg = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8'))
  assert.equal(pkg.scripts['release:notes:check'], 'node scripts/generate-release-notes.mjs --check-version')
  assert.ok(readFileSync(resolve(root, 'release-notes', `${pkg.version}.md`), 'utf8').trim())
})

test('release assembles once and gates production access and upload for each run mode', () => {
  const workflow = yaml.load(readFileSync(resolve(root, '.github/workflows/client-release.yml'), 'utf8'))
  assert.equal(workflow.jobs.assemble, undefined)
  const job = workflow.jobs.publish
  assert.deepEqual(job.needs, ['validate', 'preflight', 'build-mac', 'build-win', 'verify-win-native'])
  const steps = job.steps
  assert.deepEqual(steps.filter(step => step.uses === 'actions/download-artifact@v4').map(step => [step.with.name, step.with.path]), [
    ['sep-client-mac-arm64', 'release-mac-arm64'], ['sep-client-mac-x64', 'release-mac-x64'], ['sep-client-win', 'release-win'],
  ])
  const mergeIndex = steps.findIndex(step => step.run === 'node scripts/merge-mac-update-manifests.mjs release-mac-arm64/latest-mac.yml release-mac-x64/latest-mac.yml release-source/latest-mac.yml')
  const uploadIndex = steps.findIndex(step => step.name === 'Upload client files and publish manifests last')
  const prepareIndex = steps.findIndex(step => step.run === 'node scripts/prepare-download-update.mjs release-source stable release-prepared')
  assert.ok(mergeIndex >= 0 && mergeIndex < prepareIndex)
  assert.ok(prepareIndex >= 0 && prepareIndex < uploadIndex)
  for (const command of ['node scripts/verify-connector-assets.mjs release-source', 'node scripts/verify-update-manifest.mjs release-source --require-all-platforms']) {
    const index = steps.findIndex(step => step.run === command)
    assert.ok(index > mergeIndex && index < prepareIndex)
    assert.equal(steps[index].if, undefined)
  }
  assert.equal(steps[uploadIndex].run, 'node scripts/upload-download-update.mjs release-source release-prepared stable')
  const archive = steps.find(step => step.with?.name === 'sep-client-release-${{ github.run_id }}')
  const pullArchive = steps.find(step => step.id === 'server-pull-artifact')
  const pull = steps.find(step => step.name === 'Download and publish from the server')
  const publicCheck = steps.find(step => step.name === 'Verify the public update feed')
  assert.ok(steps.indexOf(publicCheck) > uploadIndex)
  assert.equal(steps.filter(step => step.uses === 'actions/upload-artifact@v4').length, 2)
  assert.equal(pullArchive.with['compression-level'], 0)
  assert.equal(pullArchive.with['retention-days'], 3)
  assert.equal(pullArchive.with.path, 'release-server-pull/')
  assert.equal(pullArchive.with.name, 'sep-client-server-pull-${{ github.run_id }}-${{ github.run_attempt }}')
  assert.ok(steps.indexOf(pullArchive) < steps.indexOf(pull))
  assert.equal(pull.env.GH_TOKEN, '${{ github.token }}')
  assert.equal(pull.env.SEP_PULL_ARTIFACT_ID, '${{ steps.server-pull-artifact.outputs.artifact-id }}')
  assert.equal(job.permissions['actions'], 'read')
  assert.equal(workflow.on.workflow_dispatch.inputs.transfer.default, 'server-pull')
  assert.deepEqual(workflow.on.workflow_dispatch.inputs.transfer.options, ['server-pull', 'ssh'])
  for (const [event, publish, expected, preflight, transfer] of [
    ['push', undefined, true, 'success', undefined], ['workflow_dispatch', true, true, 'success', 'server-pull'],
    ['workflow_dispatch', true, true, 'success', 'ssh'], ['workflow_dispatch', false, false, 'skipped', 'server-pull'],
  ]) {
    const context = { github: { event_name: event }, inputs: { publish, transfer }, always: () => true,
      env: { SEP_RELEASE_TRANSFER: transfer || 'server-pull' }, vars: { SEP_WINDOWS_NATIVE_DESKTOP: 'enabled' },
      needs: Object.fromEntries(job.needs.map(name => [name, { result: name === 'preflight' ? preflight : 'success' }])) }
    const evaluate = value => runInNewContext(value.replace(/^\$\{\{\s*|\s*\}\}$/g, ''), context, { timeout: 1000 })
    assert.equal(evaluate(job.if), true)
    context.needs['verify-win-native'].result = 'skipped'
    assert.equal(evaluate(job.if), !expected)
    context.vars.SEP_WINDOWS_NATIVE_DESKTOP = ''
    assert.equal(evaluate(job.if), !expected)
    context.vars.SEP_WINDOWS_NATIVE_DESKTOP = 'enabled'
    context.needs['verify-win-native'].result = 'success'
    assert.equal(evaluate(job.environment.name), expected ? 'sep-download-production' : 'sep-download-validation')
    assert.equal(evaluate(steps[uploadIndex].if), expected && transfer === 'ssh')
    assert.equal(evaluate(publicCheck.if), expected && transfer === 'ssh')
    assert.equal(evaluate(pullArchive.if), expected && transfer !== 'ssh')
    assert.equal(evaluate(pull.if), expected && transfer !== 'ssh')
    assert.equal(evaluate(archive.if), !expected)
    for (const dependency of job.needs) {
      for (const result of ['failure', 'cancelled']) {
        const previous = context.needs[dependency].result
        context.needs[dependency].result = result
        assert.equal(evaluate(job.if), false, `${event}: ${dependency} ${result} must block release`)
        context.needs[dependency].result = previous
      }
    }
  }
})

test('Windows release validates the same installed NSIS payload before publishing and keeps evidence out of downloads', () => {
  const { jobs } = yaml.load(readFileSync(resolve(root, '.github/workflows/client-release.yml'), 'utf8'))
  const build = jobs['build-win']
  assert.ok(build.steps.find(step => step.run === 'npm run package:ci:stable:win').env.SEP_WINDOWS_BUILD_RECEIPT)
  assert.equal(build.steps.find(step => step.with?.name === 'sep-native-windows-receipt').with['if-no-files-found'], 'error')
  const verify = jobs['verify-win-native']
  assert.equal(verify.needs, 'build-win')
  assert.ok(verify['runs-on'].includes('sep-disposable-desktop'))
  const install = verify.steps.at(-1)
  assert.match(install.run, /Get-FileHash[\s\S]*Start-Process[\s\S]*verify-installed-native-scripts\.mjs/)
  assert.match(install.run, /verify-installed-native-scripts\.mjs[\s\S]*MainWindowHandle[\s\S]*Responding/)
  assert.match(install.run, /\$client = Start-Process [^\n]*-WindowStyle Normal/)
  assert.match(install.run, /Test-Path -LiteralPath \$profileDir[\s\S]*\$install = Start-Process/)
  const preflight = jobs.validate.steps.find(step => step.name === 'Require the Windows installation gate for publication')
  for (const [event_name, publish, enabled, reject] of [['push', false, '', true], ['workflow_dispatch', true, '', true],
    ['workflow_dispatch', false, '', false], ['push', false, 'enabled', false]]) {
    assert.equal(runInNewContext(preflight.if, { github: { event_name }, inputs: { publish }, vars: { SEP_WINDOWS_NATIVE_DESKTOP: enabled } }), reject)
  }
  assert.equal(install['continue-on-error'], undefined)
  const check = jobs.publish.steps.findIndex(step => step.run?.includes('sha256sum --check --strict'))
  assert.ok(check >= 0 && check < jobs.publish.steps.findIndex(step => step.name === 'Merge platform artifacts'))
  assert.equal(jobs.publish.steps[check].env.EXPECTED_SHA256, install.env.EXPECTED_SHA256)
})

test('platform artifacts contain only downloadable release files without recompressing installers', () => {
  const workflow = yaml.load(readFileSync(resolve(root, '.github/workflows/client-release.yml'), 'utf8'))
  for (const [job, patterns] of [
    ['build-mac', ['*.dmg', '*.zip', '*.blockmap', 'latest-mac.yml', 'connector-assets/**']],
    ['build-win', ['*.exe', '*.blockmap', 'latest.yml', 'connector-assets/**']],
  ]) {
    const step = workflow.jobs[job].steps.find(step => step.uses === 'actions/upload-artifact@v4')
    assert.equal(step.with['compression-level'], 0)
    assert.equal(step.with['if-no-files-found'], 'error')
    assert.deepEqual(step.with.path.trim().split(/\r?\n/), patterns.map(pattern => `dist/local/stable/${pattern}`))
  }
  assert.equal(workflow.jobs.publish.steps.find(step => step.uses === 'actions/upload-artifact@v4').with['compression-level'], 0)
})

test('Electron download caches restore before npm installation and remain isolated by platform and lockfile', () => {
  const workflow = yaml.load(readFileSync(resolve(root, '.github/workflows/client-release.yml'), 'utf8'))
  assert.equal(workflow.env.ELECTRON_CACHE, '${{ github.workspace }}/.cache/electron')
  assert.equal(workflow.env.electron_config_cache, workflow.env.ELECTRON_CACHE)
  assert.equal(workflow.env.ELECTRON_BUILDER_CACHE, '${{ github.workspace }}/.cache/electron-builder')
  for (const job of ['validate', 'build-mac', 'build-win', 'publish']) {
    const steps = workflow.jobs[job].steps
    const cacheIndex = steps.findIndex(step => step.uses === 'actions/cache@v4' && step.with.key.startsWith('electron-downloads-'))
    const installIndex = steps.findIndex(step => step.run?.includes('npm ci'))
    assert.ok(cacheIndex >= 0 && cacheIndex < installIndex, `${job} must restore downloads before install scripts`)
    const cache = steps[cacheIndex]
    const prefix = job === 'build-mac'
      ? 'electron-downloads-v2-${{ runner.os }}-${{ runner.arch }}-${{ matrix.arch }}-'
      : 'electron-downloads-v1-${{ runner.os }}-${{ runner.arch }}-'
    assert.equal(cache.with.key, prefix + "${{ hashFiles('package-lock.json') }}")
    assert.equal(cache.with['restore-keys'].trim(), prefix)
    assert.deepEqual(cache.with.path.trim().split(/\r?\n/), ['${{ env.ELECTRON_CACHE }}', '${{ env.ELECTRON_BUILDER_CACHE }}'])
  }
})

test('Windows dependency installation clears inherited PowerShell modules without disabling install scripts', () => {
  const workflow = yaml.load(readFileSync(resolve(root, '.github/workflows/client-release.yml'), 'utf8'))
  const install = workflow.jobs['build-win'].steps.find(step => step.run?.includes('npm ci'))
  assert.equal(install.shell, 'cmd')
  assert.deepEqual(install.run.trim().split(/\r?\n/), ['set "PSModulePath="', 'npm ci'])
})

test('Windows install shell allows Node children to extract the pinned DingTalk archive with system modules', { skip: process.platform !== 'win32' }, t => {
  const workflow = yaml.load(readFileSync(resolve(root, '.github/workflows/client-release.yml'), 'utf8'))
  const install = workflow.jobs['build-win'].steps.find(step => step.run?.includes('npm ci'))
  const directory = mkdtempSync(resolve(tmpdir(), 'sep-windows-install-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const archive = resolve(root, 'node_modules/dingtalk-workspace-cli/assets/dws-windows-amd64.zip')
  const probe = resolve(directory, 'probe.cjs')
  writeFileSync(probe, [
    "const assert = require('node:assert/strict')",
    "const { spawnSync } = require('node:child_process')",
    'assert.equal(process.env.PSModulePath, undefined)',
    "const quote = value => \"'\" + value.replaceAll(\"'\", \"''\") + \"'\"",
    "const command = \"$ErrorActionPreference='Stop'; Expand-Archive -LiteralPath \" + quote(process.argv[2]) + ' -DestinationPath ' + quote(process.argv[3]) + '; (Get-Module Microsoft.PowerShell.Archive).Path'",
    "const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command], { encoding: 'utf8' })",
    'process.stdout.write(result.stdout ?? "")',
    'process.stderr.write(result.stderr ?? "")',
    'assert.equal(result.status, 0, result.stderr)',
    'assert.match(result.stdout, /WindowsPowerShell/i)',
  ].join('\n'))
  const executable = resolve(directory, 'extracted')
  const command = install.run.replace('npm ci', `"${process.execPath}" "${probe}" "${archive}" "${executable}"`)
  const batch = resolve(directory, 'install.cmd')
  writeFileSync(batch, `@echo off\r\nchcp 65001 >nul\r\n${command.trim().replace(/\r?\n/g, '\r\n')}\r\n`, 'utf8')
  const result = spawnSync(process.env.ComSpec ?? 'cmd.exe', ['/d', '/s', '/c', 'install.cmd'], {
    cwd: directory, encoding: 'utf8', timeout: 60000,
    env: { ...process.env, PSModulePath: resolve(process.env.ProgramFiles, 'PowerShell/7/Modules') },
  })
  assert.equal(result.status, 0, `${result.error ?? ''}\n${result.stdout}\n${result.stderr}`)
  assert.equal(readFileSync(resolve(executable, 'dws.exe')).subarray(0, 2).toString(), 'MZ')
})

test('release workflow allows 120 seconds per public artifact verification', () => {
  const workflow = yaml.load(readFileSync(resolve(root, '.github/workflows/client-release.yml'), 'utf8'))
  const step = workflow.jobs.publish.steps.find(step => step.name === 'Verify the public update feed')
  assert.equal(step.run, 'node scripts/test-update-feed.mjs https://sep.longdaoec.com/sep-client/stable/ --require-all-platforms --timeout-ms 120000')
})

test('release workflow builds macOS architectures in parallel without rebuilding the other architecture', () => {
  const workflow = yaml.load(readFileSync(resolve(root, '.github/workflows/client-release.yml'), 'utf8'))
  const job = workflow.jobs['build-mac']
  assert.equal(job['runs-on'], "${{ matrix.arch == 'arm64' && 'macos-26' || 'macos-15-intel' }}")
  assert.deepEqual(job.strategy.matrix.arch, ['arm64', 'x64'])
  assert.equal(job.strategy['max-parallel'], 2)
  assert.equal(job.strategy['fail-fast'], false)
  assert.equal(job.needs, 'mac-native')
  const pkg = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8'))
  const config = createBuilderConfig(pkg.build, 'stable')
  assert.match(pkg.scripts['package:ci:stable:mac'], /--mac$/)
  const command = job.steps.find(step => step.run?.startsWith('npm run package:ci:stable:mac'))
  assert.equal(command.run, 'npm run package:ci:stable:mac -- dmg zip --${{ matrix.arch }}')
  const ffmpeg = job.steps.find(step => step.name === 'Build pinned FFmpeg for macOS')
  const verifyFFmpeg = job.steps.find(step => step.name === 'Exercise the signed FFmpeg binaries from the macOS app')
  assert.ok(ffmpeg && verifyFFmpeg)
  assert.ok(job.steps.indexOf(ffmpeg) < job.steps.indexOf(command) && job.steps.indexOf(verifyFFmpeg) > job.steps.indexOf(command))
  assert.match(verifyFFmpeg.run, /codesign --verify --strict/)
  assert.match(verifyFFmpeg.run, /local-media-runtime\.test\.ts/)
  for (const arch of job.strategy.matrix.arch) {
    const options = normalizeOptions({ mac: ['dmg', 'zip'], [arch]: true })
    const [[platform, targets]] = options.targets
    const effective = computeArchToTargetNamesMap(targets, { platformSpecificBuildOptions: config.mac }, platform)
    assert.deepEqual([...effective], [[Arch[arch], ['dmg', 'zip']]])
  }
  const install = job.steps.findIndex(step => step.run === 'npm ci --include=optional')
  const speech = job.steps.findIndex(step => step.name === 'Verify locked target macOS speech runtime')
  assert.ok(install >= 0 && install < speech && speech < job.steps.indexOf(command))
  assert.equal(job.steps[speech].env.TARGET_ARCH, '${{ matrix.arch }}')
  assert.match(job.steps[speech].run, /verifySpeechNative\("node_modules", "darwin", process\.env\.TARGET_ARCH\)/)
  assert.ok(!job.steps.some(step => /\bnpm install\b/.test(step.run ?? '')))
  const lock = JSON.parse(readFileSync(resolve(root, 'package-lock.json'), 'utf8'))
  for (const arch of job.strategy.matrix.arch) {
    const native = lock.packages[`node_modules/sherpa-onnx-darwin-${arch}`]
    assert.deepEqual({ version: native.version, optional: native.optional, os: native.os, cpu: native.cpu },
      { version: lock.packages['node_modules/sherpa-onnx-node'].version, optional: true, os: ['darwin'], cpu: [arch] })
  }
  const upload = job.steps.find(step => step.uses === 'actions/upload-artifact@v4')
  assert.equal(upload.with.name, 'sep-client-mac-${{ matrix.arch }}')
})

test('macOS release tests native scripts and the retained WASI runtime from the package before upload', () => {
  const workflow = yaml.load(readFileSync(resolve(root, '.github/workflows/client-release.yml'), 'utf8'))
  const steps = workflow.jobs['build-mac'].steps
  const pack = steps.findIndex(step => step.run?.startsWith('npm run package:ci:stable:mac'))
  const wasi = steps.findIndex(step => step.name === 'Exercise signed bundled Python (macOS)')
  const native = steps.findIndex(step => step.name === 'Exercise bundled native script sandboxes (macOS)')
  const upload = steps.findIndex(step => step.uses === 'actions/upload-artifact@v4')
  assert.ok(pack >= 0 && pack < wasi && pack < native && wasi < upload && native < upload)
  assert.match(steps[wasi].run, /python-runtime-packaging\.mjs --smoke/)
  assert.match(steps[native].run, /SEP_MAC_NATIVE_PYTHON_TEST_RESOURCES[^\n]*\/\$\{paths\[0\]\}/)
  assert.match(steps[native].run, /test -f [^\n]*mac-native-python\.tar\.gz/)
  assert.match(steps[native].run, /test -f [^\n]*mac-native-powershell\.tar\.gz/)
  assert.match(steps[native].run, /check-mac-native-results\.mjs --run/)
  const standalone = yaml.load(readFileSync(resolve(root, '.github/workflows/mac-native-python-check.yml'), 'utf8'))
  assert.match(standalone.jobs.sandbox.steps.at(-1).run, /check-mac-native-results\.mjs --run/)
  assert.throws(() => checkMacNativeResults('# fail 0\n# cancelled 0\n# skipped 0\n# todo 0'), /one passing test/)
  assert.throws(() => checkMacNativeResults('# fail 0\n# cancelled 0\n# skipped 1\n# todo 0'), /skipped/)
})

test('both macOS architectures must pass without packaging before any installer is built', () => {
  const { jobs } = yaml.load(readFileSync(resolve(root, '.github/workflows/client-release.yml'), 'utf8'))
  const gate = jobs['mac-native']
  assert.deepEqual(gate.needs, ['validate', 'preflight'])
  assert.equal(gate.uses, './.github/workflows/mac-native-python-check.yml')
  const check = yaml.load(readFileSync(resolve(root, gate.uses), 'utf8'))
  for (const trigger of ['workflow_call', 'workflow_dispatch']) assert.ok(Object.hasOwn(check.on, trigger))
  assert.deepEqual(check.jobs.sandbox.strategy.matrix.include.map(row => row.arch).sort(), ['arm64', 'x64'])
  assert.equal(check.jobs.sandbox.strategy['fail-fast'], false)
  assert.doesNotMatch(JSON.stringify(check.jobs), /package:ci|electron-builder|build-local-media/)
  const evaluate = (job, needs, cancelled = false) => runInNewContext(job.if.replace(/^\$\{\{|\}\}$/g, ''), { needs, cancelled: () => cancelled })
  for (const result of ['success', 'skipped', 'failure', 'cancelled']) {
    assert.equal(evaluate(gate, { validate: { result: 'success' }, preflight: { result } }), ['success', 'skipped'].includes(result))
    assert.equal(evaluate(gate, { validate: { result }, preflight: { result: 'success' } }), result === 'success')
    for (const job of [jobs['build-mac'], jobs['build-win']]) {
      assert.equal(job.needs, 'mac-native')
      assert.equal(evaluate(job, { 'mac-native': { result } }), result === 'success')
      assert.equal(evaluate(job, { 'mac-native': { result } }, true), false)
    }
  }
})

test('macOS native evidence requires one complete passing run for both engines', () => {
  const names = [
    'native macOS Python delivers staged output but cannot read host samples, bind listeners or spawn children',
    'bundled macOS PowerShell delivers staged output but cannot read host samples, bind listeners or spawn children',
    'macOS python connects directly to a loopback service',
    'macOS powershell connects directly to a loopback service',
    'verified macOS python edits originals across directories without a directory grant',
    'verified macOS powershell edits originals across directories without a directory grant',
    'macOS native interpreters publish a new scheduled report once',
    'macOS direct scheduled interpreters update their originals and publish once',
    'native macOS direct journals confirm the same boot across profiles',
    'native macOS rejects read-only direct grants and preflight without modifying originals',
    'native macOS python modifies a direct original while protecting private files',
    'native macOS powershell modifies a direct original while protecting private files',
    'macOS python direct arrangement cancelled keeps original edits without publishing',
    'macOS python direct arrangement revoked keeps original edits without publishing',
    'macOS python direct arrangement logout keeps original edits without publishing',
    'macOS python direct arrangement root-replaced keeps original edits without publishing',
    'macOS python direct arrangement storage-changed keeps original edits without publishing',
    'macOS python direct arrangement permission-lost keeps original edits without publishing',
    'macOS python direct arrangement timed-out keeps original edits without publishing',
    'macOS powershell direct arrangement cancelled keeps original edits without publishing',
    'macOS powershell direct arrangement revoked keeps original edits without publishing',
    'macOS powershell direct arrangement logout keeps original edits without publishing',
    'macOS powershell direct arrangement root-replaced keeps original edits without publishing',
    'macOS powershell direct arrangement storage-changed keeps original edits without publishing',
    'macOS powershell direct arrangement permission-lost keeps original edits without publishing',
    'macOS powershell direct arrangement timed-out keeps original edits without publishing',
    'native macOS cancels tar and waits for close before cleanup',
    'native macOS python hands off one running script and delivers once',
    'native macOS powershell hands off one running script and delivers once',
    'verified macOS full-local python hands off and delivers once',
    'verified macOS full-local powershell hands off and delivers once',
    'native macOS python refuses an expired schedule after extraction',
    'native macOS powershell refuses an expired schedule after extraction',
    'native macOS python is stopped on timeout and never publishes partial output',
    'native macOS powershell is stopped on timeout and never publishes partial output',
    'native macOS python reaps an explicitly cancelled script without delivering output',
    'native macOS powershell reaps an explicitly cancelled script without delivering output',
    "native macOS python preserves another running interpreter's staged files",
    "native macOS powershell preserves another running interpreter's staged files",
  ]
  const passed = names.map((name, i) => `ok ${i + 1} - ${name}`).join('\r\n') + '\r\n# fail 0\r\n# cancelled 0\r\n# skipped 0\r\n# todo 0'
  const failed = `not ok 1 - ${names[0]}\n  ---\n  error: 'exit=null, signal=SIGABRT, checkpoint=entered; /private/user'\n  ...\n` +
    `not ok 2 - ${names[1]}\n  error: 'exit=1, signal=none; secret'\n# exit=42\nnot ok 3 - arbitrary text\n`
  assert.deepEqual(macFailureAnnotations(failed), [`${names[0]}; exit=null; SIGABRT; checkpoint=entered`, `${names[1]}; exit=1; none`])
  assert.equal(macFailureAnnotations(failed.replace('entered', 'private'))[0], `${names[0]}; exit=null; SIGABRT`)
  for (const checkpoint of ['uname', 'ctypes', 'icu']) {
    assert.equal(macFailureAnnotations(failed.replace('entered', checkpoint))[0], `${names[0]}; exit=null; SIGABRT; checkpoint=${checkpoint}`)
  }
  assert.deepEqual(macFailureAnnotations(passed), [])
  checkMacNativeResults(passed)
  assert.throws(() => checkMacNativeResults(`${passed}\n# fail 1`), /fail/)
  for (const name of names) {
    assert.throws(() => checkMacNativeResults(`${passed}\nok ${names.length + 1} - ${name}`), /one passing test/)
    assert.throws(() => checkMacNativeResults(passed.replace(name, 'missing')), /one passing test/)
  }
  assert.throws(() => checkMacNativeResults(passed.replace('ok 1', 'not ok 1')), /Failed/)
})

test('macOS crash summaries only classify recent reports from the real broker test worker', async t => {
  const dir = mkdtempSync(resolve(tmpdir(), 'csep-mac-reports-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const tap = '# CSEP macOS broker parent=42\r\n'
  const report = { procName: 'python3.12', parentPid: 42, termination: { namespace: 'SIGNAL' },
    threads: [{ triggered: true, frames: [{ imageIndex: 0 }, { imageIndex: 1 }, { imageIndex: 2 }] }],
    usedImages: [{ name: 'libignition.dylib' }, { name: 'dyld' }, { name: '/private/secret' }] }
  const write = (name, overrides) => writeFileSync(resolve(dir, name), `{"private":"data"}\n${JSON.stringify({ ...report, ...overrides })}`)
  write('python3.12-current.ips', {})
  write('python3.12-duplicate.ips', {})
  write('pwsh-unrelated.ips', { procName: 'pwsh', parentPid: 41 })
  write('pwsh-old.ips', { procName: 'pwsh' })
  utimesSync(resolve(dir, 'pwsh-old.ips'), 1, 1)
  write('pwsh-mismatch.ips', { procName: 'private' })
  write('pwsh-current.ips', { procName: 'pwsh', termination: { namespace: 'private' }, threads: [] })
  writeFileSync(resolve(dir, 'pwsh-incomplete.ips'), '{')
  assert.deepEqual(await macCrashSummaries(dir, '', 2000), [])
  assert.deepEqual(await macCrashSummaries(dir, tap, 2000).then(rows => rows.sort()),
    ['pwsh; termination=other; frames=other', 'python3.12; termination=SIGNAL; frames=libignition.dylib,dyld'])
})

test('a valid macOS Python archive does not mask a same-size PowerShell digest mismatch', async t => {
  const resources = mkdtempSync(resolve(tmpdir(), 'sep-mac-digest-'))
  t.after(() => rmSync(resources, { recursive: true, force: true }))
  const pin = (resource, data) => ({ resource, targets: { arm64: { size: data.length,
    sha256: createHash('sha256').update(data).digest('hex') } } })
  const py = pin(macPythonLock.resource, 'test-python')
  const ps = pin(macPowerShellLock.resource, 'test-pwsh')
  const check = () => verifyMacScriptArchives({ arch: 'arm64', resources }, py, ps)
  writeFileSync(resolve(resources, py.resource), 'test-python')
  writeFileSync(resolve(resources, ps.resource), 'test-pwsh')
  await check()
  writeFileSync(resolve(resources, ps.resource), 'bad!-pwsh')
  await assert.rejects(check(), /SHA-256 mismatch.*mac-native-powershell/)
})

test('macOS arm64 and x64 package probes require both native archives without any opt-in', async t => {
  const appOutDir = mkdtempSync(resolve(tmpdir(), 'csep-mac-python-package-'))
  t.after(() => rmSync(appOutDir, { recursive: true, force: true }))
  const mac = { electronPlatformName: 'darwin', appOutDir, packager: { appInfo: { productFilename: 'Package Probe' } } }
  const resources = resolve(appOutDir, 'Package Probe.app', 'Contents', 'Resources')
  mkdirSync(resources, { recursive: true })
  const python = resolve(resources, macPythonLock.resource)
  const powershell = resolve(resources, macPowerShellLock.resource)
  for (const arch of ['arm64', 'x64']) {
    const verify = () => verifyMacNativePythonPack({ ...mac, arch: Arch[arch] })
    await assert.rejects(verify(), { code: 'ENOENT', path: python })
    writeFileSync(python, 'not a valid archive')
    await assert.rejects(verify(), /Invalid packaged macOS Python archive/)
    truncateSync(python, macPythonLock.targets[arch].size)
    await assert.rejects(verify(), { code: 'ENOENT', path: powershell })
    writeFileSync(powershell, 'not a valid archive')
    await assert.rejects(verify(), /Invalid packaged macOS PowerShell archive/)
    truncateSync(powershell, macPowerShellLock.targets[arch].size)
    await assert.rejects(verify(), /SHA-256 mismatch.*mac-native-python/)
    rmSync(python)
    rmSync(powershell)
  }
  const windows = { ...mac, electronPlatformName: 'win32', arch: Arch.x64 }
  await afterMacNativePythonPack(windows)
  await verifyMacNativePythonPack(windows)
})

test('client packages exclude OpenMotion and releases do not require its assets', () => {
  const source = readFileSync(resolve(root, '.github/workflows/client-release.yml'), 'utf8')
  const workflow = yaml.load(source)
  const { build } = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8'))
  assert.doesNotMatch(source, /OPENMOTION_|openmotion-release\.mjs/)
  assert.doesNotMatch(JSON.stringify(build.extraResources), /openmotion/i)
  for (const hook of [build.beforePack, build.afterPack, build.afterSign]) {
    assert.doesNotMatch(readFileSync(resolve(root, hook), 'utf8'), /openmotion/i)
  }
  for (const job of ['build-mac', 'build-win']) {
    const steps = workflow.jobs[job].steps
    const pack = steps.findIndex(step => step.run?.startsWith('npm run package:ci:stable:'))
    const verify = steps.findIndex(step => step.name?.endsWith('package excludes OpenMotion'))
    const upload = steps.findIndex(step => step.uses === 'actions/upload-artifact@v4')
    assert.ok(pack >= 0 && pack < verify && verify < upload)
    assert.match(steps[verify].run, /\/openmotion/)
  }
})

test('release workflow restores versioned speech caches before unconditional verification on every build platform', () => {
  const workflow = yaml.load(readFileSync(resolve(root, '.github/workflows/client-release.yml'), 'utf8'))
  for (const job of ['validate', 'build-mac', 'build-win']) {
    const steps = workflow.jobs[job].steps
    const caches = steps.filter(step => step.uses === 'actions/cache@v4' && step.with.key.startsWith('speech-'))
    assert.equal(caches.length, 1, `${job} must have one speech cache`)
    const cache = caches[0]
    assert.equal(cache.with.key, "speech-v1-${{ runner.os }}-${{ hashFiles('resources/speech/sensevoice-int8/manifest.json') }}")
    assert.deepEqual(cache.with.path.trim().split(/\r?\n/), [
      'resources/speech/sensevoice-int8/model.int8.onnx',
      'resources/speech/sensevoice-int8/tokens.txt',
    ])
    assert.equal(cache.with['restore-keys'], undefined)
    assert.equal(cache.if, undefined)
    const prepare = steps.find(step => step.run === 'npm run speech:prepare')
    assert.ok(prepare, `${job} must verify even on cache hits`)
    assert.equal(prepare.if, undefined)
    assert.ok(steps.indexOf(cache) < steps.indexOf(prepare))
  }
})

test('release workflow prepares and caches only the target OfficeCLI architecture', () => {
  const workflow = yaml.load(readFileSync(resolve(root, '.github/workflows/client-release.yml'), 'utf8'))
  for (const [job, paths, commands] of [
    ['build-mac', ['resources/office/officecli-mac-${{ matrix.arch }}'],
      ['npm run office:prepare -- darwin ${{ matrix.arch }}']],
    ['build-win', ['resources/office/officecli-win-x64.exe'], ['npm run office:prepare']],
  ]) {
    const steps = workflow.jobs[job].steps
    const caches = steps.filter(step => step.uses === 'actions/cache@v4' && step.with.key.startsWith('officecli-'))
    assert.equal(caches.length, 1, `${job} must have one OfficeCLI cache`)
    const cache = caches[0]
    assert.equal(cache.with.key, job === 'build-mac'
      ? "officecli-v2-${{ runner.os }}-${{ matrix.arch }}-${{ hashFiles('resources/office/manifest.json') }}"
      : "officecli-v1-${{ runner.os }}-${{ hashFiles('resources/office/manifest.json') }}")
    assert.deepEqual(cache.with.path.trim().split(/\r?\n/), paths)
    assert.equal(cache.with['restore-keys'], undefined)
    assert.equal(cache.if, undefined)
    const packageIndex = steps.findIndex(step => step.run?.startsWith('npm run package:ci:stable:'))
    assert.ok(packageIndex >= 0)
    for (const command of commands) {
      const prepare = steps.find(step => step.run === command)
      assert.ok(prepare, `${job} must prepare ${command}`)
      assert.equal(prepare.if, undefined)
      assert.ok(steps.indexOf(cache) < steps.indexOf(prepare))
      assert.ok(steps.indexOf(prepare) < packageIndex)
    }
  }
})

test('macOS packaging declares microphone purpose and signed audio input access', () => {
  const pkg = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8'))
  assert.ok(pkg.build.mac.extendInfo?.NSMicrophoneUsageDescription)
  const entitlements = readFileSync(resolve(root, 'build/entitlements.mac.plist'), 'utf8')
  assert.match(entitlements, /<key>com\.apple\.security\.device\.audio-input<\/key>\s*<true\/>/)
  for (const channel of ['beta', 'stable']) {
    const generated = createBuilderConfig(pkg.build, channel)
    assert.deepEqual(generated.mac.extendInfo, pkg.build.mac.extendInfo)
  }
})

test('local and signed installers preserve both local import protocols', () => {
  const build = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8')).build
  assert.deepEqual(build.protocols, [
    { name: 'SEP Skills Import', schemes: ['sep-import'] },
    { name: 'YuanjiAI WeChat Share', schemes: ['yuanji-wechat-share'] },
  ])
  assert.deepEqual(createBuilderConfig(build, 'stable').protocols, build.protocols)
  const signed = createBuilderConfig(build, 'stable', { signed: true, platform: 'darwin', env: { SEP_MAC_TEAM_ID: 'ABCDE12345', APPLE_KEYCHAIN_PROFILE: 'test-profile' } })
  assert.deepEqual(signed.protocols, build.protocols)
})

test('local packages require ad hoc signing even with certificate discovery disabled', () => {
  const base = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8')).build
  for (const channel of ['beta', 'stable']) {
    const config = createBuilderConfig(base, channel, { env: { CSC_IDENTITY_AUTO_DISCOVERY: 'false' } })
    assert.equal(config.mac.sign, 'scripts/mac-adhoc-sign.cjs')
    assert.equal(config.mac.identity, undefined)
    assert.equal(config.mac.notarize, false)
    assert.equal(config.dmg.sign, false)
  }
})

test('ad hoc signing seals renamed applications and rejects changed resources', { skip: process.platform !== 'darwin' }, async () => {
  const dir = mkdtempSync(resolve(tmpdir(), 'sep-adhoc-test-'))
  const app = resolve(dir, 'Renamed Client.app')
  const contents = resolve(app, 'Contents')
  try {
    mkdirSync(resolve(contents, 'MacOS'), { recursive: true })
    mkdirSync(resolve(contents, 'Resources'), { recursive: true })
    cpSync('/usr/bin/true', resolve(contents, 'MacOS/Client'))
    writeFileSync(resolve(contents, 'Info.plist'), '<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>cn.longdao.adhoc-test</string><key>CFBundleExecutable</key><string>Client</string><key>CFBundlePackageType</key><string>APPL</string></dict></plist>')
    const resource = resolve(contents, 'Resources/test.txt')
    writeFileSync(resource, 'original')
    await signAdhoc({ app, platform: 'darwin', optionsForFile: () => ({ entitlements: resolve(root, 'build/entitlements.mac.plist') }) })
    assert.equal(spawnSync('codesign', ['--verify', '--deep', '--strict', app]).status, 0)
    const signature = spawnSync('codesign', ['-dv', '--verbose=4', app], { encoding: 'utf8' })
    assert.equal(signature.status, 0)
    assert.match(signature.stderr, /Signature=adhoc/)
    assert.match(signature.stderr, /Identifier=cn\.longdao\.adhoc-test/)
    writeFileSync(resource, 'modified')
    assert.notEqual(spawnSync('codesign', ['--verify', '--deep', '--strict', app]).status, 0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
function fixture() {
  const dir = mkdtempSync(resolve(tmpdir(), 'sep-packaging-test-'))
  for (const folder of ['scripts', 'config', 'electron/common', 'dist']) mkdirSync(resolve(dir, folder), { recursive: true })
  for (const file of ['generate-runtime-config.mjs', 'generate-builder-config.mjs', 'release-signing.mjs', 'generate-checksums.mjs', 'generate-release-notes.mjs']) cpSync(resolve(root, 'scripts', file), resolve(dir, 'scripts', file))
  for (const channel of ['beta', 'stable']) cpSync(resolve(root, 'config', 'release.' + channel + '.json'), resolve(dir, 'config', 'release.' + channel + '.json'))
  cpSync(resolve(root, 'package.json'), resolve(dir, 'package.json'))
  return dir
}
function run(dir, script, args = [], extraEnv = {}) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('SEP_')))
  return spawnSync(process.execPath, [resolve(dir, 'scripts', script), ...args], { cwd: dir, env: { ...env, ...extraEnv }, encoding: 'utf8' })
}
test('runtime generation defaults to stable and rejects retired beta builds', () => {
  const dir = fixture()
  assert.equal(run(dir, 'generate-runtime-config.mjs').status, 0)
  const generated = readFileSync(resolve(dir, 'electron/common/runtime-config.generated.ts'), 'utf8')
  assert.match(generated, /"channel": "stable"/)
  assert.match(generated, /"environment": "production"/)
  assert.match(generated, /sep\.longdaoec\.com/)
  for (const [args, env] of [[['beta'], {}], [[], { SEP_RELEASE_CHANNEL: 'beta' }], [['stable'], { SEP_RELEASE_CHANNEL: 'beta' }]]) {
    const result = run(dir, 'generate-runtime-config.mjs', args, env)
    assert.notEqual(result.status, 0)
    assert.match(result.stderr, /retired|conflicts/)
    assert.equal(readFileSync(resolve(dir, 'electron/common/runtime-config.generated.ts'), 'utf8'), generated)
  }
  writeFileSync(resolve(dir, 'config/release.stable.json'), JSON.stringify({ channel: 'stable', environment: 'production', sepBaseUrl: '', gatewayUrl: '' }))
  assert.notEqual(run(dir, 'generate-runtime-config.mjs', ['stable']).status, 0)
  assert.equal(run(dir, 'generate-runtime-config.mjs', ['stable'], { SEP_BASE_URL: 'https://example.test/api', SEP_GATEWAY_URL: 'https://example.test/api/gateway/v1' }).status, 0)
  assert.match(readFileSync(resolve(dir, 'electron/common/runtime-config.generated.ts'), 'utf8'), /example\.test/)
  assert.notEqual(run(dir, 'generate-runtime-config.mjs', ['invalid']).status, 0)
})
test('checksums cover installers and release notes are generated', () => {
  const dir = fixture()
  writeFileSync(resolve(dir, 'dist/test.exe'), 'installer')
  writeFileSync(resolve(dir, 'dist/ignored.txt'), 'ignore')
  assert.equal(run(dir, 'generate-checksums.mjs', ['dist']).status, 0)
  assert.equal(readFileSync(resolve(dir, 'dist/SHA256SUMS.txt'), 'utf8'), createHash('sha256').update('installer').digest('hex') + '  test.exe\n')
  assert.equal(run(dir, 'generate-release-notes.mjs', ['beta']).status, 0)
  const version = JSON.parse(readFileSync(resolve(dir, 'package.json'), 'utf8')).version
  assert.match(readFileSync(resolve(dir, 'dist/RELEASE-NOTES-beta.md'), 'utf8'), new RegExp(`SEP Client ${version} \\(beta\\)`))
})
test('local, signed and CI packaging prepare native resources on the target host', () => {
  const pkg = JSON.parse(readFileSync('package.json', 'utf8'))
  for (const channel of ['stable']) {
    assert.match(pkg.scripts['package:' + channel], new RegExp('release:config:' + channel))
    assert.match(pkg.scripts['package:' + channel], new RegExp('release:builder:signed:' + channel))
    assert.match(pkg.scripts['package:' + channel], new RegExp(`stable-native-script-build\\.mjs native --config \\.release/electron-builder\\.${channel}\\.signed\\.json --publish never`))
    assert.ok(pkg.scripts['package:' + channel].startsWith('npm run release:preflight && '))
    assert.match(pkg.scripts['package:' + channel], new RegExp(`verify-release-signatures\\.mjs ${channel} && node scripts/verify-update-manifest\\.mjs dist/${channel} && node scripts/generate-checksums`))
    assert.match(pkg.scripts['package:local:' + channel], /--publish never/)
    assert.doesNotMatch(pkg.scripts['package:local:' + channel], /signed\.json/)
    assert.match(pkg.scripts['package:' + channel], new RegExp(`generate-checksums\\.mjs dist/${channel}`))
    assert.match(pkg.scripts['package:' + channel], new RegExp(`generate-release-notes\\.mjs ${channel} dist/${channel}`))
    assert.doesNotMatch(pkg.scripts['package:' + channel], /--mac --win/)
    assert.match(pkg.scripts['package:local:' + channel], /stable-native-script-build\.mjs native/)
    assert.doesNotMatch(pkg.scripts['package:local:' + channel], /--mac|--win/)
    assert.match(pkg.scripts['package:ci:' + channel + ':mac'], /stable-native-script-build\.mjs mac/)
    assert.match(pkg.scripts['package:ci:' + channel + ':mac'], /--mac/)
    assert.doesNotMatch(pkg.scripts['package:ci:' + channel + ':mac'], /--win/)
    assert.match(pkg.scripts['package:ci:' + channel + ':win'], /--win/)
    assert.doesNotMatch(pkg.scripts['package:ci:' + channel + ':win'], /--mac/)
    assert.match(pkg.scripts['package:ci:' + channel + ':win'], /stable-native-script-build\.mjs win/)
    assert.match(pkg.scripts['package:' + channel], /stable-native-script-build\.mjs native/)
  }
  for (const name of ['package:beta', 'package:local:beta', 'release:config:beta', 'release:builder:beta', 'release:builder:signed:beta']) assert.equal(pkg.scripts[name], undefined)
  assert.equal(pkg.dependencies['@earendil-works/pi-coding-agent'], '0.83.0')
  assert.equal(pkg.dependencies['@earendil-works/pi-ai'], '0.83.0')
})

test('dynamically imported Pi provider is a pinned production dependency', () => {
  const pkg = JSON.parse(readFileSync('package.json', 'utf8'))
  const lock = JSON.parse(readFileSync('package-lock.json', 'utf8'))
  const name = '@earendil-works/pi-ai'
  assert.equal(pkg.dependencies[name], '0.83.0')
  assert.equal(pkg.devDependencies[name], undefined)
  assert.equal(lock.packages[''].dependencies[name], pkg.dependencies[name])
  assert.equal(lock.packages[''].devDependencies[name], undefined)
  assert.equal(lock.packages[`node_modules/${name}`].version, pkg.dependencies[name])
  assert.notEqual(lock.packages[`node_modules/${name}`].dev, true)
  const hook = readFileSync(resolve(root, pkg.build.afterPack), 'utf8')
  assert.match(hook, /verify-packaged-runtime\.mjs/)
  assert.match(hook, /verifyAfterPack\(context\)/)
  assert.match(hook, /stable-native-script-build\.mjs/)
  assert.match(readFileSync(resolve(root, pkg.build.afterSign), 'utf8'), /verifyStandardScriptPack\(context\)/)
})

test('notification WebSocket transport is a direct production dependency', () => {
  const pkg = JSON.parse(readFileSync('package.json', 'utf8'))
  const lock = JSON.parse(readFileSync('package-lock.json', 'utf8'))
  assert.ok(pkg.dependencies.ws, 'externalized ws must be available from the application root')
  assert.equal(lock.packages[''].dependencies.ws, pkg.dependencies.ws)
  assert.notEqual(lock.packages['node_modules/ws'].dev, true)
})

test('stable builder config preserves packaging settings and passes the installed builder schema', async () => {
  const dir = fixture()
  const original = JSON.parse(readFileSync(resolve(dir, 'package.json'), 'utf8')).build
  for (const channel of ['stable']) {
    assert.equal(run(dir, 'generate-builder-config.mjs', [channel]).status, 0)
    const path = resolve(dir, `.release/electron-builder.${channel}.json`)
    const config = JSON.parse(readFileSync(path, 'utf8'))
    assert.deepEqual(config.publish, [{ provider: 'generic', url: `https://sep.longdaoec.com/sep-client/${channel}/`, channel: 'latest' }])
    assert.equal(config.directories.output, `dist/local/${channel}`)
    assert.equal(config.detectUpdateChannel, false)
    assert.equal(config.generateUpdatesFilesForAllChannels, false)
    for (const key of ['appId', 'productName', 'copyright', 'files', 'asarUnpack', 'artifactName', 'win', 'linux']) {
      assert.deepEqual(config[key], original[key])
    }
    assert.deepEqual(config.mac.target, [
      { target: 'dmg', arch: ['x64', 'arm64'] },
      { target: 'zip', arch: ['x64', 'arm64'] },
    ])
    assert.equal(config.mac.icon, original.mac.icon)
    assert.equal(config.mac.category, original.mac.category)
    const effective = await getConfig(dir, path)
    await validateConfiguration(effective, new DebugLogger(false))
    assert.deepEqual(effective.publish, config.publish)
    assert.equal(effective.appId, original.appId)
    assert.equal(effective.directories.output, config.directories.output)
  }
  assert.equal(JSON.stringify(JSON.parse(readFileSync(resolve(dir, 'package.json'), 'utf8')).build), JSON.stringify(original))
})

test('builder generation rejects unknown, missing and conflicting channels before writing a config', () => {
  const dir = fixture()
  for (const args of [[], ['invalid'], ['../stable'], ['beta', 'stable']]) {
    assert.notEqual(run(dir, 'generate-builder-config.mjs', args).status, 0)
  }
  const result = run(dir, 'generate-builder-config.mjs', ['stable'], { SEP_RELEASE_CHANNEL: 'beta' })
  assert.notEqual(result.status, 0)
  assert.match(result.stderr, /conflicts/)
})

test('builder CLI rejects retired beta generation before writing unsigned or signed configs', () => {
  const dir = fixture()
  for (const args of [['beta'], ['beta', '--signed']]) {
    const result = run(dir, 'generate-builder-config.mjs', args)
    assert.notEqual(result.status, 0)
    assert.match(result.stderr, /retired/)
  }
  assert.equal(existsSync(resolve(dir, '.release')), false)
})

test('signed builder CLI fails before writing config without explicit release identity and rejects unknown flags', () => {
  const dir = fixture()
  const result = run(dir, 'generate-builder-config.mjs', ['stable', '--signed'])
  assert.notEqual(result.status, 0)
  assert.equal(existsSync(resolve(dir, '.release/electron-builder.stable.signed.json')), false)
  for (const args of [['beta', '--unsigned'], ['beta', '--signed', '--extra']]) {
    const invalid = run(dir, 'generate-builder-config.mjs', args)
    assert.notEqual(invalid.status, 0)
    assert.match(invalid.stderr, /usage/)
  }
})

test('builder config does not mutate the base and rejects platform feed overrides', () => {
  const base = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8')).build
  const snapshot = structuredClone(base)
  createBuilderConfig(base, 'beta')
  assert.deepEqual(base, snapshot)
  for (const channel of ['__proto__', 'constructor', 'preview']) {
    assert.throws(() => createBuilderConfig(base, channel), /channel/)
  }
  for (const platform of ['mac', 'win', 'linux']) {
    const overridden = { ...base, [platform]: { ...base[platform], publish: { provider: 'generic', url: 'https://wrong.test/' } } }
    assert.throws(() => createBuilderConfig(overridden, 'stable'), /must not override/)
  }
})

test('release notes and checksums can target isolated channel directories', () => {
  const dir = fixture()
  for (const channel of ['beta', 'stable']) {
    const directory = `dist/${channel}`
    mkdirSync(resolve(dir, directory), { recursive: true })
    writeFileSync(resolve(dir, directory, 'test.exe'), channel)
    assert.equal(run(dir, 'generate-checksums.mjs', [directory]).status, 0)
    assert.equal(readFileSync(resolve(dir, directory, 'SHA256SUMS.txt'), 'utf8'), createHash('sha256').update(channel).digest('hex') + '  test.exe\n')
    assert.equal(run(dir, 'generate-release-notes.mjs', [channel, directory]).status, 0)
    assert.match(readFileSync(resolve(dir, directory, `RELEASE-NOTES-${channel}.md`), 'utf8'), new RegExp(`\\(${channel}\\)`))
  }
  assert.notEqual(run(dir, 'generate-release-notes.mjs', ['invalid']).status, 0)
})

test('default packaging selects local stable and update tooling has a pinned YAML parser', () => {
  const pkg = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8'))
  const lock = JSON.parse(readFileSync(resolve(root, 'package-lock.json'), 'utf8'))
  assert.equal(pkg.scripts.package, 'npm run package:local:stable')
  assert.equal(pkg.devDependencies['js-yaml'], '4.3.0')
  assert.equal(lock.packages[''].devDependencies['js-yaml'], pkg.devDependencies['js-yaml'])
  assert.equal(lock.packages['node_modules/js-yaml'].version, pkg.devDependencies['js-yaml'])
})
