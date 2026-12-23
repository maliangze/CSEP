import * as assert from 'node:assert/strict'
import { test } from 'node:test'
import type { EmployeeWorkPlan, ScheduledDefinition, ScheduledOccurrence, ScheduledSnapshot } from '../../src/shared/scheduled-tasks'
import { previewScheduledWechatIntent, scheduledWechatDeliveryPreview } from '../../src/shared/scheduled-wechat-delivery'
import type { ScheduledRepository } from '../data/scheduled-task-store'
import { ScheduledOperations, scheduledOperationIssue } from '../service/scheduled-operations'
import { WechatOutboundUncertainError, WechatOutboundUnavailableError } from '../errors/wechat-outbound-error'
import { bindDesktopWechatTools, bindScheduledWechatFilePort, bindWechatSend, wechatSendInputSchema, type WechatOutboundPort } from './wechat-outbound'

const deliverables = ['report', 'appendix'].map(id => ({ id, path: `${id}.txt`, name: id, format: 'txt', contentOutline: [], acceptanceCriteria: [] }))
const plan: EmployeeWorkPlan = { status: 'ready', objective: 'Produce report', instruction: 'Write files', expectedOutput: 'Report and appendix', deliverables }

test('WeChat tool only accepts a message or a single file selector, never a recipient or credential', () => {
  for (const input of [{ text: 'hello' }, { path: 'report.pdf' }, { attachmentId: 'image' }, { scheduledResultId: 'a'.repeat(64) }]) {
    assert.equal(wechatSendInputSchema.safeParse(input).success, true)
    assert.equal(wechatSendInputSchema.safeParse({ ...input, recipient: 'someone-else' }).success, false)
    assert.equal(wechatSendInputSchema.safeParse({ ...input, context_token: 'fake' }).success, false)
  }
  for (const input of [{}, { text: 'hello', path: 'file.pdf' }, { text: '   ' }, { text: 'x'.repeat(4001) }]) {
    assert.equal(wechatSendInputSchema.safeParse(input).success, false)
  }
})

test('ordinary sends are serialized, not repeated in the same turn, and stop after an uncertain result', async () => {
  const sent: string[] = []
  const controller = new AbortController()
  const send = bindWechatSend({ port: {
    async sendText(body) {
      sent.push(body)
      if (body === 'uncertain') throw new WechatOutboundUncertainError()
      return true
    },
    async send() { return assert.fail('no media expected') },
  }, assertActive: () => controller.signal.throwIfAborted() })
  const [first, duplicate] = await Promise.allSettled([send({ text: 'hello' }), send({ text: 'hello' })])
  assert.deepEqual(first, { status: 'fulfilled', value: { sent: true } })
  assert.equal(duplicate.status, 'rejected')
  await assert.rejects(send({ text: 'uncertain' }), WechatOutboundUncertainError)
  await assert.rejects(send({ text: 'different' }), WechatOutboundUncertainError)
  controller.abort()
  await assert.rejects(send({ text: 'cancelled' }), { name: 'AbortError' })
  assert.deepEqual(sent, ['hello', 'uncertain'])
})

test('desktop turns share the same live-message requirement for bound WeChat sends', async () => {
  const sent: string[] = []
  const controller = new AbortController()
  const port: WechatOutboundPort = {
    async sendText(text) { sent.push(text); return true },
    async send() { return assert.fail('no media expected') },
  }
  const bind = (prompt: string) => bindDesktopWechatTools({ port, prompt, assertActive: () => controller.signal.throwIfAborted() })
  for (const prompt of ['刚才微信发送成功了吗？这个功能怎么发送？', '示例：“把日报发到我的微信”', '请修改定时任务，以后把日报发送到微信']) {
    const tool = bind(prompt)
    assert.equal(tool.maySend, false)
    await assert.rejects(tool.sendWechat({ text: 'report' }), { code: 'INVALID_STATE' })
  }
  const tool = bind('现在把日报正文发到我绑定的微信。')
  assert.equal(tool.maySend, true)
  assert.deepEqual(await tool.sendWechat({ text: 'report' }), { sent: true })
  controller.abort()
  await assert.rejects(tool.sendWechat({ text: 'another report' }), { name: 'AbortError' })
  assert.deepEqual(sent, ['report'])
})

