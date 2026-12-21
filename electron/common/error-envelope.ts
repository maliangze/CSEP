export function errorRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

export function isSerializedError(value: string): boolean {
  return value.startsWith('{') || value.startsWith('[')
}

/** Visit error containers only, in outer-to-inner order; never walk echoed inputs. */
export function* errorEnvelope(value: unknown): Generator<Record<string, unknown>> {
  const queue = [{ value, depth: 0 }]
  const seen = new WeakSet<object>()
  for (let i = 0; i < queue.length && i < 256; i++) {
    const entry = queue[i]
    if (entry.depth > 8) continue
    let current = entry.value
    const add = (value: unknown) => {
      if (value != null && queue.length < 256) queue.push({ value, depth: entry.depth + 1 })
    }
    if (typeof current === 'string') {
      if (current.length > 32_768) continue
      const text = current.trim()
      if (isSerializedError(text)) {
        try { add(JSON.parse(text)); continue } catch { /* Plain error text. */ }
      }
      current = { message: text }
    }
    if (!current || typeof current !== 'object' || seen.has(current)) continue
    seen.add(current)
    if (Array.isArray(current)) { for (const child of current.slice(0, 50)) add(child); continue }
    const item = errorRecord(current)!
    yield item
    for (const key of ['error', 'errors', 'body', 'response', 'cause', 'detail', 'details', 'reason', 'diagnostic', 'rateLimit']) add(item[key])
    if (typeof item.message === 'string' && isSerializedError(item.message.trimStart())) add(item.message)
  }
}

export function errorHeader(value: unknown, name: string): string | null {
  if (value instanceof Headers) return value.get(name)
  for (const [key, entry] of Object.entries(errorRecord(value) ?? {})) {
    if (key.toLowerCase() === name && ['string', 'number', 'boolean'].includes(typeof entry)) return String(entry)
  }
  return null
}

function statusNumbers(values: unknown[]): number[] {
  return values.flatMap(value => typeof value === 'number' ? [value] : typeof value === 'string' && /^\d{3}$/.test(value.trim()) ? [Number(value)] : [])
}

/** Upstream compute headers are not the HTTP status of the client's own request. */
export function httpFailureStatus(value: unknown): number | undefined {
  const item = errorRecord(value)
  return item && statusNumbers([item.httpStatus, item.statusCode, item.status]).find(status => Number.isInteger(status) && status >= 400 && status < 600)
}

export function errorStatuses(item: Record<string, unknown>): number[] {
  return statusNumbers([item.httpStatus, item.statusCode, item.status, item.computeStatus,
    errorHeader(item.headers, 'x-compute-status'), errorHeader(item.diagnosticHeaders, 'x-compute-status')])
}
