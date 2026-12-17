export interface RendererDocument {
  readonly url: string
  allows(url: string): boolean
}

/** Packaged builds always use the bundled UI. Development can use a loopback Vite server. */
export function createRendererDocument(bundledUrl: string, developmentUrl?: string): RendererDocument {
  const entry = new URL(developmentUrl || bundledUrl)
  if (developmentUrl && (
    !['http:', 'https:'].includes(entry.protocol) || !['localhost', '127.0.0.1', '[::1]'].includes(entry.hostname) ||
    entry.username || entry.password
  )) {
    throw new Error('Electron development renderer must use a loopback HTTP or HTTPS address.')
  }

  entry.hash = ''
  const url = entry.href
  return {
    url,
    allows(candidate) {
      try {
        const parsed = new URL(candidate)
        parsed.hash = ''
        return parsed.href === url
      } catch {
        return false
      }
    },
  }
}
