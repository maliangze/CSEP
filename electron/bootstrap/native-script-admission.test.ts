import * as assert from 'node:assert/strict'
import { resolve } from 'node:path'
import { test } from 'node:test'
import { developmentNativeScriptTarget, macNativePythonAdmitted, nativeScriptAdmission, windowsScriptJobsAdmitted } from './native-script-admission'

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

test('background jobs can be opted into only on Windows x64 in development or an isolated native candidate', () => {
  const input = { packaged: true, platform: 'win32', arch: 'x64', isolatedCandidate: true, candidateOptIn: '1', jobsOptIn: '1' }
  assert.equal(windowsScriptJobsAdmitted(input), true)
  assert.equal(windowsScriptJobsAdmitted({ ...input, packaged: false, isolatedCandidate: false, candidateOptIn: undefined }), true)
  for (const rejected of [{ isolatedCandidate: false }, { candidateOptIn: undefined }, { jobsOptIn: undefined },
    { jobsOptIn: '0' }, { arch: 'arm64' }, { platform: 'darwin' }]) {
    assert.equal(windowsScriptJobsAdmitted({ ...input, ...rejected }), false)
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
