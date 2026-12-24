import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { logger } from '../common/logger'
import { MacDirectJournal, macDirectJournalDirectory } from '../data/mac-direct-journal'
import { pythonErrno } from '../data/python-file-tree'
import type { StagedScriptLaunch } from './staged-script-runtime'

const log = logger.child('mac-direct-lease')

export function macDirectJournal(directory = macDirectJournalDirectory()): MacDirectJournal {
  return new MacDirectJournal(directory, async () => {
    if (process.platform !== 'darwin' || !process.geteuid?.() || process.getuid?.() !== process.geteuid()) {
      throw new Error('Ordinary macOS desktop account required.')
    }
    const { stdout } = await promisify(execFile)('/usr/sbin/sysctl', ['-n', 'kern.bootsessionuuid'], {
      timeout: 5000, maxBuffer: 256, env: { LC_ALL: 'C' }, cwd: '/',
    })
    return stdout.trim()
  })
}

export async function withMacDirectLease(journal: MacDirectJournal, data: string, stage: string,
  launch: (verify: () => Promise<void>) => Promise<StagedScriptLaunch>): Promise<StagedScriptLaunch> {
  let lease: Awaited<ReturnType<MacDirectJournal['acquire']>>
  try { lease = await journal.acquire(data, stage) }
  catch (error) {
    return { state: 'not-started', error: new Error(pythonErrno(error, 'EEXIST')
      ? 'Another macOS direct script is running or its stop is unconfirmed.' : 'Cannot reserve macOS direct script execution.') }
  }
  const result = await launch(lease.verify)
  if (result.state === 'reap-unknown') return result
  try { await lease.release() }
  catch {
    try { log.warn('Could not release the macOS direct script lease') } catch { /* Preserve the execution result. */ }
    return { ...result, retainStage: true }
  }
  return result
}
