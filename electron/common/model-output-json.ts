/** Native parse errors can echo input. Expose only controlled diagnostics. */
export class ModelOutputJsonError extends SyntaxError {
  readonly code: 'trailing-content' | 'unexpected-end' | 'invalid-syntax'
  readonly position?: number

  constructor(error: SyntaxError, inputLength: number) {
    super('Invalid model JSON output')
    this.code = /^Unexpected non-whitespace character after JSON|^Unexpected token .*after JSON/.test(error.message)
      ? 'trailing-content' : /^Unexpected end/.test(error.message) ? 'unexpected-end' : 'invalid-syntax'
    const position = /(?: at position |\(position )(\d+)(?=\s|\)|$)/.exec(error.message)
    if (this.code === 'unexpected-end') this.position = inputLength
    else if (position && Number(position[1]) <= inputLength) this.position = Number(position[1])
  }

  get hint(): string {
    const detail = this.code === 'trailing-content' ? '完整 JSON 值结束后还有多余字符；只返回该 JSON 值。'
      : this.code === 'unexpected-end' ? 'JSON 提前结束；检查字符串、数组和对象是否完整闭合。'
        : 'JSON 语法错误；检查引号、逗号和括号。'
    return this.position === undefined ? detail : `第 ${this.position + 1} 个字符附近：${detail}`
  }
}

// A comma may be removed only after a value, never inside text or in an empty container.
function withoutTrailingCommas(text: string): string {
  let quoted = false
  let previous = ''
  let start = 0
  const parts: string[] = []
  for (let i = 0; i < text.length; i++) {
    const char = text[i]!
    if (quoted) {
      if (char === '\\') i++
      else if (char === '"') quoted = false
      continue
    }
    if (/[ \t\r\n]/.test(char)) continue
    if (char === '"') quoted = true
    if (char === ',' && previous && !'{[,:'.includes(previous)) {
      let next = i + 1
      while (next < text.length && /[ \t\r\n]/.test(text[next]!)) next++
      if (text[next] === '}' || text[next] === ']') {
        parts.push(text.slice(start, i))
        start = i + 1
      }
    }
    previous = char
  }
  return parts.length ? parts.join('') + text.slice(start) : text
}

export function parseModelOutputJson(text: string, options?: { allowTrailingCommas: boolean }): unknown {
  try { return JSON.parse(text) as unknown }
  catch (error) {
    if (!(error instanceof SyntaxError)) throw error
    if (options?.allowTrailingCommas) {
      const repaired = withoutTrailingCommas(text)
      if (repaired !== text) {
        try { return JSON.parse(repaired) as unknown }
        catch (retryError) {
          if (!(retryError instanceof SyntaxError)) throw retryError
          // Keep the offset relative to the original candidate, not the shorter retry.
        }
      }
    }
    throw new ModelOutputJsonError(error, text.length)
  }
}
