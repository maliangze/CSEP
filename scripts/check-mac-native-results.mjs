import { spawnSync } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { pathToFileURL } from 'node:url'

const required = [
  'native macOS Python can deliver a staged result but cannot access host data, network or child processes',
  'bundled macOS PowerShell delivers staged output without access to host data, network or subprocesses',
  'macOS native interpreters publish a new scheduled report once',
  ...['python', 'powershell'].flatMap(engine => [
    `native macOS ${engine} is stopped on timeout and never publishes partial output`,
    `native macOS ${engine} reaps an explicitly cancelled script without delivering output`,
  ]),
]

export function checkMacNativeResults(tap) {
  const lines = tap.split(/\r?\n/)
  for (const key of ['fail', 'cancelled', 'skipped', 'todo']) {
    const counters = lines.filter(line => line.startsWith(`# ${key} `))
    if (counters.length !== 1 || counters[0] !== `# ${key} 0`) throw new Error(`Incomplete native macOS suite: ${key}.`)
  }
  if (lines.some(line => /^(?:not ok |Bail out!)/.test(line))) throw new Error('Failed native macOS test.')
  const passed = lines.filter(line => /^ok \d+ - /.test(line)).map(line => line.replace(/^ok \d+ - /, ''))
  for (const name of required) {
    if (passed.filter(value => value === name).length !== 1) throw new Error(`Expected exactly one passing test: ${name}`)
  }
}

// Only emit known test names and numeric/signal metadata, never the raw test body or paths.
export function macFailureAnnotations(tap) {
  const failures = []
  for (const block of tap.split(/^not ok \d+ - /m).slice(1)) {
    const name = block.split(/\r?\n/, 1)[0]
    if (!required.includes(name)) continue
    const details = block.slice(name.length).split(/^\S/m, 1)[0]
    const [, exit, signal] = /\bexit=(null|-?\d+), signal=(SIG[A-Z0-9]+|none)\b/.exec(details) ?? []
    failures.push([name, exit && `exit=${exit}`, signal].filter(Boolean).join('; '))
  }
  return failures
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  if (process.argv[2] === '--run') {
    const result = spawnSync(process.execPath, ['--import', 'tsx', '--test', '--test-reporter=tap',
      'electron/bootstrap/native-script-admission.test.ts', 'electron/runtime/mac-python-broker.test.ts'],
      { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024, stdio: ['ignore', 'pipe', 'inherit'] })
    if (result.error) throw result.error
    process.stdout.write(result.stdout)
    for (const detail of macFailureAnnotations(result.stdout)) console.error(`::error title=macOS native ${process.arch}::${detail}`)
    if (result.status !== 0) throw new Error(`macOS native tests failed: ${result.signal ?? result.status}`)
    checkMacNativeResults(result.stdout)
  } else checkMacNativeResults(await readFile(process.argv[2], 'utf8'))
}
