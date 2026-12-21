import { spawnSync } from 'node:child_process'
import { existsSync, realpathSync, statSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, isAbsolute, join, normalize, relative, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import { extractFile, getRawHeader } from '@electron/asar'
import semver from 'semver'
import ts from 'typescript'

const require = createRequire(import.meta.url)
const packagePath = /^(?:node_modules\/(?:@[^/]+\/)?[^/]+\/)+package\.json$/

function collectImports(file, source, imports) {
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, false, ts.ScriptKind.JS)
  const loaders = new Set(['require'])
  const isCreateRequire = node => ts.isCallExpression(node) && node.arguments.length === 1
    && ts.isPropertyAccessExpression(node.arguments[0]) && ts.isMetaProperty(node.arguments[0].expression)
    && node.arguments[0].name.text === 'url' && (
    ts.isIdentifier(node.expression) && node.expression.text === 'createRequire'
    || ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === 'createRequire'
  )
  function add(node, mode) {
    if (!node || !ts.isStringLiteralLike(node)) return
    const name = node.text
    if (name.startsWith('.') || name.startsWith('/') || name.startsWith('node:') || name === 'electron') return
    imports.push({ file, mode, name })
  }
  function visit(node) {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) add(node.moduleSpecifier, 'import')
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer && isCreateRequire(node.initializer)) {
      loaders.add(node.name.text)
    }
    if (ts.isCallExpression(node)) {
      const target = node.expression
      if (target.kind === ts.SyntaxKind.ImportKeyword) add(node.arguments[0], 'import')
      const loader = ts.isPropertyAccessExpression(target) && target.name.text === 'resolve' ? target.expression : target
      if ((ts.isIdentifier(loader) && loaders.has(loader.text)) || isCreateRequire(loader)) {
        add(node.arguments[0], 'require')
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(tree)
}

// Delegate main, exports, subpaths and conditions to the target runtime, without executing application code.
const resolveProbe = `
import { readFileSync, realpathSync, statSync } from 'node:fs'
import { createRequire, isBuiltin } from 'node:module'
import { join, relative, isAbsolute, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
const archive = process.argv[1]
const errors = []
for (const { file, mode, name } of JSON.parse(readFileSync(0, 'utf8'))) {
  if (isBuiltin(name)) continue
  const parent = join(archive, file)
  try {
    const target = mode === 'import'
      ? fileURLToPath(import.meta.resolve(name, pathToFileURL(parent).href))
      : createRequire(parent).resolve(name)
    const path = relative(archive, realpathSync(target))
    if (path === '..' || path.startsWith('..' + sep) || isAbsolute(path)) throw new Error('resolved outside app.asar')
    if (!statSync(target).isFile()) throw new Error('target is not a file')
  } catch (error) {
    errors.push(file + ' -> ' + mode + ' ' + name + ': ' + error.message)
  }
}
process.stdout.write(JSON.stringify(errors))
`

function verifyImports(archive, imports) {
  if (!imports.length) return []
  const env = { ...process.env, ELECTRON_RUN_AS_NODE: '1' }
  delete env.NODE_OPTIONS
  delete env.NODE_PATH
  const result = spawnSync(require('electron'), [
    '--experimental-import-meta-resolve', '--input-type=module', '--eval', resolveProbe, archive,
  ], { input: JSON.stringify(imports), encoding: 'utf8', cwd: dirname(archive), env, timeout: 30_000, windowsHide: true })
  if (result.error) throw result.error
  if (result.status !== 0) throw new Error('Packaged dependency resolution failed: ' + result.stderr)
  return JSON.parse(result.stdout)
}

function packageFrom(packages, caller, name) {
  let directory = caller
  for (;;) {
    const target = directory.split(sep).at(-1) === 'node_modules'
      ? undefined : packages.get(join(directory, 'node_modules', name))
    if (target) return target
    if (!directory || directory === '.') return undefined
    directory = dirname(directory)
  }
}

function supports(list, value) {
  if (!list?.length) return true
  return !list.includes('!' + value) && (list.includes(value) || list.includes('any') || list.every(item => item.startsWith('!')))
}

function inside(root, file) {
  const path = relative(root, file)
  return path !== '..' && !path.startsWith('..' + sep) && !isAbsolute(path)
}

export function verifyPackagedDependencies(archive, { platform = process.platform, arch = process.arch } = {}) {
  archive = realpathSync(resolve(archive))
  const unpacked = archive + '.unpacked'
  const packages = new Map()
  const imports = []
  const errors = []
  let edges = 0
  let nativeFiles = 0

  function walk(files, parent = '') {
    for (const [name, entry] of Object.entries(files)) {
      const path = parent + name
      if (entry.files) {
        walk(entry.files, path + '/')
        continue
      }
      if (entry.unpacked && 'size' in entry) {
        const physical = join(unpacked, path)
        if (!existsSync(physical) || !inside(unpacked, realpathSync(physical))
          || !statSync(physical).isFile() || statSync(physical).size !== entry.size) {
          errors.push(`app.asar.unpacked/${path}: missing, outside the package, or unexpected size`)
        }
      }
      if (path.endsWith('.node')) nativeFiles++
      if (/^out\/(?:(?:main|preload)\/.*|[^/]+)\.[cm]?js$/.test(path)) {
        collectImports(path, extractFile(archive, normalize(path)).toString(), imports)
      }
      if (path === 'package.json' || packagePath.test(path)) {
        if (entry.unpacked && !existsSync(join(unpacked, path))) continue
        const metadata = JSON.parse(extractFile(archive, normalize(path)).toString())
        packages.set(path === 'package.json' ? '' : dirname(normalize(path)), metadata)
      }
    }
  }

  walk(getRawHeader(archive).header.files)
  if (!packages.has('')) throw new Error('Missing packaged application manifest')
  for (const [caller, metadata] of packages) {
    if (!supports(metadata.os, platform) || !supports(metadata.cpu, arch)) continue
    const label = caller || '(application)'
    const dependencies = { ...metadata.peerDependencies, ...metadata.dependencies, ...metadata.optionalDependencies }
    for (const [name, specifier] of Object.entries(dependencies)) {
      if (name.startsWith('@types/')) continue
      const optional = Object.hasOwn(metadata.optionalDependencies ?? {}, name)
        || (!Object.hasOwn(metadata.dependencies ?? {}, name) && metadata.peerDependenciesMeta?.[name]?.optional)
      const target = packageFrom(packages, caller, name)
      if (!target && optional) continue
      edges++
      if (!target) {
        errors.push(`${label} -> ${name}@${specifier}: no package visible from the caller`)
        continue
      }
      const range = specifier.startsWith('npm:') ? specifier.slice(specifier.lastIndexOf('@') + 1) : specifier
      if (semver.validRange(range) && !semver.satisfies(target.version, range)) {
        errors.push(`${label} -> ${name}@${specifier}: resolved version ${target.version}`)
      }
    }
  }
  errors.push(...verifyImports(archive, imports))
  if (errors.length) throw new Error(`Packaged dependency verification failed (${errors.length}):\n${errors.join('\n')}`)
  return { packages: packages.size - 1, edges, nativeFiles, imports: imports.length }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try {
    if (process.argv.length !== 3) throw new Error('Usage: node scripts/verify-packaged-dependencies.mjs <app.asar>')
    console.log(JSON.stringify(verifyPackagedDependencies(process.argv[2])))
  } catch (error) {
    console.error(error.message)
    process.exitCode = 1
  }
}
