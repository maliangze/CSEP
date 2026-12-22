import { test } from 'node:test'
import * as assert from 'node:assert/strict'
import { missingScheduledConnectors } from './scheduled-connector-intent'
import type { ScheduledWorkPlan } from '../../src/shared/scheduled-tasks'

const plan = (goal: string, tool?: string): ScheduledWorkPlan => ({
  kind: 'employee', objective: goal, instruction: goal, expectedOutput: 'Report', deliverables: [],
  mediaRequirements: [], assessmentItems: tool ? [{ kind: 'external', title: 'Send report', source: 'Send report', tool } as never] : undefined,
} as unknown as ScheduledWorkPlan)

test('detects connector actions after time and verification clauses, including node-only instructions', () => {
  for (const text of ['在指定时间通过钉钉向测试收件人发送消息。', '先核对收件人唯一性，再通过钉钉发送。',
    '确认后使用已授权的钉钉发送通知。', 'At the scheduled time, send via DingTalk.']) {
    assert.deepEqual(missingScheduledConnectors(text, plan('发送并核验。')), ['dingtalk'], text)
    assert.deepEqual(missingScheduledConnectors('发送并核验。', plan(text)), ['dingtalk'], text)
  }
  assert.deepEqual(missingScheduledConnectors('核验后调用飞书工具，再通过企业微信通知。', plan('通知')), ['feishu', 'wecom'])
  assert.deepEqual(missingScheduledConnectors('不要通过钉钉发送，改为通过飞书发送。', plan('通知')), ['feishu'])
  for (const text of ['用钉钉给测试收件人发一条消息。', '给测试收件人发送钉钉私聊消息。',
    '在钉钉上向测试收件人发送消息。', '请在钉钉中通知测试收件人。']) {
    assert.deepEqual(missingScheduledConnectors(text, plan('发送并核验。')), ['dingtalk'], text)
    assert.deepEqual(missingScheduledConnectors('发送并核验。', plan(text)), ['dingtalk'], text)
  }
  for (const text of ['到点后请勿使用钉钉。', '不要再通过钉钉发送。', '请说明如何使用飞书。', '正文为“请通过钉钉发送”。',
    '不要用钉钉发送。', '不要在钉钉上发送。',
    'Do not use GitHub.', 'Never send via DingTalk.', 'Discuss the use of GitHub.', '不要调用飞书工具。']) {
    assert.deepEqual(missingScheduledConnectors(text, plan('仅整理文本。')), [], text)
  }
})

test('binds the action to its own channel, not unrelated mentions or local summaries', () => {
  for (const text of ['整理钉钉消息记录。', '本地撰写钉钉私聊消息模板。', '分析钉钉的发展历程。',
    '请说明如何在钉钉上发送消息。', '无需给测试收件人发送钉钉私聊消息。', '在钉钉上不要发送消息。',
    '正文为“在钉钉上发送通知”。', '给同事发送钉钉使用教程。', '总结在钉钉上收到的消息。', '整理在钉钉上发送过的消息。']) {
    assert.deepEqual(missingScheduledConnectors(text, plan('仅整理文本。')), [], text)
  }
  assert.deepEqual(missingScheduledConnectors('若库存不足就用飞书发送通知。', plan('核验。')), ['feishu'])
  assert.deepEqual(missingScheduledConnectors('通过飞书发送钉钉的产品介绍。', plan('核验。')), ['feishu'])
  assert.deepEqual(missingScheduledConnectors('用钉钉消息记录生成报告并通过飞书发送。', plan('核验。')), ['feishu'])
  assert.deepEqual(missingScheduledConnectors('不要用钉钉而改在企业微信上发送通知。', plan('核验。')), ['wecom'])
  assert.deepEqual(missingScheduledConnectors('给同事发一条飞书私信。', plan('核验。')), ['feishu'])
  assert.deepEqual(missingScheduledConnectors('不要用钉钉发消息。', plan('核验。', 'dingtalk_execute')), ['dingtalk'])
})

test('keeps a channel across a pause and distinguishes instructions from tutorial topics', () => {
  for (const text of ['在钉钉上，向测试收件人发送消息。', '用钉钉给测试收件人发个消息。', '钉钉私聊测试收件人，发送“测试”。',
    '请在钉钉中, 给同事发一条消息。', '核对后用钉钉发个通知。']) {
    assert.deepEqual(missingScheduledConnectors(text, plan('核验。')), ['dingtalk'], text)
    assert.deepEqual(missingScheduledConnectors('核验。', plan(text)), ['dingtalk'], text)
  }
  for (const text of ['请在本地写一篇关于在钉钉上发送消息的教程，不实际操作。', '撰写通过钉钉发送通知的操作指南。',
    '不要钉钉私聊测试收件人。', '整理钉钉私聊记录。', '不要在钉钉上，向同事发消息。']) {
    assert.deepEqual(missingScheduledConnectors(text, plan(text)), [], text)
  }
  assert.deepEqual(missingScheduledConnectors('在钉钉上，改用飞书发个消息。', plan('核验。')), ['feishu'])
  assert.deepEqual(missingScheduledConnectors('写一篇关于在钉钉上发送消息的教程，再通过飞书发给同事。', plan('核验。')), ['feishu'])
  assert.deepEqual(missingScheduledConnectors('写好教程后在钉钉上发送给同事。', plan('核验。')), ['dingtalk'])
})

test('declared connectors are additive to tool and instruction dependencies', () => {
  const declared = { ...plan('发给同事。', 'feishu_execute'), requiredConnectors: ['dingtalk' as const] }
  assert.deepEqual(missingScheduledConnectors('用企业微信发个通知。', declared), ['dingtalk', 'feishu', 'wecom'])
})

test('scheduled connector dependencies are explicit and authorization-bound across all connector types', () => {
  const connectors = [
    ['dingtalk', '请使用钉钉连接器发送通知。'], ['feishu', '通过飞书发送通知。'], ['wecom', 'use WeCom to send the update.'],
    ['douyin', '调用抖音连接器发布视频。'], ['tmeet', '使用腾讯会议连接器查询会议。'], ['qqmail', '通过QQ邮箱发送附件。'],
    ['mail-assistant', '使用邮件助手发送邮件。'], ['kdocs', '调用金山文档连接器创建文件。'], ['github', 'Use GitHub to open an issue.'],
    ['database', '请使用数据库连接器查询库存。'], ['database', '使用 PostgreSQL 查询库存。'], ['database', '通过 MySQL 查询库存。'],
  ] as const
  for (const [id, goal] of connectors) assert.deepEqual(missingScheduledConnectors(goal, plan(goal)), [id])
  assert.deepEqual(missingScheduledConnectors('这份报告提到钉钉和飞书产品。', plan('只生成本地摘要。')), [])
  assert.deepEqual(missingScheduledConnectors('不要调用钉钉连接器。', plan('只生成本地摘要。')), [])
  assert.deepEqual(missingScheduledConnectors('完成外部操作。', plan('执行工作。', 'feishu_execute')), ['feishu'])
  assert.deepEqual(missingScheduledConnectors('使用数据库索引的基础知识编写教程。', plan('生成本地文档。')), [])
  assert.deepEqual(missingScheduledConnectors('生成库存报告。', plan('查询库存。', 'database_execute')), ['database'])
  const saved = { version: 1 as const, connectors: [{ id: 'feishu' as const, revision: 'v1',
    authorization: { account: 'a'.repeat(64), remote: false }, tools: [] }] }
  assert.deepEqual(missingScheduledConnectors('通过飞书发送通知。', plan('通过飞书发送通知。'), saved), [])
})
