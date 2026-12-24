import { spawnSync } from 'node:child_process'
import { lstat, readdir, readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const required = [
  'native macOS Python delivers staged output but cannot read host samples, bind listeners or spawn children',
  'bundled macOS PowerShell delivers staged output but cannot read host samples, bind listeners or spawn children',
  'macOS native interpreters publish a new scheduled report once',
  'macOS direct scheduled interpreters update their originals and publish once',
  'native macOS direct journals confirm the same boot across profiles',
  'native macOS rejects read-only direct grants and preflight without modifying originals',
  'native macOS cancels tar and waits for close before cleanup',
  ...['python', 'powershell'].flatMap(engine => [
    `verified macOS ${engine} edits originals across directories without a directory grant`,
    `macOS ${engine} connects directly to a loopback service`,
    `native macOS ${engine} modifies a direct original while protecting private files`,
    `macOS ${engine} direct arrangement cancelled keeps original edits without publishing`,
    `macOS ${engine} direct arrangement revoked keeps original edits without publishing`,
    `macOS ${engine} direct arrangement logout keeps original edits without publishing`,
    `macOS ${engine} direct arrangement root-replaced keeps original edits without publishing`,
    `macOS ${engine} direct arrangement storage-changed keeps original edits without publishing`,
    `macOS ${engine} direct arrangement permission-lost keeps original edits without publishing`,
    `macOS ${engine} direct arrangement timed-out keeps original edits without publishing`,
    `native macOS ${engine} hands off one running script and delivers once`,
    `verified macOS full-local ${engine} hands off and delivers once`,
    `native macOS ${engine} refuses an expired schedule after extraction`,
    `native macOS ${engine} preserves another running interpreter's staged files`,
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

// Only emit known test names and structured metadata, never the raw test body or paths.
export function macFailureAnnotations(tap) {
  const failures = []
  for (const block of tap.split(/^not ok \d+ - /m).slice(1)) {
    const name = block.split(/\r?\n/, 1)[0]
    if (!required.includes(name)) continue
    const details = block.slice(name.length).split(/^\S/m, 1)[0]
    const [, exit, signal, checkpoint] = /\bexit=(null|-?\d+), signal=(SIG[A-Z0-9]+|none)\b(?:, checkpoint=(none|entered|uname|ctypes|icu|ready|partial|isolated|written)\b)?/.exec(details) ?? []
    failures.push([name, exit && `exit=${exit}`, signal, checkpoint && `checkpoint=${checkpoint}`].filter(Boolean).join('; '))
  }
  return failures
}

// Apple .ips files contain a one-line JSON header followed by a separate JSON report.
// Never print report text, file names, arguments, paths, or arbitrary frame symbols.
export async function macCrashSummaries(directory, tap, since) {
  const parent = Number(/^# CSEP macOS broker parent=(\d+)\r?$/m.exec(tap)?.[1])
  if (!Number.isSafeInteger(parent) || parent <= 0) return []
  const summaries = new Set()
  for (const file of await readdir(directory).catch(() => [])) {
    if (!/^(?:python3\.12|Python|pwsh|sandbox-exec)-.*\.ips$/i.test(file)) continue
    try {
      const path = join(directory, file)
      const stat = await lstat(path)
      if (!stat.isFile() || stat.mtimeMs < since || stat.size > 4 * 1024 * 1024) continue
      const text = await readFile(path, 'utf8')
      const report = JSON.parse(text.slice(text.indexOf('\n') + 1))
      if (report.parentPid !== parent || !['python3.12', 'Python', 'python', 'pwsh', 'sandbox-exec'].includes(report.procName)) continue
      const namespace = report.termination?.namespace
      const reason = ['DYLD', 'CODESIGNING', 'SIGNAL', 'SANDBOX', 'TCC'].includes(namespace) ? namespace : 'other'
      const frames = report.threads?.find(thread => thread.triggered)?.frames ?? []
      const components = new Set()
      for (const frame of frames) {
        const image = report.usedImages?.[frame.imageIndex]?.name
        if (['dyld', 'libignition.dylib', 'libcoreclr.dylib', 'libhostfxr.dylib', 'libpython3.12.dylib'].includes(image)) components.add(image)
      }
      summaries.add(`${report.procName}; termination=${reason}; frames=${[...components].join(',') || 'other'}`)
    } catch { /* Reporting may be disabled or incomplete; never replace the original test failure. */ }
  }
  return [...summaries]
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  if (process.argv[2] === '--run') {
    const started = Date.now()
    const result = spawnSync(process.execPath, ['--import', 'tsx', '--test', '--test-reporter=tap',
      'electron/bootstrap/native-script-admission.test.ts', 'electron/runtime/mac-python-broker.test.ts'],
      { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024, stdio: ['ignore', 'pipe', 'inherit'] })
    if (result.error) throw result.error
    process.stdout.write(result.stdout)
    for (const detail of macFailureAnnotations(result.stdout)) console.error(`::error title=macOS native ${process.arch}::${detail}`)
    if (result.status !== 0) {
      if (process.platform === 'darwin' && process.env.GITHUB_ACTIONS === 'true') {
        const reports = join(homedir(), 'Library', 'Logs', 'DiagnosticReports')
        const summaries = await macCrashSummaries(reports, result.stdout, started)
        for (const detail of summaries) console.error(`::notice title=macOS native crash ${process.arch}::${detail}`)
        if (!summaries.length) console.error('No matching macOS crash report available.')
      }
      throw new Error(`macOS native tests failed: ${result.signal ?? result.status}`)
    }
    checkMacNativeResults(result.stdout)
  } else checkMacNativeResults(await readFile(process.argv[2], 'utf8'))
}
