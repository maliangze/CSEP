import type { BigIntStats } from 'node:fs'

export function attachmentVersion(info: BigIntStats): string {
  return `${info.dev}:${info.ino}:${info.birthtimeNs}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`
}
