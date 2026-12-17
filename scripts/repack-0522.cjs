const fs = require('node:fs')
const path = require('node:path')
const assert = require('node:assert/strict')
const asar = require('@electron/asar')
const pkg = require('../package.json')
const sha = bytes => require('node:crypto').createHash('sha256').update(bytes).digest('hex')
const notes = fs.readFileSync('release-notes/0.5.22.md', 'utf8').trim().replaceAll('\r\n', '\n')
assert.equal(pkg.version, '0.5.22')

// Keep entry sizes and offsets fixed to preserve all other packaged files.
function patch(file) {
  const {header, headerString, headerSize} = asar.getRawHeader(file)
  const bytes = fs.readFileSync(file)
  assert(bytes.subarray(16, 16 + bytes.readUInt32LE(12)).equals(Buffer.from(headerString)))
  const changed = []
  function edit(name, transform) {
    const item = name.split(path.sep).reduce((dir, part) => dir.files[part], header)
    assert(!item.unpacked && !item.link)
    const start = 8 + headerSize + Number(item.offset)
    const raw = bytes.subarray(start, start + item.size)
    const info = item.integrity
    assert.equal(info.algorithm, 'SHA256')
    assert.equal(sha(raw), info.hash)
    const updated = Buffer.from(transform(raw.toString()))
    assert.equal(updated.length, raw.length)
    updated.copy(raw)
    info.hash = sha(raw)
    info.blocks = []
    for (let i = 0; i < raw.length; i += info.blockSize) info.blocks.push(sha(raw.subarray(i, i + info.blockSize)))
    changed.push([name, info.hash])
  }
  edit('package.json', text => {
    assert.equal(JSON.parse(text).version, '0.5.14')
    return text.replace('"version": "0.5.14"', '"version": "0.5.22"')
  })
  const marker = 'var define_SEP_CURRENT_RELEASE_default = '
  const found = asar.listPackage(file).map(p => p.slice(1)).filter(p => /^out[\\/]renderer[\\/]assets[\\/].+\.js$/.test(p) && asar.extractFile(file, p).includes(marker))
  assert.equal(found.length, 1)
  const replacement = `${marker}{ version: "0.5.22", notes: ${JSON.stringify(notes)} };`
  edit(found[0], text => {
    const match = /var define_SEP_CURRENT_RELEASE_default = \{ version: "0\.5\.14", notes: ("(?:[^"\\]|\\.)*") \};/.exec(text)
    assert(match && JSON.parse(match[1]).includes('微信连接器'))
    return text.replace(match[0], replacement + ' '.repeat(Buffer.byteLength(match[0]) - Buffer.byteLength(replacement)))
  })
  const updated = JSON.stringify(header)
  assert.equal(Buffer.byteLength(updated), Buffer.byteLength(headerString))
  bytes.write(updated, 16, 'utf8')
  fs.writeFileSync(file, bytes)
  asar.uncacheAll()
  assert.equal(sha(asar.getRawHeader(file).headerString), sha(updated))
  for (const [name, hash] of changed) assert.equal(sha(asar.extractFile(file, name)), hash)
  assert.equal(JSON.parse(asar.extractFile(file, 'package.json')).version, '0.5.22')
  assert(asar.extractFile(file, found[0]).includes(replacement))
  return { original: sha(headerString), hash: sha(updated) }
}

async function main() {
  if (process.argv[2] === 'check-copy') return console.log(patch(process.argv[3]))
  const mac = process.platform === 'darwin'
  const app = path.resolve('unpacked/元机AI.app')
  const contents = path.join(app, 'Contents')
  const resources = mac ? path.join(contents, 'Resources') : path.resolve('unpacked/resources')
  const { original, hash } = patch(path.join(resources, 'app.asar'))
  if (mac) {
    const plist = require('plist')
    const helpers = path.join(contents, 'Frameworks')
    const dirs = fs.readdirSync(helpers).filter(n => n.startsWith('元机AI Helper') && n.endsWith('.app'))
    assert.equal(dirs.length, 4)
    for (const dir of [contents, ...dirs.map(n => path.join(helpers, n, 'Contents'))]) {
      const file = path.join(dir, 'Info.plist')
      const info = plist.parse(fs.readFileSync(file, 'utf8'))
      assert.equal(info.CFBundleVersion, '0.5.14')
      info.CFBundleVersion = pkg.version
      if (info.CFBundleShortVersionString === '0.5.14') info.CFBundleShortVersionString = pkg.version
      if (dir === contents) {
        assert.equal(info.CFBundleShortVersionString, pkg.version)
        const integrity = info.ElectronAsarIntegrity['Resources/app.asar']
        assert.equal(integrity.hash, original)
        integrity.hash = hash
      }
      fs.writeFileSync(file, plist.build(info))
    }
    const ignore = pkg.build.mac.signIgnore.map(rule => new RegExp(rule))
    await require('./mac-adhoc-sign.cjs')({ app, platform: 'darwin', type: 'distribution', version: require('electron/package.json').version, ignore: file => ignore.some(re => re.test(file)) })
  } else {
    assert.equal(process.platform, 'win32')
    const exe = path.resolve('unpacked/元机AI.exe')
    const data = fs.readFileSync(exe)
    const start = data.indexOf(original)
    assert(start > 0 && start === data.lastIndexOf(original))
    data.write(hash, start, 'ascii')
    fs.writeFileSync(exe, data)
    await require('builder-util').executeAppBuilder(['rcedit', '--args', JSON.stringify([exe, '--set-file-version', pkg.version, '--set-product-version', `${pkg.version}.0`])])
    assert(fs.readFileSync(exe).includes(hash))
  }
  await (await import('./office-assets.mjs')).verifyOfficeAssets(resources, process.platform, process.arch)
  require('node:child_process').execFileSync(process.execPath, ['scripts/verify-packaged-runtime.mjs', path.join(resources, 'app.asar')], { stdio: 'inherit' })
}
main().catch(error => { console.error(error.message.slice(0, 500)); process.exitCode = 1 })
