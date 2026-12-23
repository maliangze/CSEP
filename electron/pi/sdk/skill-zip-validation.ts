/**
 * ZIP v1 installation validation shared by CSEP and SEP. Keep this Node-only
 * module identical to the counterpart in the other repository.
 */
import { createHash } from 'node:crypto'
import { inflateRawSync } from 'node:zlib'

export const packageManifestName = '.sep-package-manifest.json'
export interface SkillPackageFile { path: string; bytes: Buffer; directory?: true }
export interface SkillZipIdentity {
  byteLength: number
  artifactSha256: string
  fileCount: number
  entryPath: string
  entrySha256: string
}

export type ZipErrorCode = 'SKILL_ZIP_FORMAT_INVALID' | 'SKILL_ZIP_PATH_INVALID' | 'SKILL_ZIP_INTEGRITY_INVALID'
export class SkillZipValidationError extends Error {
  constructor(readonly code: ZipErrorCode, readonly reason: string) {
    super(reason)
    this.name = 'SkillZipValidationError'
  }
}

function invalidZip(reason: string, code: ZipErrorCode = 'SKILL_ZIP_FORMAT_INVALID'): never {
  throw new SkillZipValidationError(code, reason)
}

export function packageSha256(bytes: Buffer): string { return createHash('sha256').update(bytes).digest('hex') }

function skillNameComparisonKey(value: string): string { return value.normalize('NFKC').toLowerCase() }

const crcTable = Uint32Array.from({ length: 256 }, (_, value) => {
  let crc = value
  for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0)
  return crc >>> 0
})
export function packageCrc32(bytes: Buffer): number {
  let crc = 0xffffffff
  for (const byte of bytes) crc = (crc >>> 8) ^ crcTable[(crc ^ byte) & 255]
  return (crc ^ 0xffffffff) >>> 0
}

export function safePackagePath(path: string, isSafeSkillPathComponent: (part: string) => boolean): boolean {
  const parts = path.split('/')
  return path.length > 0 && parts.every(part => {
    const key = skillNameComparisonKey(part)
    return isSafeSkillPathComponent(part) && !/[\p{Cc}\p{Cf}]/u.test(key)
      && key !== packageManifestName
  })
}

function uint64(bytes: Buffer, offset: number): number {
  if (offset < 0 || offset + 8 > bytes.length) invalidZip('truncated ZIP64 integer')
  const value = bytes.readBigUInt64LE(offset)
  if (value > BigInt(Number.MAX_SAFE_INTEGER)) invalidZip('ZIP64 integer exceeds safe range')
  return Number(value)
}

function zip64Extra(bytes: Buffer, fields: readonly boolean[], rawName: Buffer): number[] {
  let zip64: Buffer | undefined
  let unicodePath = false
  for (let offset = 0; offset < bytes.length;) {
    if (offset + 4 > bytes.length) invalidZip('truncated ZIP extra field header')
    const id = bytes.readUInt16LE(offset)
    const length = bytes.readUInt16LE(offset + 2)
    if (offset + 4 + length > bytes.length) invalidZip('truncated ZIP extra field')
    const data = bytes.subarray(offset + 4, offset + 4 + length)
    if (id === 1) {
      if (zip64) invalidZip('duplicate ZIP64 extra field')
      zip64 = data
    } else if (id === 0x7075) {
      // SEP decodes raw filenames as UTF-8. A redundant Unicode Path field may
      // accompany that name but must never select a different extraction path.
      if (unicodePath || data.length < 5 || data[0] !== 1 || data.readUInt32LE(1) !== packageCrc32(rawName)
        || !data.subarray(5).equals(rawName)) invalidZip('conflicting or invalid Unicode Path extra field', 'SKILL_ZIP_PATH_INVALID')
      unicodePath = true
    }
    offset += 4 + length
  }
  const required = fields.filter(Boolean).length * 8
  if (required ? !zip64 || zip64.length !== required : zip64 !== undefined) invalidZip('inconsistent ZIP64 extra field')
  let cursor = 0
  return fields.map(required => {
    if (!required) return 0
    const value = uint64(zip64!, cursor); cursor += 8; return value
  })
}

