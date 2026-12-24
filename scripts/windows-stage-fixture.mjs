import assert from 'node:assert/strict'
import { lstat, readFile } from 'node:fs/promises'
import { join } from 'node:path'

const folders = ['inputs', 'outputs', 'scratch'].flatMap(name => [name, `${name}/nested`])
const quote = value => `'${value.replaceAll("'", "''")}'`

// Run before the ready marker. The owner must still be able to rename and delete its own files.
export function prepareStageSamples(engine) {
  if (engine === 'python') return `from pathlib import Path
for folder in ${JSON.stringify(folders)}:
    base = Path(folder)
    base.mkdir(exist_ok=True)
    sample = base / 'guard'
    sample.write_bytes(b'owned')
    sample.rename(base / 'moved').unlink()
    sample.write_bytes(b'owned')`
  return `$ErrorActionPreference = 'Stop'
foreach ($folder in @(${folders.map(quote).join(',')})) {
  $dir = [IO.Directory]::CreateDirectory((Join-Path $pwd.Path $folder))
  $sample = [IO.Path]::Combine($dir.FullName, 'guard')
  $target = [IO.Path]::Combine($dir.FullName, 'moved')
  [IO.File]::WriteAllText($sample, 'owned')
  [IO.File]::Move($sample, $target)
  [IO.File]::Delete($target)
  [IO.File]::WriteAllText($sample, 'owned')
}`
}

export function stageSamples(stage) {
  const paths = folders.map(folder => join(stage, 'execution-copy', folder, 'guard'))
  return {
    async verify() {
      for (const file of paths) {
        assert.equal(await readFile(file, 'utf8'), 'owned')
        await assert.rejects(lstat(join(file, '..', 'moved')), { code: 'ENOENT' })
      }
    },
    // Only an actual access denial counts. Missing paths, sharing errors and early exits fail the check.
    check(engine) {
      if (engine === 'python') return `from pathlib import Path
for name in ${JSON.stringify(paths)}:
    try:
        Path(name).unlink()
    except PermissionError as error:
        if error.winerror != 5:
            raise
    else:
        raise RuntimeError('peer file deleted: ' + name)`
      return `$ErrorActionPreference = 'Stop'
foreach ($name in @(${paths.map(quote).join(',')})) {
  try { [IO.File]::Delete($name) }
  catch {
    $failure = $_.Exception.GetBaseException()
    if ($failure -is [UnauthorizedAccessException] -and $failure.HResult -eq -2147024891) { continue }
    throw
  }
  throw "peer file deleted: $name"
}`
    },
  }
}
