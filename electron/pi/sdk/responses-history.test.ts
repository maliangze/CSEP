import { it } from 'node:test'
import * as assert from 'node:assert/strict'
import { normalizeHistoryIds, rebuildHistory, rejectedHistory, withHistoryRecovery } from './responses-history'

it('keeps valid opaque IDs and never substitutes item IDs for call IDs', () => {
  const call = { type: 'function_call', call_id: 'call_1', id: 'fc_' }
  const valid = { type: 'message', id: 'opaque' }
  assert.deepEqual(normalizeHistoryIds([call, valid]), [{ type: 'function_call', call_id: 'call_1' }, valid])
  assert.equal(call.id, 'fc_')
})

it('rebuilds only the request copy and rejects incomplete history', () => {
  const input = [{ type: 'reasoning', encrypted_content: 'private' },
    { type: 'message', role: 'assistant', id: 'msg_1', content: 'answer' }]
  const original = structuredClone(input)
  const repaired = rebuildHistory({ input, store: false }, 'req')
  assert.deepEqual(repaired?.payload, { input: [{ type: 'message', role: 'assistant', content: 'answer' }], store: false })
  assert.deepEqual(input, original)
  assert.equal(rebuildHistory(repaired?.payload, 'req'), undefined)
  assert.equal(rebuildHistory({ input: [...input, { type: 'item_reference', id: 'rs_1' }] }, 'req'), undefined)
  assert.throws(() => rebuildHistory({ input: [...input, { type: 'function_call_output', call_id: 'unpaired' }] }, 'req'))
})

it('only permits explicit history errors without a retry veto', () => {
  const rejection = { httpStatus: 400, code: 'invalid_encrypted_content' }
  assert.ok(rejectedHistory(rejection))
  assert.ok(rejectedHistory({ httpStatus: 502, message: '会话上下文引用已失效' }))
  assert.ok(!rejectedHistory({ ...rejection, retryable: false }))
  assert.ok(!rejectedHistory({ ...rejection, computeStatus: 429 }))
  assert.ok(!rejectedHistory({ httpStatus: 400, code: 'invalid_request_error' }))
  assert.ok(!rejectedHistory({ httpStatus: 400, code: 'context_length_exceeded' }))
})

it('does not recover an aborted request or a stream with buffered events', async () => {
  for (const abort of [true, false]) {
    const controller = new AbortController()
    const stream = withHistoryRecovery(async attempt => {
      if (abort) controller.abort()
      else attempt.onResponseEvent()
      assert.equal(attempt.recover({ input: [{ type: 'message', id: 'msg_1', content: 'x' }] }, 'req'), false)
      return (async function* () { yield* [] })()
    }, controller.signal)
    assert.equal((await stream.next()).done, true)
  }
})
