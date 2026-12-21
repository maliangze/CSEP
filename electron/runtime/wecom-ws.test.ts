import * as assert from 'node:assert/strict'
import { test } from 'node:test'
import { parseWecomMessage } from './wecom-ws'

const headers = { req_id: 'request' }
const body = { msgid: 'message', aibotid: 'bot', from: { userid: 'employee' } }

test('parses tagged text and image items without mixing in quoted or unknown payload fields', () => {
  const event = parseWecomMessage({ headers, body: { ...body, chattype: 'group', chatid: 'group', msgtype: 'mixed',
    mixed: { msg_item: [{ msgtype: 'text', text: { content: 'draft a report' } },
      { msgtype: 'image', image: { url: 'https://example.test/image', aeskey: 'fixture' } }] },
    quote: { text: { content: 'ignored' } },
  } }, 'bot')
  assert.equal(event?.text, 'draft a report')
  assert.equal(event?.chatId, 'group')
  assert.deepEqual(event?.media, [{ kind: 'image', url: 'https://example.test/image', key: 'fixture' }])
})

test('ignores wrong bots, malformed senders and groups without a destination', () => {
  const event = { headers, body: { ...body, chattype: 'single', msgtype: 'text', text: { content: 'test' } } }
  assert.equal(parseWecomMessage(event, 'other'), undefined)
  assert.equal(parseWecomMessage({ headers, body: { ...event.body, chattype: 'group' } }, 'bot'), undefined)
  assert.equal(parseWecomMessage({ headers, body: { ...event.body, from: { userid: 'bad\nuser' } } }, 'bot'), undefined)
  assert.equal(parseWecomMessage({ headers, body: { ...event.body, chatid: 'not-a-group' } }, 'bot')?.chatId, undefined)
})
