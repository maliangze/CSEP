import { mkdir, realpath } from 'node:fs/promises'
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path'
import { prepareStandardWindowsScriptResources } from './prepare-windows-script-resources.mjs'
import { stageMacNativePowerShell, stageMacNativePython } from './mac-native-python-assets.mjs'

try {
  const [input, ...extra] = process.argv.slice(2)
  if (!input || !isAbsolute(input) || extra.length) throw new Error('Usage: npm run dev:native:prepare -- <new-absolute-output-directory>')
  const output = resolve(input)
  if (await realpath(dirname(output)) !== dirname(output)) throw new Error('Resource output parent must not be an alias.')
  const rel = relative(await realpath(resolve(import.meta.dirname, '..')), output)
  if (rel === '' || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`))) throw new Error('Resource output must be outside the repository.')
  if (process.platform === 'win32' && process.arch === 'x64') {
    await prepareStandardWindowsScriptResources(output, process.env.SEP_WINDOWS_SCRIPT_ARCHIVE_DIR)
  } else if (process.platform === 'darwin' && ['arm64', 'x64'].includes(process.arch)) {
    await mkdir(output)
    await Promise.all([stageMacNativePython(output, process.arch), stageMacNativePowerShell(output, process.arch)])
  } else {
    throw new Error('Native development scripts require Windows x64 or macOS arm64/x64.')
  }
  console.log(`Native script resources prepared: ${output}`)
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error))
  process.exitCode = 1
}
