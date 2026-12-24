import * as assert from 'node:assert/strict'
import { resolve } from 'node:path'
import { test } from 'node:test'
import { developmentNativeScriptTarget, macNativePythonAdmitted, nativeScriptAdmission, nativeScriptJobsAdmitted, newScheduleScriptPolicy } from './native-script-admission'

test('compatibility releases only issue policies understood by the previous schedule reader', () => {
  assert.equal(newScheduleScriptPolicy(undefined), undefined)
  assert.equal(newScheduleScriptPolicy('windows-v1'), 'windows-v1')
  assert.equal(newScheduleScriptPolicy('mac-staged-v1'), undefined)
  assert.equal(newScheduleScriptPolicy('mac-direct-v1'), undefined)
})

const pins = { version: 1, files: {} }
const ordinary = { packaged: true, platform: 'win32', arch: 'x64', candidate: false, candidatePins: null, standardPins: null }

test('macOS native Python is the default for packaged arm64 and x64 only', () => {
  const mac = { packaged: true, platform: 'darwin', arch: 'arm64' }
  assert.equal(macNativePythonAdmitted(mac), true)
  assert.equal(macNativePythonAdmitted({ ...mac, arch: 'x64' }), true)
  for (const rejected of [{ packaged: false }, { platform: 'win32' }, { arch: 'ia32' }]) {
    assert.equal(macNativePythonAdmitted({ ...mac, ...rejected }), false)
  }
})

test('ordinary builds cannot enable native scripts through the inherited candidate flag', () => {
  assert.equal(nativeScriptAdmission({ ...ordinary, candidateOptIn: '1' }), undefined)
})

test('Windows x64 background jobs default to enabled in packaged and development builds', () => {
  for (const packaged of [true, false]) {
    const input = { packaged, platform: 'win32', arch: 'x64' }
    assert.equal(nativeScriptJobsAdmitted(input), true)
    assert.equal(nativeScriptJobsAdmitted({ ...input, jobsOptIn: '1' }), true)
    for (const rejected of [{ jobsOptIn: '0' }, { arch: 'arm64' }, { platform: 'linux' }]) {
      assert.equal(nativeScriptJobsAdmitted({ ...input, ...rejected }), false)
    }
  }
})

test('macOS packages enable background jobs by default on both supported architectures', () => {
  for (const arch of ['arm64', 'x64']) {
    const input = { packaged: true, platform: 'darwin', arch }
    assert.equal(nativeScriptJobsAdmitted(input), true)
    assert.equal(nativeScriptJobsAdmitted({ ...input, jobsOptIn: '0' }), false)
  }
  assert.equal(nativeScriptJobsAdmitted({ packaged: true, platform: 'darwin', arch: 'ia32', jobsOptIn: '1' }), false)
})

test('macOS development background jobs require an explicit development resource path and opt-in', () => {
  const input = { packaged: false, platform: 'darwin', arch: 'arm64',
    resourcesPath: resolve('mac-dev'), jobsOptIn: '1' }
  for (const arch of ['arm64', 'x64']) assert.equal(nativeScriptJobsAdmitted({ ...input, arch }), true)
  for (const rejected of [{ arch: 'ia32' }, { jobsOptIn: undefined }, { jobsOptIn: '0' },
    { resourcesPath: undefined }, { resourcesPath: 'relative' }]) {
    assert.equal(nativeScriptJobsAdmitted({ ...input, ...rejected }), false)
  }
})

test('unpackaged native execution requires explicitly supplied resources and a supported host', () => {
  const windows = { packaged: false, platform: 'win32', arch: 'x64', resourcesPath: resolve('dev-resources') }
  assert.equal(developmentNativeScriptTarget(windows), 'windows')
  for (const arch of ['x64', 'arm64']) assert.equal(developmentNativeScriptTarget({ ...windows, platform: 'darwin', arch }), 'mac')
  assert.equal(developmentNativeScriptTarget({ ...windows, resourcesPath: undefined }), undefined)
  assert.equal(developmentNativeScriptTarget({ ...windows, packaged: true, resourcesPath: 'invalid' }), undefined)
  for (const override of [{ resourcesPath: 'relative' }, { resourcesPath: '' }, { arch: 'arm64' }, { platform: 'linux' }]) {
    assert.throws(() => developmentNativeScriptTarget({ ...windows, ...override }))
  }
})

test('standard Windows x64 packages use embedded pins without the candidate flag', () => {
  for (const candidateOptIn of [undefined, '0', '1']) {
    assert.deepEqual(nativeScriptAdmission({ ...ordinary, candidateOptIn, standardPins: pins }), { imagePins: pins, scheduled: true })
  }
  for (const override of [{ packaged: false }, { platform: 'darwin' }, { arch: 'arm64' }, { candidate: true }, { candidatePins: pins }]) {
    assert.equal(nativeScriptAdmission({ ...ordinary, standardPins: pins, ...override }), undefined)
  }
})

test('candidate startup still needs its opt-in and only isolated candidates enable scheduling', () => {
  const input = { ...ordinary, candidatePins: pins }
  assert.equal(nativeScriptAdmission({ ...input, candidate: true }), undefined)
  assert.deepEqual(nativeScriptAdmission({ ...input, candidateOptIn: '1' }), { imagePins: pins, scheduled: false })
  assert.deepEqual(nativeScriptAdmission({ ...input, candidate: true, candidateOptIn: '1' }), { imagePins: pins, scheduled: true })
})
