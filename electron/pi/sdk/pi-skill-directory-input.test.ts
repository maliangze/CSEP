import * as assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test, type TestContext } from 'node:test'
import type { ToolPolicy } from '../../../pi-extension/guard'
import { runStagedScript } from '../../runtime/staged-script-runtime'
import { runtimeFileToolPolicy } from '../../runtime/file-tool-policy'
import type { runPython } from '../../runtime/python-runtime'
import type { PiAgentSessionConfig } from './pi-agent-runtime'
import type { PiSkill } from './pi-coding-agent-adapter'
import { powerShellTool, pythonTool } from './pi-coding-agent-adapter'
import { bindScheduledSkills } from './pi-scheduled-skill-read'
import { packageCache, packageManifestName, packageSha256 } from './skill-package-zip'

async function fixture(t: TestContext, unattended = false) {
  const profile = await mkdtemp(join(await realpath(tmpdir()), 'csep-skill-input-'))
  t.after(() => rm(profile, { recursive: true, force: true }))
  const packageRoot = join(profile, 'runtime', 'skills-v2', 'v1', 'image-replication-studio')
  const workspaceDir = join(profile, 'work')
  const entry = 'package/SKILL.md'
  const entryPath = join(packageRoot, entry)
  const files = [
    { path: entry, bytes: Buffer.from('Approved skill') },
    { path: 'package/scripts/main.py', bytes: Buffer.from('import helper') },
    { path: 'package/scripts/helper.py', bytes: Buffer.from('value = 1') },
    { path: 'references/sample.bin', bytes: Buffer.from([0, 1, 255]) },
    { path: 'references/empty', bytes: Buffer.alloc(0), directory: true as const },
  ]
  for (const file of files) {
    const path = join(packageRoot, file.path)
    if (file.directory) await mkdir(path, { recursive: true })
    else {
      await mkdir(dirname(path), { recursive: true })
      await writeFile(path, file.bytes)
    }
  }
  await mkdir(workspaceDir)
  const manifestPath = join(dirname(entryPath), packageManifestName)
  const manifest = Buffer.from(JSON.stringify(packageCache(files, entry)))
  await writeFile(manifestPath, manifest)
  const grant = { entryPath, packageRoot, sha256: packageSha256(files[0]!.bytes), packageManifestSha256: packageSha256(manifest) }
  const policy: ToolPolicy = { ...runtimeFileToolPolicy(undefined, workspaceDir, { unattended, applicationDataRoot: profile }),
    fileAccess: 'workspace', allowedTools: ['read'], approvedSkillPaths: [grant] }
  const config: PiAgentSessionConfig = { runId: 'run', modelId: 'model', gatewayUrl: '', agentDir: profile, sessionDir: profile,
    workspaceDir, getAccessToken: async () => '', authorizeTool: async () => true, toolPolicy: policy }
  const skill: PiSkill = { name: 'image-replication-studio', description: 'Image replication fixture', disableModelInvocation: false,
    filePath: entryPath, baseDir: dirname(entryPath), sourceInfo: { path: entryPath, source: 'local', scope: 'temporary', origin: 'top-level', baseDir: dirname(entryPath) } }
  const alias = bindScheduledSkills([skill], policy, true).resolveDirectory
  const tool = (engine: 'python' | 'powershell', inspect: (inputs: string) => Promise<void>) => {
    let calls = 0
    const execute: typeof runPython = async (_exe, _code, signal, options) => {
      const { execution } = await runStagedScript({ root: join(profile, `stage-${calls + 1}`), signal,
        inputs: options?.inputs, inputDirectories: options?.inputDirectories,
        async launch({ inputs }) {
          calls++
          await inspect(inputs)
          return { state: 'reaped', execution: { status: 'finished', exitCode: 0, stdout: '', stderr: '', truncated: false } }
        }, collect: async () => undefined })
      return { ...execution, files: new Map() }
    }
    const implementation = engine === 'python' ? pythonTool(config, '', execute, alias) :
      powerShellTool({ ...config, executePowerShell: execute }, execute, alias)
    return { calls: () => calls, invoke: async (path: string) => {
      const result = await implementation.execute('skill-input', { purpose: 'Inspect approved package', code: 'fixture',
        inputDirs: [{ path, name: 'skill' }] }, undefined, undefined, {} as never)
      const content = result.content[0]
      assert.equal(content?.type, 'text')
      return JSON.parse(content.text)
    } }
  }
  return { profile, packageRoot, manifestPath, config, policy, tool, grant, skill }
}