test('scheduled WeChat delivery understands direct requests without treating quoted, negative or informational goals as permission', () => {
  for (const goal of [
    '每周五汇总工作，完成后把周报发到我绑定的微信。', '通过微信把日报发给我。', '给我的微信发送提醒。', '完成后微信发我一份。',
    '做完微信发我一份。', 'Send the report to my WeChat.',
    '生成一份文档，正文内容为“测试”，并将该文件发送到当前绑定微信。仅发送本次生成的文件，不发送其他内容。',
    '将该文件交付到当前绑定微信。', '请向当前绑定的微信发送通知。',
  ]) assert.ok(previewScheduledWechatIntent(goal).intent, goal)
  for (const goal of [
    '生成并保存日报。', '研究怎么把日报发到微信。', '生成日报，不要发到微信。', '生成日报，不自动发到微信。', '把日报发到微信群。',
    '把日报发给张三的微信。', '把微信聊天记录发给我。', '示例：“把日报发到微信”', '> 把日报发到微信\n只生成日报。',
    '将日报发到微信。不允许发送到微信。', '不要再自动发送到微信。', 'Do not send the report to my WeChat.',
    '不要将该文件发给其他人，不交付到当前绑定微信。', '将该文件发送到当前绑定微信群。',
    '不要把日报发到微信。', '通过微信把日报发给我的同事。', '用微信把日报发我老板。',
  ]) assert.deepEqual(previewScheduledWechatIntent(goal), {}, goal)
  assert.deepEqual(previewScheduledWechatIntent('发送到我的微信账号。'), { ambiguous: true })
  assert.deepEqual(previewScheduledWechatIntent('发送“今天值班”到微信。'), { intent: { text: { literal: '今天值班' } } })
  assert.deepEqual(previewScheduledWechatIntent('Generate a report. Send "Report ready" to my WeChat.'), { intent: { text: { literal: 'Report ready' } } })
  assert.deepEqual(previewScheduledWechatIntent('Send report.pdf to my WeChat.'), { intent: { file: { name: 'report.pdf', single: true } } })
  assert.deepEqual(previewScheduledWechatIntent('请把 xlsx 文件发到当前绑定微信。'), { intent: { file: { extensions: ['xlsx'] } } })
})

test('schedule review only shows a WeChat delivery preview for a direct request', () => {
  for (const goal of ['生成并保存日报。', '生成 Markdown 文件，并将该文件发送到邮箱 report@example.com。', '生成日报，不要发到微信。']) {
    assert.equal(scheduledWechatDeliveryPreview(goal), undefined, goal)
  }
  assert.equal(scheduledWechatDeliveryPreview('将该文件发送到绑定微信。'), '发送到绑定微信：一份成果文件')
  assert.equal(scheduledWechatDeliveryPreview('发送到我的微信账号。'), '微信投递待明确：请补充要发送的正文或文件。')
})

test('scheduled file delivery recognizes the bound recipient without sending the quoted file contents', () => {
  const goal = '在计划时间生成一份 Markdown 文档，正文仅为“测试”，保存为可发送的文件，然后将该文件发送到用户绑定的微信。仅在文件保存成功且发送工具返回 sent=true 后报告已发送。\n\nDeliverables:\n- 一份正文为“测试”的 Markdown 文档文件，并发送该文件到绑定微信'
  assert.deepEqual(previewScheduledWechatIntent(goal), { intent: { file: { single: true } } })
  assert.deepEqual(previewScheduledWechatIntent('在今天16:37生成一份文档，正文内容为“测试”，将文档保存为可发送的文件，并将该文件发送到微信。'), { intent: { file: { single: true } } })
  assert.deepEqual(previewScheduledWechatIntent('生成一份文件（正文为“测试”）并发送到用户绑定的微信。'), { intent: { file: { single: true } } })
  assert.deepEqual(previewScheduledWechatIntent('把“测试.md”文件发送到绑定微信。'), { intent: { file: { name: '测试.md', single: true } } })
  assert.deepEqual(previewScheduledWechatIntent('生成名为“测试.md”的文件（正文为“示例.txt”）并发到绑定微信。'), { intent: { file: { name: '测试.md', single: true } } })
  assert.deepEqual(previewScheduledWechatIntent('生成一份文件（正文为“测试”），将该文件发送到微信，同时发送“已生成”到绑定微信。'), { intent: { text: { literal: '已生成' }, file: { single: true } } })
  for (const goal of ['生成一份文件，发送该文件到张三绑定的微信。', '生成一份文件，发送该文件到用户绑定的微信群。',
    '生成一份文件，发送该文件到微信好友张三。', '生成一份文件，发送该文件到微信 好友张三。',
    '生成一份文件，不要发送该文件到用户绑定的微信。', '示例：“发送该文件到用户绑定的微信”']) {
    assert.deepEqual(previewScheduledWechatIntent(goal), {}, goal)
  }
})

