import * as assert from 'node:assert/strict'
import { test } from 'node:test'
import { createRendererDocument } from './renderer-document'

const bundledEntry = 'file:///C:/Yuanji%20AI/renderer/index.html'

test('authorizes exactly the bundled renderer document and its hash navigation', () => {
  const renderer = createRendererDocument(bundledEntry)
  assert.equal(renderer.allows(bundledEntry), true)
  assert.equal(renderer.allows(`${bundledEntry}#work`), true)
  assert.equal(renderer.allows(`${bundledEntry}?mode=test`), false)
  assert.equal(renderer.allows('file:///C:/Yuanji%20AI/renderer/help.html'), false)
  assert.equal(renderer.allows('about:blank'), false)
})

test('accepts loopback development entries and keeps their port and path bound', () => {
  const renderer = createRendererDocument(bundledEntry, 'http://localhost:5173/')
  assert.equal(renderer.allows('http://localhost:5173/'), true)
  assert.equal(renderer.allows('http://localhost:5173/example'), false)
  assert.equal(renderer.allows('http://localhost:5174/'), false)
  assert.equal(renderer.allows('http://127.0.0.1:5173/'), false)
  assert.throws(() => createRendererDocument(bundledEntry, 'https://example.invalid/'))
  assert.throws(() => createRendererDocument(bundledEntry, 'file:///C:/sample/index.html'))
})