test('Python and PowerShell copy only the approved entries and keep source files unchanged', async t => {
  const f = await fixture(t)
  await writeFile(join(f.packageRoot, 'private.txt'), 'Not in package manifest')
  const python = f.tool('python', async inputs => {
    const root = join(inputs, 'skill')
    assert.deepEqual((await readdir(root)).sort(), ['package', 'references'])
    assert.deepEqual((await readdir(join(root, 'package'))).sort(), ['SKILL.md', 'scripts'])
    assert.deepEqual(await readFile(join(root, 'references/sample.bin')), Buffer.from([0, 1, 255]))
    assert.deepEqual(await readdir(join(root, 'references/empty')), [])
    assert.equal(await readFile(join(root, 'package/scripts/main.py'), 'utf8'), 'import helper')
    await writeFile(join(root, 'package/scripts/helper.py'), 'changed copy')
  })
  assert.equal((await python.invoke('@skill/image-replication-studio')).execution.exitCode, 0)
  assert.equal(await readFile(join(f.packageRoot, 'package/scripts/helper.py'), 'utf8'), 'value = 1')
  const powershell = f.tool('powershell', async inputs => {
    assert.deepEqual((await readdir(join(inputs, 'skill'))).sort(), ['helper.py', 'main.py'])
  })
  assert.equal((await powershell.invoke(join(f.packageRoot, 'package/scripts'))).execution.exitCode, 0)
})

test('unattended skill subdirectories resolve by alias and policy rejects invalid or broader scopes', async t => {
  const f = await fixture(t, true)
  const python = f.tool('python', async inputs => {
    assert.deepEqual(await readFile(join(inputs, 'skill/sample.bin')), Buffer.from([0, 1, 255]))
  })
  assert.equal((await python.invoke('@skill/image-replication-studio/references')).execution.exitCode, 0)
  for (const path of [dirname(f.packageRoot), join(dirname(f.packageRoot), 'unapproved'), `${f.packageRoot}/../v2`]) {
    assert.equal((await python.invoke(path)).export.error.code, 'PATH_DENIED')
  }
  for (const alias of ['@skill/unapproved', '@skill/image-replication-studio/..', '@skill/image-replication-studio/package\\scripts']) {
    assert.equal((await python.invoke(alias)).export.error.code, 'SKILL_INPUT_NOT_AUTHORIZED')
  }
  assert.equal((await python.invoke('@skill/image-replication-studio/missing')).export.error.code, 'SKILL_INPUT_UNAVAILABLE')
  f.policy.deniedPaths = [join(f.packageRoot, 'references/sample.bin')]
  assert.equal((await python.invoke('@skill/image-replication-studio/references')).export.error.code, 'SKILL_INPUT_NOT_AUTHORIZED')
  assert.equal(python.calls(), 1)
})

test('Python and PowerShell stage ordinary external directories according to the active file policy', async t => {
  const f = await fixture(t)
  const external = join(f.profile, 'external', 'scripts')
  const source = join(external, 'helpers', 'data.txt')
  await mkdir(dirname(source), { recursive: true })
  await writeFile(source, 'original contents')
  f.policy.allowedTools = ['read', 'write']

  for (const engine of ['python', 'powershell'] as const) {
    await t.test(engine, async () => {
      f.policy.fileAccess = 'local'
      f.policy.deniedPaths = []
      const tool = f.tool(engine, async inputs => {
        const copy = join(inputs, 'skill', 'helpers', 'data.txt')
        assert.equal(await readFile(copy, 'utf8'), 'original contents')
        await writeFile(copy, 'changed copy')
      })
      const result = await tool.invoke(external)
      assert.equal(result.execution?.exitCode, 0, JSON.stringify(result))
      assert.equal(await readFile(source, 'utf8'), 'original contents')

      f.policy.fileAccess = 'workspace'
      assert.equal((await tool.invoke(external)).export.error.code, 'PATH_DENIED')
      f.policy.fileAccess = 'local'
      for (const denied of [external, source]) {
        f.policy.deniedPaths = [denied]
        if (engine === 'python') assert.equal((await tool.invoke(external)).export.error.code, 'PATH_DENIED')
        else await assert.rejects(tool.invoke(external), /PowerShell is not available under this task policy/)
      }
      assert.equal(tool.calls(), 1)
    })
  }
})

test('changed package bytes, substituted manifests and redirected directories are never executed', async t => {
  const f = await fixture(t)
  const python = f.tool('python', async () => assert.fail('Do not launch with stale inputs'))
  const script = join(f.packageRoot, 'package/scripts/helper.py')
  await writeFile(script, 'value = 2')
  assert.equal((await python.invoke(f.packageRoot)).export.error.code, 'SKILL_INPUT_INTEGRITY')
  await writeFile(script, 'value = 1')
  const manifest = await readFile(f.manifestPath)
  await writeFile(f.manifestPath, Buffer.concat([manifest, Buffer.from('\n')]))
  assert.equal((await python.invoke(f.packageRoot)).export.error.code, 'SKILL_INPUT_INTEGRITY')
  await writeFile(f.manifestPath, manifest)
  const refs = join(f.packageRoot, 'references')
  await rm(refs, { recursive: true })
  await symlink(f.config.workspaceDir, refs, process.platform === 'win32' ? 'junction' : 'dir')
  assert.equal((await python.invoke(refs)).export.error.code, 'PATH_DENIED')
  assert.equal(python.calls(), 0)
})
