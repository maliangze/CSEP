import { spawnSync } from 'node:child_process'
import { pathToFileURL } from 'node:url'

const requiredTests = [
  'native macOS Python can deliver a staged result but cannot access host data, network or child processes',
  'native macOS Python is stopped on timeout and never publishes partial output',
]

export function checkMacNativePythonResults(tap) {
  const cases = [...tap.matchAll(/^(ok|not ok) \d+ - ([^\r\n]+)\r?$/gm)]
  for (const name of requiredTests) {
    const results = cases.filter(([, , label]) => label === name || label.startsWith(name + ' # '))
    if (results.length !== 1 || results[0][1] !== 'ok' || results[0][2] !== name) {
      throw new Error('Expected one passing, non-skipped macOS Python test: ' + name)
    }
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const result = spawnSync(process.execPath, ['--import', 'tsx', '--test', '--test-reporter=tap',
    'electron/bootstrap/native-script-admission.test.ts', 'electron/runtime/mac-python-broker.test.ts'],
      { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024, stdio: ['ignore', 'pipe', 'inherit'] })
  if (result.error) throw result.error
  process.stdout.write(result.stdout)
  checkMacNativePythonResults(result.stdout)
  if (result.status !== 0) throw new Error('macOS Python sandbox tests failed: ' + (result.signal ?? result.status))
}
