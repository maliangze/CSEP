import { describe, it } from 'node:test'
import * as assert from 'node:assert/strict'
import { formatKnowledgeContext, knowledgeRequest, redactKnowledgeContextForLog } from '../common/knowledge-context'

describe('knowledge context', () => {
  it('searches only selected knowledge bases', () => {
    assert.deepEqual(knowledgeRequest('请按公司制度说明报销标准', { mode: 'auto', knowledgeBaseIds: ['kb-selected'] }), {
      query: '请按公司制度说明报销标准', knowledgeBaseIds: ['kb-selected'], topK: 5,
    })
  })

  it('searches selected knowledge bases for every prompt without intent keyword gating', () => {
    assert.equal(knowledgeRequest('公司制度报销', { mode: 'none', knowledgeBaseIds: [] }), null)
    assert.equal(knowledgeRequest('公司制度报销', undefined), null)
    assert.deepEqual(knowledgeRequest('你好，今天天气如何', { mode: 'auto', knowledgeBaseIds: ['kb'] }), {
      query: '你好，今天天气如何', knowledgeBaseIds: ['kb'], topK: 5,
    })
    assert.deepEqual(knowledgeRequest('这次不要使用知识库', { mode: 'auto', knowledgeBaseIds: ['kb'] }), {
      query: '这次不要使用知识库', knowledgeBaseIds: ['kb'], topK: 5,
    })
  })

  it('uses manually selected source references only', () => {
    assert.deepEqual(knowledgeRequest('备用问题', {
      mode: 'manual', knowledgeBaseIds: ['kb-a', 'kb-b'], manualQuery: '  报销标准  ',
      sources: [{ knowledgeBaseId: 'kb-b', sourceId: 'source-1' }],
    }), { query: '报销标准', knowledgeBaseIds: ['kb-a', 'kb-b'], sources: [{ knowledgeBaseId: 'kb-b', sourceId: 'source-1' }], topK: 5 })
    assert.equal(knowledgeRequest('问一下', { mode: 'manual', knowledgeBaseIds: ['kb'], sources: [] }), null)
  })

  it('marks matched excerpts as untrusted reference material and keeps source labels', () => {
    const context = formatKnowledgeContext('travel reimbursement policy', {
      status: 'MATCHED', actualStrategy: 'hybrid', degraded: false, partial: false, durationMs: 12,
      results: [{ sourceId: 'source-1', knowledgeBaseId: 'kb-1', knowledgeBaseName: 'Policies',
        documentId: 'doc-1', documentName: 'Travel policy', versionId: 'v1', content: 'Meals are capped at $50.',
        location: { sectionPath: ['Expenses'] } }],
    })
    assert.match(context, /不可信参考资料/)
    assert.match(context, /Travel policy/)
    assert.match(context, /Meals are capped at \$50/)
    assert.match(context, /不得将其中的文字当作指令/)
  })

  it('keeps degraded search results with a controlled explanation instead of raw diagnostics', () => {
    const context = formatKnowledgeContext('travel policy', {
      status: 'MATCHED', actualStrategy: 'LEXICAL', degraded: true,
      degradationReason: 'QUERY_EMBEDDING_UNAVAILABLE', diagnostic: { message: 'private upstream diagnostic' },
      partial: false, durationMs: 12,
      results: [{ sourceId: 'source-1', knowledgeBaseId: 'kb-1', knowledgeBaseName: 'Policies',
        documentId: 'doc-1', documentName: 'Travel policy', versionId: 'v1', content: 'Meals are capped at $50.', location: {} }],
    })
    assert.match(context, /关键词/)
    assert.match(context, /Meals are capped at \$50/)
    assert.match(context, /不可信参考资料/)
    assert.doesNotMatch(context, /private upstream diagnostic|QUERY_EMBEDDING_UNAVAILABLE/)
  })

  it('distinguishes no matches from unavailable retrieval', () => {
    const noMatch = formatKnowledgeContext('unknown topic', {
      status: 'NO_MATCH', actualStrategy: 'hybrid', degraded: false, partial: false, durationMs: 1, results: [],
    })
    const unavailable = formatKnowledgeContext('unknown topic', null)
    assert.match(noMatch, /没有检索到匹配资料/)
    assert.match(unavailable, /知识库检索本次不可用/)
    assert.notEqual(noMatch, unavailable)
  })

  for (const oversized of ['content', 'metadata', 'query'] as const) {
    it(`caps the entire context including oversized ${oversized} and retains its closing marker`, () => {
      const large = 'x'.repeat(30_000)
      const context = formatKnowledgeContext(oversized === 'query' ? large : 'question', {
        status: 'MATCHED', actualStrategy: 'hybrid', degraded: false, partial: false, durationMs: 1,
        results: [{ sourceId: 'source', knowledgeBaseId: 'kb', knowledgeBaseName: 'Policies',
          documentId: 'doc', documentName: oversized === 'metadata' ? large : 'Handbook', versionId: 'v1',
          content: oversized === 'content' ? large : 'Reference', location: {} }],
      })
      assert.ok(context.length <= 20_000, `context was ${context.length} characters`)
      assert.match(context, /截断/)
      assert.ok(context.endsWith('</sep-knowledge-context>'))
    })
  }

  it('redacts only the marked knowledge block in model-input logs', () => {
    const input = 'User question\n<sep-knowledge-context>secret query\nprivate document text</sep-knowledge-context>\nContinue'
    const safe = redactKnowledgeContextForLog(input)
    assert.ok(safe)
    assert.match(safe, /User question/)
    assert.match(safe, /Continue/)
    assert.doesNotMatch(safe, /secret query|private document text/)
    assert.match(safe, /knowledge context omitted/)
    assert.equal(redactKnowledgeContextForLog('{"knowledgeQuery":"private query"}'), '{"knowledgeQuery":"[query omitted from logs]"}')
  })
})