/** Authenticated in-memory ZIP reader. No extraction library, process, or dependency is needed. */
export function validateSkillZip(
  bytes: Buffer,
  artifact: SkillZipIdentity,
  isSafeSkillPathComponent: (part: string) => boolean,
  validatePaths?: (paths: readonly string[]) => void,
  onFile?: (file: SkillPackageFile) => void,
): void {
  if (bytes.length !== artifact.byteLength || packageSha256(bytes) !== artifact.artifactSha256) invalidZip('artifact length or SHA256 mismatch', 'SKILL_ZIP_INTEGRITY_INVALID')
  let end = -1
  for (let offset = bytes.length - 22; offset >= Math.max(0, bytes.length - 65557); offset--) {
    if (bytes.readUInt32LE(offset) === 0x06054b50 && offset + 22 + bytes.readUInt16LE(offset + 20) === bytes.length) { end = offset; break }
  }
  if (end < 0 || bytes.readUInt16LE(end + 4) !== 0 || bytes.readUInt16LE(end + 6) !== 0) invalidZip('missing ZIP end record or split archive')
  let count = bytes.readUInt16LE(end + 10)
  let centralSize = bytes.readUInt32LE(end + 12)
  let centralStart = bytes.readUInt32LE(end + 16)
  let centralEnd = end
  if (bytes.readUInt16LE(end + 8) !== count) invalidZip('inconsistent central directory entry counts')
  const locator = end - 20
  if (locator >= 0 && bytes.readUInt32LE(locator) === 0x07064b50) {
    if (bytes.readUInt32LE(locator + 4) !== 0 || bytes.readUInt32LE(locator + 16) !== 1) invalidZip('split ZIP64 archive')
    const record = uint64(bytes, locator + 8)
    if (record + 56 > locator || bytes.readUInt32LE(record) !== 0x06064b50
      || uint64(bytes, record + 4) < 44 || uint64(bytes, record + 4) !== locator - record - 12
      || bytes.readUInt32LE(record + 16) !== 0 || bytes.readUInt32LE(record + 20) !== 0) invalidZip('invalid ZIP64 end record')
    const fullCount = uint64(bytes, record + 32)
    const fullSize = uint64(bytes, record + 40)
    const fullStart = uint64(bytes, record + 48)
    if (uint64(bytes, record + 24) !== fullCount
      || (count !== 0xffff && count !== fullCount)
      || (centralSize !== 0xffffffff && centralSize !== fullSize)
      || (centralStart !== 0xffffffff && centralStart !== fullStart)) invalidZip('inconsistent ZIP64 end record')
    count = fullCount; centralSize = fullSize; centralStart = fullStart; centralEnd = record
  } else if (centralSize === 0xffffffff || centralStart === 0xffffffff) invalidZip('missing ZIP64 end record')
  if (!count || count > centralSize / 46 || centralStart + centralSize !== centralEnd) invalidZip('invalid central directory size or offset')
  if (validatePaths) {
    const names: string[] = []
    let offset = centralStart
    for (let index = 0; index < count; index++) {
      if (offset + 46 > centralEnd || bytes.readUInt32LE(offset) !== 0x02014b50) invalidZip('invalid central directory entry')
      const nameLength = bytes.readUInt16LE(offset + 28)
      const next = offset + 46 + nameLength + bytes.readUInt16LE(offset + 30) + bytes.readUInt16LE(offset + 32)
      if (next > centralEnd) invalidZip('truncated central directory entry')
      let name: string
      try { name = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes.subarray(offset + 46, offset + 46 + nameLength)) } catch { invalidZip('filename is not valid UTF-8', 'SKILL_ZIP_PATH_INVALID') }
      const path = name.endsWith('/') ? name.slice(0, -1) : name
      if (!safePackagePath(path, isSafeSkillPathComponent)) invalidZip('unsafe entry path', 'SKILL_ZIP_PATH_INVALID')
      names.push(path)
      offset = next
    }
    if (offset !== centralEnd) invalidZip('central directory size mismatch')
    validatePaths(names)
  }
  let fileCount = 0
  let entryMatches = false
  const entryPaths: string[] = []
  const paths = new Map<string, boolean>()
  const ranges: Array<[number, number]> = []
  let cursor = centralStart
  for (let index = 0; index < count; index++) {
    if (cursor + 46 > centralEnd || bytes.readUInt32LE(cursor) !== 0x02014b50) invalidZip('invalid central directory entry')
    const flags = bytes.readUInt16LE(cursor + 8)
    const method = bytes.readUInt16LE(cursor + 10)
    const crc = bytes.readUInt32LE(cursor + 16)
    let compressed = bytes.readUInt32LE(cursor + 20)
    let size = bytes.readUInt32LE(cursor + 24)
    const nameLength = bytes.readUInt16LE(cursor + 28)
    const extraLength = bytes.readUInt16LE(cursor + 30)
    const commentLength = bytes.readUInt16LE(cursor + 32)
    const attributes = bytes.readUInt32LE(cursor + 38)
    let local = bytes.readUInt32LE(cursor + 42)
    const next = cursor + 46 + nameLength + extraLength + commentLength
    if (next > centralEnd || bytes.readUInt16LE(cursor + 34) !== 0) invalidZip('truncated central directory entry or split archive')
    if (flags & ~0x080e || ![0, 8].includes(method) || (method === 0 && (flags & 6))) invalidZip('encrypted entry or unsupported compression flags or method')
    const rawName = bytes.subarray(cursor + 46, cursor + 46 + nameLength)
    // SEP validates the raw filename as UTF-8 even when the language flag is absent.
    let name: string
    try { name = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(rawName) } catch { invalidZip('filename is not valid UTF-8', 'SKILL_ZIP_PATH_INVALID') }
    const directory = name.endsWith('/')
    const path = directory ? name.slice(0, -1) : name
    if (!safePackagePath(path, isSafeSkillPathComponent)) invalidZip('unsafe entry path', 'SKILL_ZIP_PATH_INVALID')
    const key = skillNameComparisonKey(path)
    const type = (attributes >>> 16) & 0xf000
    if (paths.has(key)) invalidZip('duplicate or equivalent entry path', 'SKILL_ZIP_PATH_INVALID')
    if ((type !== 0 && type !== (directory ? 0x4000 : 0x8000)) || Boolean(attributes & 0x10) && !directory) invalidZip('special file or inconsistent entry type', 'SKILL_ZIP_PATH_INVALID')
    paths.set(key, directory)
    entryPaths.push(path)
    const extended = zip64Extra(bytes.subarray(cursor + 46 + nameLength, cursor + 46 + nameLength + extraLength),
      [size === 0xffffffff, compressed === 0xffffffff, local === 0xffffffff], rawName)
    const centralZip64Size = size === 0xffffffff || compressed === 0xffffffff
    if (size === 0xffffffff) size = extended[0]
    if (compressed === 0xffffffff) compressed = extended[1]
    if (local === 0xffffffff) local = extended[2]
    if (local + 30 > centralStart || bytes.readUInt32LE(local) !== 0x04034b50 || bytes.readUInt16LE(local + 6) !== flags
      || bytes.readUInt16LE(local + 8) !== method || bytes.readUInt16LE(local + 26) !== nameLength) invalidZip('local header differs from central directory')
    const localExtra = bytes.readUInt16LE(local + 28)
    const start = local + 30 + nameLength + localExtra
    const dataEnd = start + compressed
    if (start > centralStart || dataEnd > centralStart) invalidZip('entry exceeds ZIP data bounds')
    if (!bytes.subarray(local + 30, local + 30 + nameLength).equals(rawName)) invalidZip('local entry name differs from central directory', 'SKILL_ZIP_PATH_INVALID')
    let localCompressed = bytes.readUInt32LE(local + 18)
    let localSize = bytes.readUInt32LE(local + 22)
    const localZip64Size = localSize === 0xffffffff || localCompressed === 0xffffffff
    const localExtended = zip64Extra(bytes.subarray(local + 30 + nameLength, start), [localSize === 0xffffffff, localCompressed === 0xffffffff], rawName)
    if (localSize === 0xffffffff) localSize = localExtended[0]
    if (localCompressed === 0xffffffff) localCompressed = localExtended[1]
    let rangeEnd = dataEnd
    if (flags & 8) {
      const wide = localZip64Size || centralZip64Size
      const descriptorSize = wide ? 20 : 12
      const matchesDescriptor = (offset: number): boolean => offset + descriptorSize <= centralStart
        && bytes.readUInt32LE(offset) === crc
        && (wide ? bytes.readBigUInt64LE(offset + 4) === BigInt(compressed) : bytes.readUInt32LE(offset + 4) === compressed)
        && (wide ? bytes.readBigUInt64LE(offset + 12) === BigInt(size) : bytes.readUInt32LE(offset + 8) === size)
      // The signature is optional, and a CRC can itself equal the signature.
      const signed = dataEnd + 4 <= centralStart && bytes.readUInt32LE(dataEnd) === 0x08074b50 && matchesDescriptor(dataEnd + 4)
      const unsigned = matchesDescriptor(dataEnd)
      if (signed === unsigned) invalidZip('invalid or ambiguous data descriptor')
      const descriptor = signed ? dataEnd + 4 : dataEnd
      rangeEnd = descriptor + descriptorSize
      for (const [value, expected] of [[bytes.readUInt32LE(local + 14), crc], [localCompressed, compressed], [localSize, size]]) {
        if (value !== 0 && value !== expected) invalidZip('local header integrity fields differ from data descriptor', 'SKILL_ZIP_INTEGRITY_INVALID')
      }
    } else if (bytes.readUInt32LE(local + 14) !== crc || localCompressed !== compressed || localSize !== size) invalidZip('local and central size or CRC mismatch', 'SKILL_ZIP_INTEGRITY_INVALID')
    ranges.push([local, rangeEnd])
    // SEP accepts empty directory entries encoded with DEFLATE. Verify their
    // bounded decompression just like a zero-length file, including CRC and size.
    if (directory && (size !== 0 || crc !== 0)) invalidZip('directory declares non-empty content', 'SKILL_ZIP_INTEGRITY_INVALID')
    const compressedBytes = bytes.subarray(start, dataEnd)
    let data: Buffer
    // Some writers mark a byte-free directory as DEFLATE without emitting a stream.
    if (method === 0 || (directory && compressed === 0)) {
      data = Buffer.from(compressedBytes)
    } else {
      let inflated: { buffer: Buffer; engine: { bytesWritten: number } }
      try {
        inflated = inflateRawSync(compressedBytes, { maxOutputLength: Math.max(1, size), info: true }) as unknown as typeof inflated
      } catch { invalidZip('invalid DEFLATE stream or output exceeds declared size') }
      if (inflated.engine.bytesWritten !== compressed) invalidZip('DEFLATE stream has trailing data')
      data = inflated.buffer
    }
    if (data.length !== size || packageCrc32(data) !== crc) invalidZip('entry size or CRC mismatch', 'SKILL_ZIP_INTEGRITY_INVALID')
    if (!directory) {
      fileCount++
      if (path === artifact.entryPath) entryMatches = packageSha256(data) === artifact.entrySha256
    }
    onFile?.(directory ? { path, bytes: data, directory: true } : { path, bytes: data })
    cursor = next
  }
  if (cursor !== centralEnd) invalidZip('central directory size mismatch')
  if (fileCount !== artifact.fileCount) invalidZip('artifact file count mismatch', 'SKILL_ZIP_INTEGRITY_INVALID')
  ranges.sort((a, b) => a[0] - b[0])
  let previous = 0
  for (const [start, finish] of ranges) { if (start !== previous) invalidZip('overlapping or non-contiguous ZIP entries'); previous = finish }
  if (previous !== centralStart) invalidZip('ZIP data section size mismatch')
  const spellings = new Map<string, string>()
  for (const key of paths.keys()) {
    const parts = key.split('/')
    for (let index = 1; index < parts.length; index++) if (paths.get(parts.slice(0, index).join('/')) === false) invalidZip('file and directory conflict', 'SKILL_ZIP_PATH_INVALID')
  }
  // Case/normalization aliases of implicit parent directories are also collisions.
  for (const path of entryPaths) {
    const parts = path.split('/')
    for (let index = 1; index <= parts.length; index++) {
      const spelling = parts.slice(0, index).join('/')
      const key = skillNameComparisonKey(spelling)
      if (spellings.has(key) && spellings.get(key) !== spelling) invalidZip('case or Unicode path conflict', 'SKILL_ZIP_PATH_INVALID')
      spellings.set(key, spelling)
    }
  }
  if (!entryMatches) invalidZip('approved entry missing or SHA256 mismatch', 'SKILL_ZIP_INTEGRITY_INVALID')
}
