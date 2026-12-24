interface WechatTranscriptMessage {
  sender: string
  timestamp: string
  dateTime: string
  body: string
}

function readDateTime(line: string): string | undefined {
  const match = /^(\d{4})年(\d{1,2})月(\d{1,2})日[ \t\u00a0\u3000]+(\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(line)
  if (!match) return
  const [, year, month, day, hour, minute, second] = match
  const date = new Date(Date.UTC(Number(year), Number(month) - 1, Number(day)))
  if (date.getUTCFullYear() !== Number(year) || date.getUTCMonth() + 1 !== Number(month) || date.getUTCDate() !== Number(day) ||
      Number(hour) > 23 || Number(minute) > 59 || (second && Number(second) > 59)) return
  const pad = (part: string) => part.padStart(2, '0')
  return `${year}-${pad(month)}-${pad(day)}T${pad(hour)}:${minute}${second ? `:${second}` : ''}`
}

/** Present the observed "sender, timestamp, body" text format without changing the saved attachment. */
export function readWechatTranscriptMessages(text: string): WechatTranscriptMessage[] | null {
  const lines = text.split(/\r\n?|\n/)
  const first = lines.findIndex(line => line.trim() !== '')
  if (first < 0) return null

  const headers: Array<Omit<WechatTranscriptMessage, 'body'> & { start: number }> = []
  for (let i = first; i + 2 < lines.length; i++) {
    if (i !== first && lines[i - 1].trim()) continue
    const sender = lines[i].trim()
    const timestamp = lines[i + 1].trim()
    if (!sender || sender.length > 64 || /[\p{Cc}\p{Bidi_Control}]/u.test(sender) || readDateTime(sender)) continue
    const dateTime = readDateTime(timestamp)
    if (dateTime) headers.push({ sender, timestamp, dateTime, start: i })
  }
  // An arbitrary date inside an unrecognized document is not a message header.
  if (headers[0]?.start !== first) return null

  const messages: WechatTranscriptMessage[] = []
  for (const [index, { start, ...header }] of headers.entries()) {
    const bodyStart = start + 2
    let end = headers[index + 1]?.start ?? lines.length
    while (end > bodyStart && !lines[end - 1].trim()) end--
    if (end <= bodyStart) return null
    messages.push({ ...header, body: lines.slice(bodyStart, end).join('\n') })
  }
  return messages
}