test('scheduled sends require authorization from the saved goal, and do not replay unknown or in-flight delivery', async () => {
  const owner = { enterpriseId: 'enterprise', memberId: 'member' }
  const input = { goal: '每天生成日报并发摘要到绑定微信。', wechatDelivery: true } as ScheduledOccurrence['input']
  const origin = { definitionId: 'definition', occurrenceId: 'run' }
  const run = { id: 'run', definitionId: 'definition', taskId: 'task', revision: 1, input, status: 'running', stopReason: null } as ScheduledOccurrence
  const definition = { id: 'definition', revision: 1, pausedAt: null, input: { ...input } } as ScheduledDefinition
  const snapshot: ScheduledSnapshot = { definitions: [definition], occurrences: [run], schedulerState: 'running' }
  let stopBeforeSubmit = false
  let current: typeof owner | null = owner
  const repository: ScheduledRepository = {
    async read() { return structuredClone(snapshot) },
    async update(_scope, mutate) {
      const result = mutate(snapshot)
      if (stopBeforeSubmit && run.operations?.some(entry => entry.status === 'submitting')) run.stopReason = 'cancelled'
      return result
    },
  }
  const sent: string[] = []
  const operations = () => new ScheduledOperations(repository, () => current).bind(owner, origin, 'task', 'run:1')
  const restart = () => bindWechatSend({ port: {
    async sendText(body) { sent.push(body); if (body === 'uncertain') throw new WechatOutboundUncertainError(); return true },
    async send() { return assert.fail('no media expected') },
  }, assertActive() {}, scheduled: operations() })
  assert.equal(await operations().canSendWechat?.(), false)
  await assert.rejects(restart()({ text: 'legacy checkbox without a delivery goal' }))
  run.wechatIntent = { text: 'summary' }
  await assert.rejects(restart()({ text: 'intent does not match the definition' }))
  definition.wechatIntent = { text: 'summary' }
  assert.equal(await operations().canSendWechat?.(), true)
  current = { ...owner, memberId: 'someone-else' }
  await assert.rejects(restart()({ text: 'wrong scope' }))
  current = owner
  stopBeforeSubmit = true
  await assert.rejects(restart()({ text: 'stopped' }))
  assert.deepEqual(sent, [])
  stopBeforeSubmit = false
  run.stopReason = null
  await assert.rejects(restart()({ text: 'uncertain' }), WechatOutboundUncertainError)
  await assert.rejects(restart()({ text: 'uncertain' }), WechatOutboundUncertainError)
  await assert.rejects(restart()({ text: 'new payload' }), WechatOutboundUncertainError)
  assert.deepEqual(sent, ['uncertain'])
  const uncertain = run.operations?.find(entry => entry.status === 'unknown')
  assert.ok(uncertain)
  uncertain.status = 'submitting'
  await assert.rejects(restart()({ text: 'uncertain' }), WechatOutboundUncertainError)
  assert.deepEqual(sent, ['uncertain'])
})

