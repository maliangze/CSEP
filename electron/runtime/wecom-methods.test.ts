import * as assert from 'node:assert/strict'
import { test } from 'node:test'
import { ConnectorInputError } from '../domain/connectors'
import { validateWecomArgs } from './wecom-command'
import { prepareWecomFiles, publishWecomFiles, validateWecomPayload, WECOM_METHODS, WECOM_SERVICES } from './wecom-methods'

test('each of the 172 pinned methods compiles and validates against its own request contract', () => {
  assert.equal(WECOM_METHODS.length, 172)
  assert.equal(WECOM_SERVICES.size, 15)
  for (const name of WECOM_METHODS) {
    try { validateWecomPayload(name, {}) }
    catch (error) { assert.ok(error instanceof ConnectorInputError, name) }
  }
})

test('message branches require their corresponding body and cannot be replayed by pagination', () => {
  const message = { chat_id: 'chat', msg_type: 'markdown', markdown: { content: 'hello' } }
  assert.doesNotThrow(() => validateWecomPayload('message.aibot.send', message))
  assert.throws(() => validateWecomPayload('message.aibot.send', { ...message, markdown: undefined }), ConnectorInputError)
  assert.throws(() => validateWecomPayload('message.aibot.send', { ...message, file: { media_id: 'file' } }), ConnectorInputError)
  assert.throws(() => validateWecomArgs(['message', 'aibot', 'send', '--json', JSON.stringify(message), '--page-count', '2']), ConnectorInputError)
})

test('an upload without a scoped file reader and a download outside the process directory cannot publish', async () => {
  const signal = new AbortController().signal
  await assert.rejects(prepareWecomFiles('media.upload', { file_path: 'private', type: 'file' }, '.', undefined, signal), ConnectorInputError)
  const result = await publishWecomFiles('disk.files.download', { text: JSON.stringify({ data: { file_path: '../private.txt' } }), isError: false }, '.', {
    publish: async () => assert.fail('out-of-workspace file was published'),
  }, signal)
  assert.equal(result.isError, true)
  assert.doesNotMatch(result.text, /private\.txt/u)
})
