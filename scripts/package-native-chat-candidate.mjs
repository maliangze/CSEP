// Packaging hooks must import the library, not this CLI that awaits the build.
import { packageCandidate } from './native-chat-candidate.mjs'

try {
  const [input, manifest, output, mode, ...extra] = process.argv.slice(2)
  if (!input || !manifest || !output || extra.length || (mode !== undefined && !['--internal-startup', '--internal-scheduled-smoke', '--standard-probe'].includes(mode))) {
    throw new Error('Usage: node scripts/package-native-chat-candidate.mjs <resources> <pins.json> <new-output> [--internal-startup|--internal-scheduled-smoke|--standard-probe]')
  }
  await packageCandidate(input, manifest, output, mode)
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error))
  process.exitCode = 1
}
