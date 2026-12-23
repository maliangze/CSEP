export const HIDDEN_TOOL_ARGUMENT = '（已隐藏）'

/** Project only the fields supported by the tool timeline, before storing or displaying a preview. */
export function previewToolArguments(name: unknown, input: unknown): Record<string, unknown> | undefined {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return
  const args = input as Record<string, unknown>
  if (!Object.keys(args).length) return {}
  const hidden = HIDDEN_TOOL_ARGUMENT
  const url = (value: unknown): string => {
    if (typeof value !== 'string' || value.length > 2048) return hidden
    try {
      const parsed = new URL(value)
      if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password) return hidden
      // Paths can themselves embed customer IDs or signed links, even without a query.
      return parsed.origin
    } catch { return hidden }
  }
  const path = (value: unknown): string => typeof value === 'string' && /^[A-Za-z][A-Za-z0-9_-]{0,39}\.(?:md|txt|csv|json|html|pdf|xlsx|docx)$/.test(value) ? value : hidden
  switch (name) {
    case 'mcp__playwright__browser_navigate': return { url: url(args.url) }
    case 'mcp__playwright__browser_read_public_pages': return Array.isArray(args.urls) ? { urls: args.urls.slice(0, 8).map(url) } : undefined
    case 'get_current_time': return { timezone: args.timezone === 'Asia/Shanghai' || args.timezone === 'UTC' ? args.timezone : hidden }
    case 'mcp__playwright__browser_snapshot': return {
      ...(Object.hasOwn(args, 'depth') ? { depth: typeof args.depth === 'number' && Number.isInteger(args.depth) && args.depth >= 0 && args.depth <= 100 ? args.depth : hidden } : {}),
      ...(Object.hasOwn(args, 'boxes') ? { boxes: typeof args.boxes === 'boolean' ? args.boxes : hidden } : {}),
      ...(Object.keys(args).some(key => key !== 'depth' && key !== 'boxes') ? { other: hidden } : {}),
    }
    case 'read': return { path: path(args.path) }
    case 'write': return { path: path(args.path), ...(Object.hasOwn(args, 'content') ? { content: hidden } : {}) }
  }
}
