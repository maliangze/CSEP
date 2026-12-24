import { isAbsolute } from 'node:path'
import { macDirectJournal } from '../electron/runtime/mac-direct-lease'

async function review(): Promise<void> {
  const args = process.argv.slice(2)
  const [data, flag, run] = args
  if (!data || !isAbsolute(data) || !(args.length === 1 ||
      (args.length === 3 && flag === '--reviewed-run' && /^[a-f0-9]{32}$/u.test(run)))) {
    throw new Error('Invalid arguments.')
  }
  const result = await macDirectJournal().review(data, run)
  process.stdout.write(`${JSON.stringify(result)}\n`)
}

void review().catch(() => {
  process.stderr.write('Review refused. Check the original macOS account, data directory, reboot, records and matching run. Do not delete pending records.\n')
  process.exitCode = 1
})
