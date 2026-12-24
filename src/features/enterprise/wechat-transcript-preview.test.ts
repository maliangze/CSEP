import { deepEqual, equal } from 'node:assert/strict'
import { test } from 'node:test'
import { readWechatTranscriptMessages } from './wechat-transcript-preview'

test('reads WeChat sender and timestamp lines while retaining multiline message content', () => {
  const text = '·顾宁\r\n2026年12月22日 14:19\r\n第一段\r\n\r\n  第二段\r\n\r\nAda Chen\r\n2026年1月2日 9:03:07\r\n收到 <原文> **不改写**'
  deepEqual(readWechatTranscriptMessages(text), [
    { sender: '·顾宁', timestamp: '2026年12月22日 14:19', dateTime: '2026-12-22T14:19', body: '第一段\n\n  第二段' },
    { sender: 'Ada Chen', timestamp: '2026年1月2日 9:03:07', dateTime: '2026-01-02T09:03:07', body: '收到 <原文> **不改写**' },
  ])
})

test('falls back for unknown formats, impossible dates and empty messages', () => {
  for (const text of [
    '原文\n\n顾宁\n2026年12月22日 14:19\n没有可信的首条头部',
    '顾宁\n2026年2月29日 14:19\n正文',
    '顾宁\n2026年12月22日 24:19\n正文',
    '顾宁\n2026年12月22日 14:19\n',
    '',
  ]) equal(readWechatTranscriptMessages(text), null)
})

test('a long WeChat name keeps its full text and does not absorb either neighboring message', () => {
  const first = '超长微信昵称😀'.repeat(20)
  const last = 'VeryLongWechatDisplayName'.repeat(10)
  const text = `${first}\n2026年12月22日 14:19\n第一条\n\n小周\n2026年12月22日 14:20\n第二条\n\n${last}\n2026年12月22日 14:21\n第三条`
  deepEqual(readWechatTranscriptMessages(text)?.map(message => [message.sender, message.body]), [
    [first, '第一条'], ['小周', '第二条'], [last, '第三条'],
  ])
})

test('keeps date-like body lines and an incomplete final header as text', () => {
  const body = '会议时间\n2026年12月23日 15:00\n会议室 A\n\n周悦\n2026年12月22日 14:23'
  const messages = readWechatTranscriptMessages(`顾宁\n2026年12月22日 14:19\n${body}`)
  equal(messages?.length, 1)
  equal(messages?.[0].body, body)
})
