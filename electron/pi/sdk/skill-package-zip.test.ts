import { describe, it } from 'node:test'
import * as assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, rm, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { packageCrc32, packageSha256, readSkillZip, packageCache, packageManifestName, verifyPackageCache, type SkillPackageFile } from './skill-package-zip'
import { zipFixture, zipDescriptor } from './skill-package-zip.fixture'
import { skillZipEnd } from '../../common/skill-zip-format'

const entry = { path: 'SKILL.md', bytes: Buffer.from('---\nname: orders\ndescription: Orders\n---\n# Work') }
const guide = { path: 'references/guide.md', bytes: Buffer.from('Guide') }

describe('authenticated ZIP reader', () => {
  it('reads ZIP64 entry sizes and offsets with store, deflate and data descriptors', () => {
    const files = [entry, guide]
    for (const deflate of [false, true]) for (const descriptor of [false, true]) {
      const bytes = zipFixture(files, { zip64: true, deflate, descriptor })
      assert.deepEqual(readSkillZip(bytes, zipDescriptor(bytes, files)), files)
    }
  })

  it('reads ZIP64 end records beyond 65535 entries', () => {
    const files = [entry, ...Array.from({ length: 65535 }, (_, i) => ({ path: `files/${i}`, bytes: Buffer.alloc(0) }))]
    const bytes = zipFixture(files)
    const read = readSkillZip(bytes, zipDescriptor(bytes, files))
    assert.equal(read.length, files.length)
    assert.deepEqual(read.at(-1), files.at(-1))
  })

  it('validates ZIP64 end record counts, disk numbers, safe offsets and legacy consistency', () => {
    const files = [entry]
    const ordinary = zipFixture(files)
    const centralSize = ordinary.readUInt32LE(ordinary.length - 10)
    const centralStart = ordinary.readUInt32LE(ordinary.length - 6)
    const end = skillZipEnd(65536, centralSize, centralStart)
    end.writeBigUInt64LE(1n, 24); end.writeBigUInt64LE(1n, 32)
    const base = Buffer.concat([ordinary.subarray(0, -22), end])
    assert.deepEqual(readSkillZip(base, zipDescriptor(base, files)), files)
    const record = base.length - 98
    for (const mutate of [
      (bytes: Buffer) => { bytes.writeUInt32LE(1, record + 60) },
      (bytes: Buffer) => { bytes.writeUInt32LE(2, record + 72) },
      (bytes: Buffer) => { bytes.writeBigUInt64LE(1n << 63n, record + 64) },
      (bytes: Buffer) => { bytes.writeBigUInt64LE(43n, record + 4) },
      (bytes: Buffer) => { bytes.writeBigUInt64LE(2n, record + 24) },
      (bytes: Buffer) => { bytes.writeUInt32LE(centralStart + 1, record + 92) },
    ]) {
      const bytes = Buffer.from(base)
      mutate(bytes)
      assert.throws(() => readSkillZip(bytes, zipDescriptor(bytes, files)), { code: 'SKILL_ZIP_FORMAT_INVALID' })
    }
  })

  it('accepts a legacy ZIP at its maximum entry count without requiring a ZIP64 locator', () => {
    const files = [entry, ...Array.from({ length: 65534 }, (_, i) => ({ path: `files/${i}`, bytes: Buffer.alloc(0) }))]
    const zip64 = zipFixture(files)
    const bytes = Buffer.concat([zip64.subarray(0, -98), zip64.subarray(-22)])
    assert.equal(readSkillZip(bytes, zipDescriptor(bytes, files)).length, files.length)
  })

  it('rejects unsafe or contradictory ZIP64 size and offset metadata', () => {
    const files = [entry]
    const base = zipFixture(files, { zip64: true })
    const central = base.readUInt32LE(base.length - 6)
    const extra = central + 46 + Buffer.byteLength(entry.path)
    for (const mutate of [
      (bytes: Buffer) => { bytes.writeBigUInt64LE(1n << 63n, extra + 4) },
      (bytes: Buffer) => { bytes.writeUInt16LE(23, extra + 2) },
      (bytes: Buffer) => { bytes.writeBigUInt64LE(1n, extra + 20) },
      (bytes: Buffer) => { bytes.writeBigUInt64LE(1n, 30 + Buffer.byteLength(entry.path) + 4) },
    ]) {
      const bytes = Buffer.from(base)
      mutate(bytes)
      assert.throws(() => readSkillZip(bytes, zipDescriptor(bytes, files)), /员工技能包/)
    }
  })

  it('matches known CRC32 and preserves store/deflate/descriptor/directory contents', () => {
    assert.equal(packageCrc32(Buffer.from('123456789')), 0xcbf43926)
    for (const deflate of [false, true]) for (const descriptor of [false, true]) {
      const files = [entry, { path: 'references/', bytes: Buffer.alloc(0) }, guide]
      const bytes = zipFixture(files, { deflate, descriptor })
      assert.deepEqual(readSkillZip(bytes, zipDescriptor(bytes, files)), [entry, { path: 'references', bytes: Buffer.alloc(0), directory: true }, guide])
    }
  })

  it('accepts SEP-compatible DEFLATE empty files and directories with or without UTF-8 flags', () => {
    const files = [entry, { path: '附件/', bytes: Buffer.alloc(0) }, { path: '附件/空.txt', bytes: Buffer.alloc(0) }, guide]
    for (const utf8Flag of [true, false]) for (const unicodePathExtra of [true, false]) {
      const bytes = zipFixture(files, { deflate: true, deflateDirectories: true, utf8Flag, unicodePathExtra })
      assert.deepEqual(readSkillZip(bytes, zipDescriptor(bytes, files)), [entry, { path: '附件', bytes: Buffer.alloc(0), directory: true }, files[2], guide])
    }
  })

  it('preserves compatibility with DEFLATE directories that have no compressed payload', () => {
    const directory = { path: 'assets/', bytes: Buffer.alloc(0) }
    const files = [directory, entry]
    const bytes = zipFixture(files)
    const central = bytes.readUInt32LE(bytes.length - 6)
    bytes.writeUInt16LE(8, 8)
    bytes.writeUInt16LE(8, central + 10)
    assert.deepEqual(readSkillZip(bytes, zipDescriptor(bytes, files)), [{ path: 'assets', bytes: Buffer.alloc(0), directory: true }, entry])
  })

  it('rejects directory data that is corrupt, non-empty, or inconsistent with its declared size', () => {
    const directory = { path: 'assets/', bytes: Buffer.alloc(0) }
    const files = [directory, entry]
    const corrupt = zipFixture(files, { deflateDirectories: true })
    corrupt[30 + Buffer.byteLength(directory.path)] = 0xff
    assert.throws(() => readSkillZip(corrupt, zipDescriptor(corrupt, files)), { code: 'SKILL_ZIP_FORMAT_INVALID' })

    for (const deflateDirectories of [false, true]) {
      const nonempty = [{ ...directory, bytes: Buffer.from('x') }, entry]
      const bytes = zipFixture(nonempty, { deflateDirectories })
      assert.throws(() => readSkillZip(bytes, zipDescriptor(bytes, nonempty)), { code: 'SKILL_ZIP_INTEGRITY_INVALID' })
      const central = bytes.readUInt32LE(bytes.length - 6)
      bytes.writeUInt32LE(0, 14); bytes.writeUInt32LE(0, 22)
      bytes.writeUInt32LE(0, central + 16); bytes.writeUInt32LE(0, central + 24)
      assert.throws(() => readSkillZip(bytes, zipDescriptor(bytes, nonempty)), { code: 'SKILL_ZIP_INTEGRITY_INVALID' })
    }
  })

  it('rejects invalid UTF-8 and conflicting Unicode Path extra fields', () => {
    const files = [entry, guide]
    const invalidName = zipFixture(files, { utf8Flag: false })
    invalidName[30] = 0xff
    invalidName[invalidName.readUInt32LE(invalidName.length - 6) + 46] = 0xff
    assert.throws(() => readSkillZip(invalidName, zipDescriptor(invalidName, files)), { code: 'SKILL_ZIP_PATH_INVALID' })

    const base = zipFixture(files, { unicodePathExtra: true })
    const central = base.readUInt32LE(base.length - 6)
    for (const offset of [30, central + 46]) {
      for (const relative of [4, 5, 9]) {
        const bytes = Buffer.from(base)
        bytes[offset + Buffer.byteLength(entry.path) + relative] ^= 1
        assert.throws(() => readSkillZip(bytes, zipDescriptor(bytes, files)), { code: 'SKILL_ZIP_PATH_INVALID' })
      }
    }
  })

  it('reads signed and unsigned data descriptors even when an entry CRC equals the optional signature', () => {
    const collision = { path: 'collision.bin', bytes: Buffer.from([172, 10, 122, 213]) }
    assert.equal(packageCrc32(collision.bytes), 0x08074b50)
    const files = [entry, collision]
    for (const zip64 of [false, true]) for (const descriptorSignature of [false, true]) {
      const bytes = zipFixture(files, { zip64, deflate: true, descriptor: true, descriptorSignature })
      assert.deepEqual(readSkillZip(bytes, zipDescriptor(bytes, files)), files)
    }
  })

  for (const path of ['../escape', '/absolute', 'C:/escape', 'a\\b', 'a//b', './a', 'a/../b', 'a/./b', 'a\u0000b', 'a\nb', 'a\u007fb',
    'a/．．/b', 'a/／b', 'a/CON.txt', 'a/COM¹.txt', 'a/ＣＯＭ１', 'a/ｎｕｌ.txt', 'a?', 'a|', 'a＜', 'a.', 'a/\u202efile', '.sep-package-manifest.json']) {
    it('rejects unsafe package path ' + JSON.stringify(path), () => {
      const files = [entry, { path, bytes: Buffer.from('x') }]
      const bytes = zipFixture(files)
      assert.throws(() => readSkillZip(bytes, zipDescriptor(bytes, files)), { code: 'SKILL_ZIP_PATH_INVALID' })
    })
  }

  for (const paths of [
    ['references/a.md', 'references/a.md'], ['references/a.md', 'references/A.md'], ['references/a.md', 'references/ａ.md'],
    ['references/a.md', 'References/b.md'], ['scripts', 'scripts/run.py'], ['skill.md'],
  ]) {
    it('rejects duplicate, normalization, parent and entry collisions: ' + paths.join(', '), () => {
      const files = [entry, ...paths.map(path => ({ path, bytes: Buffer.from('x') }))]
      const bytes = zipFixture(files)
      assert.throws(() => readSkillZip(bytes, zipDescriptor(bytes, files)), { code: 'SKILL_ZIP_PATH_INVALID' })
    })
  }

  it('preserves additional skill entries at distinct safe paths', () => {
    const files = [entry, { ...entry, path: 'extra/SKILL.md' }, { ...entry, path: 'archive/skill.md' }, guide]
    const bytes = zipFixture(files)
    assert.deepEqual(readSkillZip(bytes, zipDescriptor(bytes, files)), files)
  })

  it('rejects links and special filesystem node types', () => {
    for (const mode of [0xa1ff, 0x21ff, 0x11ff, 0x61ff]) {
      const files = [entry]
      const bytes = zipFixture(files, { mode })
      assert.throws(() => readSkillZip(bytes, zipDescriptor(bytes, files)), { code: 'SKILL_ZIP_PATH_INVALID' })
    }
  })

  it('rejects count, artifact and entry mismatches; approval-body identity is validated by the installer', () => {
    const files = [entry, guide]
    const bytes = zipFixture(files)
    const artifact = zipDescriptor(bytes, files)
    for (const override of [{ fileCount: 1 }, { byteLength: bytes.length + 1 }, { artifactSha256: 'a'.repeat(64) },
      { entrySha256: 'a'.repeat(64) }, { entryPath: 'other/SKILL.md' }]) {
      assert.throws(() => readSkillZip(bytes, { ...artifact, ...override }), { code: 'SKILL_ZIP_INTEGRITY_INVALID' })
    }
    assert.deepEqual(readSkillZip(bytes, { ...artifact, approvedContentSha256: 'a'.repeat(64) }), files)
  })

  it('rejects CRC, central/local identity, encryption, unsupported codecs, split disks, overlap and truncated bytes', () => {
    const files = [entry, guide]
    const base = zipFixture(files)
    const central = base.readUInt32LE(base.length - 6)
    const end = base.length - 22
    const mutations: Array<(bytes: Buffer) => void> = [
      bytes => { bytes[30 + Buffer.byteLength(entry.path)] ^= 1 },
      bytes => { bytes[30] ^= 1 },
      bytes => { bytes.writeUInt16LE(1, central + 8) },
      bytes => { bytes.writeUInt16LE(12, central + 10) },
      bytes => { bytes.writeUInt16LE(1, end + 4) },
      bytes => { bytes.writeUInt16LE(1, central + 34) },
      bytes => { bytes.writeUInt32LE(0xffffffff, central + 24) },
      bytes => { bytes.writeUInt32LE(1, central + 42) },
      bytes => { bytes.writeUInt32LE(0, central + 46 + Buffer.byteLength(entry.path) + 42) },
      bytes => { bytes.writeUInt16LE(3, end + 10) },
    ]
    for (const mutate of mutations) {
      const bytes = Buffer.from(base)
      mutate(bytes)
      assert.throws(() => readSkillZip(bytes, { ...zipDescriptor(base, files), artifactSha256: packageSha256(bytes) }), /员工技能包/)
    }
    const truncated = base.subarray(0, base.length - 1)
    assert.throws(() => readSkillZip(truncated, zipDescriptor(truncated, files)), { code: 'SKILL_ZIP_FORMAT_INVALID' })
  })

  it('accepts entries and packages above old size limits', () => {
    const files = [
      { path: 'SKILL.md', bytes: Buffer.alloc(500 * 1024 + 1, 0x23) },
      { path: 'references/large.bin', bytes: Buffer.alloc(64 * 1024 * 1024 + 1, 0x61) },
    ]
    const bytes = zipFixture(files, { deflate: true })
    const read = readSkillZip(bytes, zipDescriptor(bytes, files))
    assert.equal(read[0]?.bytes.length, files[0]?.bytes.length)
    assert.equal(read[1]?.bytes.length, files[1]?.bytes.length)
  })

  for (const files of [
    [entry, ...Array.from({ length: 500 }, (_, i) => ({ path: `files/${i}`, bytes: Buffer.alloc(0) }))],
    [...Array.from({ length: 501 }, (_, i) => ({ path: `directory-${i}/`, bytes: Buffer.alloc(0) })), entry],
  ]) {
    it(`accepts ${files.length} ZIP entries with ${files.filter(file => !file.path.endsWith('/')).length} files and verifies the declared count`, () => {
      const bytes = zipFixture(files)
      const artifact = zipDescriptor(bytes, files)
      const read = readSkillZip(bytes, artifact)
      assert.deepEqual(read, files.map(file => file.path.endsWith('/')
        ? { path: file.path.slice(0, -1), bytes: file.bytes, directory: true }
        : file))
      assert.throws(() => readSkillZip(bytes, { ...artifact, fileCount: artifact.fileCount + 1 }), { code: 'SKILL_ZIP_INTEGRITY_INVALID' })
    })
  }

  const largeCaches: Array<{ name: string; files: SkillPackageFile[] }> = [
    { name: 'more than 500 files', files: [entry, ...Array.from({ length: 500 }, (_, i) => ({ path: `file-${i}`, bytes: Buffer.from('data') }))] },
    { name: 'more than 500 explicit directories', files: [entry, ...Array.from({ length: 501 }, (_, i) => ({ path: `directory-${i}`, bytes: Buffer.alloc(0), directory: true as const }))] },
    // Implicit parents exceed the old traversal limit without exceeding either old manifest limit.
    { name: 'more than 2000 filesystem entries', files: [entry, ...Array.from({ length: 400 }, (_, i) => ({ path: `tree-${i}/a/b/c/file`, bytes: Buffer.from('data') }))] },
  ]
  for (const { name, files } of largeCaches) {
    it(`verifies a cache with ${name} and still rejects tampered content`, async t => {
      const root = await mkdtemp(join(tmpdir(), 'sep-zip-count-'))
      t.after(() => rm(root, { recursive: true, force: true }))
      for (const file of files) {
        const path = join(root, file.path)
        await mkdir(file.directory ? path : dirname(path), { recursive: true })
        if (!file.directory) await writeFile(path, file.bytes)
      }
      const manifest = Buffer.from(JSON.stringify(packageCache(files, entry.path)))
      await writeFile(join(root, packageManifestName), manifest)
      const verify = () => verifyPackageCache(join(root, entry.path), manifest)
      assert.doesNotThrow(verify)
      await writeFile(join(root, entry.path), Buffer.alloc(entry.bytes.length, 0x23))
      assert.throws(verify, /unsafe/)
    })
  }

  it('accepts a ZIP artifact larger than 20 MB', () => {
    const files = [entry, { path: 'references/large.bin', bytes: Buffer.alloc(20 * 1024 * 1024 + 1, 0x61) }]
    const bytes = zipFixture(files)
    assert.ok(bytes.length > 20 * 1024 * 1024)
    assert.deepEqual(readSkillZip(bytes, zipDescriptor(bytes, files)), files)
  })

  it('checks empty directories, complete inventory, manifest tampering and attachment/ancestor symlinks', async t => {
    const root = await mkdtemp(join(tmpdir(), 'sep-zip-cache-'))
    t.after(() => rm(root, { recursive: true, force: true }))
    const directory = join(root, 'package')
    const files = [entry, guide, { path: 'output/empty', bytes: Buffer.alloc(0), directory: true as const }]
    const manifest = Buffer.from(JSON.stringify(packageCache(files, entry.path)))
    await mkdir(join(directory, 'references'), { recursive: true })
    await mkdir(join(directory, 'output/empty'), { recursive: true })
    await writeFile(join(directory, entry.path), entry.bytes)
    await writeFile(join(directory, guide.path), guide.bytes)
    const manifestPath = join(directory, packageManifestName)
    await writeFile(manifestPath, manifest)
    const verify = () => verifyPackageCache(join(directory, entry.path), manifest)
    assert.doesNotThrow(verify)
    await writeFile(join(directory, 'unexpected'), 'extra')
    assert.throws(verify, /unsafe/)
    await rm(join(directory, 'unexpected'))
    await writeFile(manifestPath, '{}')
    assert.throws(verify, /unsafe/)
    await writeFile(manifestPath, manifest)
    await rm(join(directory, guide.path))
    const linked = await symlink(join(directory, entry.path), join(directory, guide.path), 'file').then(() => true, error => {
      if (process.platform !== 'win32' || error.code !== 'EPERM') throw error
      t.diagnostic('File symlink check requires Windows Developer Mode or symlink privileges')
      return false
    })
    if (linked) {
      assert.throws(verify, /unsafe/)
      await rm(join(directory, guide.path))
    }
    await writeFile(join(directory, guide.path), guide.bytes)
    await symlink(directory, join(root, 'alias'), process.platform === 'win32' ? 'junction' : 'dir')
    assert.throws(() => verifyPackageCache(join(root, 'alias/SKILL.md'), manifest), /unsafe/)
    await rm(join(directory, 'output/empty'), { recursive: true })
    assert.throws(verify, /unsafe/)
  })
})
