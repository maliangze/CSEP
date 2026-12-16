import { test } from 'node:test'
import * as assert from 'node:assert/strict'
import { missingScheduledConnectors } from './scheduled-connector-intent'
import type { ScheduledWorkPlan } from '../../src/shared/scheduled-tasks'

const plan = (goal: string, tool?: string): ScheduledWorkPlan => ({
  kind: 'employee', objective: goal, instruction: goal, expectedOutput: 'Report', deliverables: [],
  mediaRequirements: [], assessmentItems: tool ? [{ kind: 'external', title: 'Send report', source: 'Send report', tool } as never] : undefined,
} as unknown as ScheduledWorkPlan)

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
