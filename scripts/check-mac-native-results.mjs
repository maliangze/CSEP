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

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  checkMacNativeResults(await readFile(process.argv[2], 'utf8'))
}
