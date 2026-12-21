import { test } from 'node:test'
import * as assert from 'node:assert/strict'
import { resolveSkillImportInstances, resolveVerifiedJsonObjectModels } from './runtime-config'

test('accepts exact JSON-mode pairs and disables the entire list on invalid configuration', () => {
  const pair = { gatewayUrl: 'https://gateway.example/v1', modelId: 'model-a' }
  assert.deepEqual(resolveVerifiedJsonObjectModels(JSON.stringify([pair])), [pair])
  for (const input of [undefined, 'broken', '{}', '[null]', JSON.stringify([pair, { ...pair, modelId: '*' }]),
    JSON.stringify([{ ...pair, gatewayUrl: 'https://secret@gateway.example/v1' }]),
    JSON.stringify([{ ...pair, gatewayUrl: 'http://example.test/v1' }])]) {
    assert.deepEqual(resolveVerifiedJsonObjectModels(input), [])
  }
})

test('trusted import instances require local HTTPS configuration and unique IDs', () => {
  assert.equal(resolveSkillImportInstances()[0]!.instanceId, 'sep-default')
  const site = { instanceId: 'private', label: 'Private SEP', apiBaseUrl: 'https://private.example/api' }
  assert.deepEqual(resolveSkillImportInstances(JSON.stringify([site])), [site])
  for (const entries of [[{ ...site, apiBaseUrl: 'http://private.example/api' }], [site, site], [{ ...site, callback: 'https://attacker.example' }]]) {
    assert.throws(() => resolveSkillImportInstances(JSON.stringify(entries)))
  }
})