test('later occurrences can send the same text and file independently of uncertain earlier deliveries', async () => {
  const owner = { enterpriseId: 'enterprise', memberId: 'member' }
  const input = { goal: '每天生成日报并发到绑定微信。' } as ScheduledOccurrence['input']
  const definition = { id: 'definition', revision: 1, pausedAt: null, input, wechatIntent: { text: 'summary', file: {} } } as ScheduledDefinition
  const snapshot: ScheduledSnapshot = { definitions: [definition], occurrences: [] }
  const repository: ScheduledRepository = {
    async read() { return structuredClone(snapshot) },
    async update(_scope, mutate) { return mutate(snapshot) },
  }
  const sent: string[] = []
  let hold: (() => void) | undefined
  let sending: (() => void) | undefined
  const firstSubmission = new Promise<void>(resolve => { sending = resolve })
  const cycle = (id: string, recipientKey: string, uncertain = false, manualRetry?: ScheduledOccurrence['manualRetry']) => {
    const run = { id, definitionId: definition.id, taskId: id, revision: 1, input, status: 'running', stopReason: null, manualRetry,
      plan, wechatIntent: definition.wechatIntent } as ScheduledOccurrence
    snapshot.occurrences.push(run)
    const execution = new ScheduledOperations(repository, () => owner).bind(owner, { definitionId: definition.id, occurrenceId: id }, id, `${id}:1`)
    const port: WechatOutboundPort = {
      recipientKey,
      async sendText(body) {
        sent.push(body)
        if (uncertain) throw new WechatOutboundUncertainError()
        return true
      },
      async send(load, signal) {
        const file = await load(signal ?? new AbortController().signal)
        sent.push(file.bytes.toString())
        if (uncertain) {
          await new Promise<void>(resolve => { hold = resolve; sending?.() })
          throw new WechatOutboundUncertainError()
        }
        return true
      },
    }
    const filePort = bindScheduledWechatFilePort(port, execution, () => {}, { kind: 'file', nodeId: 'employee-work', fileId: 'report' })
    return { run, send: bindWechatSend({ port, assertActive() {}, scheduled: execution }),
      file: (name: string, contents: string) => filePort.send(async () => ({ kind: 'file', name, mimeType: 'text/plain', bytes: Buffer.from(contents) })) }
  }

  const first = cycle('first', 'recipient-a', true)
  await assert.rejects(first.send({ text: '12 月 1 日日报' }), WechatOutboundUncertainError)
  const next = cycle('next', 'recipient-a')
  await next.send({ text: '12 月 1 日日报' })
  assert.equal(next.run.operations?.[0]?.status, 'succeeded')
  const third = cycle('third', 'recipient-a')
  await third.send({ text: '12 月 1 日日报' })

  const fileFirst = cycle('file-first', 'recipient-a', true)
  const original = assert.rejects(fileFirst.file('report.txt', 'original bytes'), WechatOutboundUncertainError)
  await firstSubmission
  try {
    const fileNext = cycle('file-next', 'recipient-a')
    await fileNext.file('renamed.txt', 'original bytes')
    await fileNext.file('report.txt', 'original bytes')
    const newFile = cycle('new-file', 'recipient-a')
    await newFile.file('report.txt', 'updated bytes')
    const rebound = cycle('rebound', 'recipient-b')
    await rebound.send({ text: '12 月 1 日日报' })
    await rebound.file('report.txt', 'original bytes')
    const known = cycle('known', 'recipient-a')
    await known.send({ text: '12 月 2 日日报' })
    assert.deepEqual(sent, ['12 月 1 日日报', '12 月 1 日日报', '12 月 1 日日报', 'original bytes', 'original bytes', 'updated bytes', '12 月 1 日日报', 'original bytes', '12 月 2 日日报'])
  } finally { hold?.(); await original }
  assert.equal(fileFirst.run.operations?.[0]?.status, 'unknown')
  const manual = cycle('manual-file', 'recipient-a', false, { sourceRunId: fileFirst.run.id, definitionRevision: 1 })
  await manual.file('report.txt', 'original bytes')
  const sentCount = sent.length
  await manual.file('renamed.txt', 'original bytes')
  assert.equal(sent.length, sentCount)
  assert.equal(sent.at(-1), 'original bytes')
  assert.deepEqual(manual.run.operations?.map(item => item.status), ['succeeded'])
  assert.equal(fileFirst.run.operations?.[0]?.status, 'unknown')
})

test('scheduled WeChat sends still require authorization and deduplicate independently of task completion', async () => {
  const owner = { enterpriseId: 'enterprise', memberId: 'member' }
  const input = { goal: '发送“日报已生成”和成果文件到绑定微信。' } as ScheduledOccurrence['input']
  const wechatIntent = { text: { literal: '日报已生成' }, file: {} }
  const run = { id: 'run', definitionId: 'definition', taskId: 'task', revision: 1, input, plan, status: 'running', stopReason: null, wechatIntent } as ScheduledOccurrence
  const definition = { id: 'definition', revision: 1, pausedAt: null, input, wechatIntent } as ScheduledDefinition
  const snapshot: ScheduledSnapshot = { definitions: [definition], occurrences: [run] }
  const execution = new ScheduledOperations({ async read() { return structuredClone(snapshot) }, async update(_scope, mutate) { return mutate(snapshot) } },
    () => owner).bind(owner, { definitionId: 'definition', occurrenceId: 'run' }, 'task', 'run:1')
  const sent: string[] = []
  let contextReady = false
  const port = { async sendText(body: string) { sent.push(body); return true }, async send(load: Parameters<WechatOutboundPort['send']>[0]) {
    if (!contextReady) throw new WechatOutboundUnavailableError('wechat-no-context')
    sent.push((await load(new AbortController().signal)).name); return true
  } }
  const text = bindWechatSend({ port, scheduled: execution, assertActive() {} })
  const file = (fileId: string, contents = fileId) => bindScheduledWechatFilePort(port, execution, () => {}, { kind: 'file', nodeId: 'employee-work', fileId })
    .send(async () => ({ kind: 'file', name: `${fileId}.txt`, mimeType: 'text/plain', bytes: Buffer.from(contents) }))
  await assert.rejects(text({ text: '替代文字' }), /没有匹配的微信投递授权/)
  await text({ text: '日报已生成' })
  await text({ text: '日报已生成' })
  assert.equal(scheduledOperationIssue(run, true), undefined)
  await assert.rejects(file('other'), /未获微信投递授权/)
  await assert.rejects(file('report'), /先在手机微信/)
  assert.equal(run.operations?.at(-1)?.reason, 'wechat-no-context')
  contextReady = true
  await file('report', 'new report bytes')
  assert.equal(scheduledOperationIssue(run, true), undefined)
  await file('appendix')
  assert.equal(scheduledOperationIssue(run, true), undefined)
  assert.deepEqual(sent, ['日报已生成', 'report.txt', 'appendix.txt'])
})
