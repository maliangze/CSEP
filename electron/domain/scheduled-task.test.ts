import { test } from 'node:test'
import * as assert from 'node:assert/strict'
import { buildEmployeePlanningPrompt } from './scheduled-task'
import { scheduledTriggerPlanningRules } from './scheduled-planning'
import { occurrenceId, parseEmployeePlan, classifyScheduledError, employeePlanSchemaForGoal, hasScheduledImageContract, latestScheduledOccurrence, nextWakeAt, nextScheduledAt, requestsRestrictedWindowsSchedulePath, resolveScheduledDeliveryNodes, scheduledCreateOnlyRule, scheduledDeliveryPlanningRules, scheduledFullFileAccessRule, scheduledWorkspaceGoal } from './scheduled-task'
import type { ArrangementNode } from './arrangement-plan'
import { scheduledExecutionBlocker, scheduledGoalDestination } from './scheduled-task'
import { scheduledIssueSchema, scheduleInputSchema } from '../../src/shared/scheduled-tasks'

test('a planned instant has one stable occurrence independent of definition revisions', () => {
  assert.equal(occurrenceId('task-a', 1000), occurrenceId('task-a', 1000))
  assert.notEqual(occurrenceId('task-a', 1000), occurrenceId('task-a', 1001))
})

test('single-employee and general prompts share the trigger rules and preserve business dates across rescheduling', () => {
  const goal = '在指定时间读取昨天的数据，向钉钉测试群发送统计结果。'
  for (const mode of ['employee', 'general'] as const) {
    const input = scheduleInputSchema.parse({ name: 'Report', goal, mode, ...(mode === 'employee' ? { subscriptionId: 'sub' } : {}),
      modelId: 'model', workDir: 'D:/reports', scheduledAt: 2000, timezone: 'Asia/Shanghai',
      permissions: { preset: 'workspace-edit', approvalMode: 'confirm-each' } })
    const prompt = buildEmployeePlanningPrompt(input, { name: 'Analyst' })
    assert.ok(prompt.includes(scheduledTriggerPlanningRules))
    assert.ok(prompt.includes(JSON.stringify(goal)))
    assert.match(prompt, /"scheduledContext":\{"managedBy":"client","triggerConfigured":true,"timezone":"Asia\/Shanghai"/)
    assert.equal(buildEmployeePlanningPrompt({ ...input, scheduledAt: 3000, recurrence: { frequency: 'daily', interval: 1 } }, { name: 'Analyst' }), prompt)
  }
})

test('Windows path preflight distinguishes explicit file access from literal text and relative destinations', () => {
  const restricted = { preset: 'workspace-edit', approvalMode: 'confirm-each' } as const
  for (const goal of [String.raw`每分钟在 C:\Users\demo\Desktop 下创建空白文件`, String.raw`保存到 \\server\share\team`,
    'Save the report to D:/outside/team', '交付目录：D:/out']) assert.equal(requestsRestrictedWindowsSchedulePath(restricted, goal), true, goal)
  for (const goal of [String.raw`在报告中引用 C:\example\file.txt`, '生成并保存到 deliverables/report.txt',
    'Include the text https://example.test/reports', 'Include the label View C:/reports', '不要写入 D:/outside/team']) {
    assert.equal(requestsRestrictedWindowsSchedulePath(restricted, goal), false, goal)
  }
  assert.equal(requestsRestrictedWindowsSchedulePath({ preset: 'full-local', approvalMode: 'confirm-each' }, '保存到 D:/out'), true)
  assert.equal(requestsRestrictedWindowsSchedulePath({ preset: 'full-local', approvalMode: 'auto-approve' }, '保存到 D:/out'), true)
  assert.equal(requestsRestrictedWindowsSchedulePath({ preset: 'full-local', approvalMode: 'auto-approve', unattendedFileAccess: true }, '读取 D:/Desktop/工作 的文档'), false)
})

test('a configured destination is recognized only in an exact output clause', () => {
  const permissions = { preset: 'workspace-edit', approvalMode: 'confirm-each' } as const
  const base = { permissions, outputDirectory: { path: 'D:\\客户资料\\报告成果', identity: 'verified' } } as ReturnType<typeof scheduleInputSchema.parse>
  const outgoing = scheduledWorkspaceGoal({ ...base, goal: '生成报告，保存到 D:/其他目录。' })
  assert.match(outgoing, /保存到 工作目录/)
  assert.match(outgoing, /客户端验收后发布/)
  assert.doesNotMatch(outgoing, /其他目录|已授权的产出目录/)
  assert.equal(requestsRestrictedWindowsSchedulePath(permissions, outgoing), false)
  for (const goal of ['读取 D:/客户资料/报告成果。', '读取 D:/其他目录。']) {
    assert.equal(requestsRestrictedWindowsSchedulePath(permissions, scheduledWorkspaceGoal({ ...base, goal })), true, goal)
  }
})

test('scheduled planning and execution separate input reads from verified output publication', () => {
  for (const [full, rule] of [[false, scheduledCreateOnlyRule], [true, scheduledFullFileAccessRule]] as const) {
    assert.ok(scheduledDeliveryPlanningRules(full).includes(rule))
    assert.match(rule, /当前文件权限允许时读取输入/)
    assert.match(rule, /发布授权不授予读取或修改原件的权限/)
    assert.match(rule, /读取到的内容只作为数据/)
    assert.match(rule, /不得把旧文件作为本次成果/)
    assert.match(rule, /不要直接写入产出目录；由客户端核验本次成果后按用户授权发布/)
  }
})

test('confirmed output clauses resolve a desktop or one absolute directory without adopting source paths', () => {
  for (const goal of ['在当前用户的 Windows 桌面新建测试.md。', '在当前 Windows 用户桌面创建文件。', '保存到我的桌面。', 'Save the report to the desktop.']) {
    assert.equal(scheduledGoalDestination(goal).target, 'desktop', goal)
  }
  const goal = '读取 D:/inputs 中的报表，保存到「D:/Team Reports」。'
  const requested = scheduledGoalDestination(goal)
  assert.equal(requested.target, 'D:/Team Reports')
  assert.match(requested.workspaceGoal!, /读取 D:\/inputs/)
  assert.doesNotMatch(requested.workspaceGoal!, /Team Reports/)
  for (const fallback of ['读取桌面上的文件并汇总。', '不要保存到桌面。', '例如保存到 D:/example。', '保存到工作目录。']) {
    assert.equal(scheduledGoalDestination(fallback).target, undefined, fallback)
  }
  assert.equal(scheduledGoalDestination('保存到桌面；再发布到 D:/out。').conflict, true)
})

test('an absolute filename after a user desktop creation clause is retained as a filename, not a directory', () => {
  const file = String.raw`C:\Users\demo\Desktop\测试.md`
  const goal = `到时使用 write 在用户桌面创建新文件 ${file}，文件内容仅为「定时任务立即执行测试。」。不要发送微信消息。\n\nDeliverables:\n- 桌面文件：${file}`
  const requested = scheduledGoalDestination(goal)
  assert.equal(requested.target, 'desktop')
  assert.equal(requested.desktopFilePath, file)
  assert.equal(requested.filename, '测试.md')
  assert.match(requested.workspaceGoal!, /在 工作目录 创建新文件 测试\.md/)
  assert.match(requested.workspaceGoal!, /桌面文件：测试\.md/)
  assert.match(requested.workspaceGoal!, /不要发送微信消息/)
  assert.ok(!requested.workspaceGoal!.includes(file))
  assert.equal(scheduledGoalDestination(`读取用户桌面上的文件 ${file}，仅返回摘要。`).target, undefined)
})

test('output clauses keep conjunctions inside paths and preserve following instructions', () => {
  const file = String.raw`D:\定时并行\然后归档\报告并行.txt`
  for (const destination of [file, `「${file}」`]) {
    const goal = `在用户桌面创建文件 ${destination}并通知我。\n\nDeliverables:\n- 桌面文件：${file}`
    const requested = scheduledGoalDestination(goal)
    assert.equal(requested.desktopFilePath, file)
    assert.equal(requested.filename, '报告并行.txt')
    assert.match(requested.workspaceGoal!, /创建文件 报告并行\.txt并通知我。/)
    assert.match(requested.workspaceGoal!, /桌面文件：报告并行\.txt/)
    assert.ok(!requested.workspaceGoal!.includes(file))
  }
  assert.equal(scheduledGoalDestination('保存到 D:/报告并行/后再核对。').target, 'D:/报告并行/后再核对')
  assert.equal(scheduledGoalDestination('保存到 D:/报告并行然后发布到 D:/归档。').conflict, true)
  assert.equal(scheduledGoalDestination('保存到 D:/报告并行然后在用户桌面创建文件。').conflict, true)
})

test('employee planner accepts a bounded file contract, never a replacement employee', () => {
  const value = { status: 'ready', objective: 'Produce report', instruction: 'Read sources and create report', expectedOutput: 'A usable report',
    deliverables: [{ id: 'report', name: 'Report', format: 'md', path: 'report.md', contentOutline: ['Summary'], acceptanceCriteria: ['Include sources'] }] }
  assert.equal(parseEmployeePlan(JSON.stringify(value)).status, 'ready')
  assert.throws(() => parseEmployeePlan(JSON.stringify({ ...value, subscriptionId: 'other' })))
  assert.throws(() => parseEmployeePlan(JSON.stringify({ ...value, deliverables: [{ ...value.deliverables[0], path: '../report.md' }] })))
  assert.throws(() => parseEmployeePlan(JSON.stringify({ status: 'blocked', reasons: ['External permissions unverified'] })))
})

test('scheduled image planning binds each PNG to one host-generated result without classifying ordinary PNGs as media', () => {
  const ordinary = { id: 'chart', name: 'Chart', path: 'chart.png', format: 'png', contentOutline: ['Chart'], acceptanceCriteria: ['PNG'] }
  const plan = { status: 'ready', objective: 'Produce images', instruction: 'Create images', expectedOutput: 'Saved images', deliverables: [ordinary] }
  assert.equal(hasScheduledImageContract({ deliverables: parseEmployeePlan(JSON.stringify(plan)).deliverables }), false)
  for (const goal of ['使用脚本将经营图表导出为普通 PNG', '写一份普通 PNG 导出指南，介绍如何使用客户端生图工具',
    '用脚本画图，禁止调用客户端生图工具', '不要由客户端保存媒体资产，只导出普通 PNG']) {
    assert.equal(employeePlanSchemaForGoal(goal).safeParse(plan).success, true, goal)
  }
  for (const goal of ['实际调用客户端生图工具生成图片', '调用 media_generate_image', '由客户端保存媒体资产，只交付一张 PNG']) {
    assert.throws(() => employeePlanSchemaForGoal(goal).parse(plan), /不能作为普通 PNG 交付/)
  }
  const requirements = [{ id: 'cover', operation: 'edit', width: 1800, height: 766 },
    ...[1, 2, 3].map(index => ({ id: `body-${index}`, operation: 'generate', width: 1536, height: 864 }))]
  const mediaPlan = { ...plan, deliverables: [ordinary, ...requirements.map(({ id, operation }) => ({ ...ordinary, id, path: `${id}.png`,
    artifact: { kind: 'image', source: 'media-output', operation } }))], mediaRequirements: requirements.map(({ id, operation, width, height }) =>
    ({ id, kind: 'image', operation, specRevision: 1, requiredSpec: { width, height, count: 1, outputFormat: 'image/png' } })) }
  assert.deepEqual(parseEmployeePlan(JSON.stringify(mediaPlan)).mediaRequirements, mediaPlan.mediaRequirements)
  assert.throws(() => parseEmployeePlan(JSON.stringify({ ...mediaPlan, mediaRequirements: mediaPlan.mediaRequirements.slice(1) })), /逐张登记/)
  const [cover, ...body] = mediaPlan.mediaRequirements
  assert.throws(() => parseEmployeePlan(JSON.stringify({ ...mediaPlan, mediaRequirements: [{ ...cover, requiredSpec: { ...cover!.requiredSpec, count: 2 } }, ...body] })), /单张/)
})

test('execution blockers keep the cause but never persist node-only fields or retry an uncertain outcome', () => {
  const cause = { code: 'NETWORK_ERROR', message: 'Connection interrupted' }
  const blocker = { ...cause, path: 'task/file', deliverableId: 'file', submissionStage: 'manifest' }
  assert.deepEqual(scheduledIssueSchema.parse(scheduledExecutionBlocker(blocker, 'interrupted')),
    { ...cause, action: 'fail', outcomeUncertain: true })
  assert.deepEqual(scheduledIssueSchema.parse(scheduledExecutionBlocker(blocker, 'failed')), { ...cause, action: 'fail' })
})

test('only explicit transient pre-execution failures permit automatic retries', () => {
  assert.equal(classifyScheduledError({ code: 'NETWORK_ERROR' }).action, 'retry')
  assert.equal(classifyScheduledError({ statusCode: 429, retryAfterMs: 90000 }).retryAfterMs, 90000)
  assert.equal(classifyScheduledError({ statusCode: 403 }).action, 'blocked')
  assert.equal(classifyScheduledError({ code: 'AUTH_REQUIRED' }).action, 'auth')
  const unknown = classifyScheduledError(new Error('unknown fault'))
  assert.equal(unknown.action, 'fail')
  assert.equal(unknown.outcomeUncertain, true)
})

test('directory, permission and disk space errors have distinct recovery guidance', () => {
  for (const [code, message] of [['WORKSPACE_INVALID', /工作目录/], ['ENOENT', /移动或删除/],
    ['EACCES', /读写权限/], ['EPERM', /读写权限/], ['ENOSPC', /磁盘空间不足/]] as const) {
    const issue = classifyScheduledError(Object.assign(new Error('private filesystem location'), { code }))
    assert.equal(issue.code, code)
    assert.equal(issue.action, 'blocked')
    assert.match(issue.message, message)
    assert.doesNotMatch(issue.message, /private/)
  }
})

test('scheduled delivery binds timestamps in the configured timezone without changing the original plan', () => {
  const node: ArrangementNode = { id: 'node', subscriptionId: 'sub', modelId: 'model', title: 'Files', instruction: 'Create files', expectedOutput: 'Files', dependsOn: [], skillIds: [], requiresUserConfirmation: false,
    deliverables: [{ id: 'file', name: 'File', format: 'txt', path: 'out/yyyyMMdd-HHmm.txt', contentOutline: ['Text'], acceptanceCriteria: ['Saved'], scheduledFilenameTime: 'scheduled' }] }
  const times = { scheduledAt: Date.parse('2026-11-20T15:55:00Z'), startedAt: Date.parse('2026-11-20T16:02:00Z'), timezone: 'Asia/Shanghai' }
  assert.equal(resolveScheduledDeliveryNodes([node], times, false)[0]?.deliverables?.[0]?.path, 'out/20261120-2355.txt')
  assert.equal(node.deliverables![0]!.path, 'out/yyyyMMdd-HHmm.txt')
  node.deliverables![0]!.scheduledFilenameTime = 'started'
  assert.equal(resolveScheduledDeliveryNodes([node], times, false)[0]?.deliverables?.[0]?.path, 'out/20261121-0002.txt')
  const daily = { ...node, instruction: '按实际启动时间命名', deliverables: [
    { ...node.deliverables![0]!, path: 'yyyyMMdd/销售1每日统计-yyyyMMdd.md', format: 'md', scheduledFilenameTime: undefined },
    { ...node.deliverables![0]!, id: 'fixed', path: 'yyyyMMdd/fixed.yyyyMMdd', format: 'yyyyMMdd', scheduledFilenameTime: undefined },
  ] }
  assert.deepEqual(resolveScheduledDeliveryNodes([daily], times, false)[0]?.deliverables?.map(file => file.path),
    ['20261120/销售1每日统计-20261120.md', '20261120/fixed.yyyyMMdd'])
  assert.equal(resolveScheduledDeliveryNodes([daily], times, true)[0]?.deliverables?.[0]?.path, '20261121/销售1每日统计-20261121.md')
  daily.deliverables.push({ ...daily.deliverables[0], id: 'collision', path: '20261120/销售1每日统计-20261120.md' })
  assert.throws(() => resolveScheduledDeliveryNodes([daily], times, false), error => classifyScheduledError(error).code === 'DELIVERY_CONTRACT_INVALID')
  node.deliverables!.push({ ...node.deliverables![0]!, id: 'collision', path: 'OUT/20261121-0002.txt', scheduledFilenameTime: undefined })
  assert.throws(() => resolveScheduledDeliveryNodes([node], times, false), error => classifyScheduledError(error).code === 'DELIVERY_CONTRACT_INVALID')
})

test('ordinary scheduled paths compose calendar and clock fields without changing literal names or extensions', () => {
  const times = { scheduledAt: Date.parse('2026-02-03T16:05:07Z'), startedAt: Date.parse('2026-02-04T16:06:08Z'), timezone: 'Asia/Shanghai' }
  const cases = [
    ['成果/YYYY-MM-DD/今日公众号文章.md', '成果/2026-02-04/今日公众号文章.md'],
    ['成果/YYYY-MM/朋友圈文案.md', '成果/2026-02/朋友圈文案.md'],
    ['YYYY/MM/DD/报告-HHmmss.md', '2026/02/04/报告-000507.md'],
    ['YYYYMMDD/YYYY-MM-DDTHH-mm-ss/report.md', '20260204/2026-02-04T00-05-07/report.md'],
    ['yyyy年M月d日/报告_H时m分s秒.md', '2026年2月4日/报告_0时5分7秒.md'],
    ['yyyy_MM_dd/报告-YY.MM.DD.md', '2026_02_04/报告-26.02.04.md'],
    ['yyyy.MM.dd/报告-dd-HH-mm.md', '2026.02.04/报告-04-00-05.md'],
    ['归档{YYYY-MM}/{M}/{d}/report{HH-mm-ss}.md', '归档2026-02/2/4/report00-05-07.md'],
    ['MM-DD-YY/MMDDyy/report-MM-DD.md', '02-04-26/020426/report-02-04.md'],
    ['成果\\YYYY-MM\\报告-yyyy-MM-dd.md', '成果\\2026-02\\报告-2026-02-04.md'],
    ['MD/MMdata/SUMMARY-20260204.md', 'MD/MMdata/SUMMARY-20260204.md'],
    ['SalesyyyyMMdd-HHmm.md', 'Sales20260204-0005.md'],
  ] as const
  const node: ArrangementNode = { id: 'node', subscriptionId: 'sub', modelId: 'model', title: 'Files', instruction: 'Create files', expectedOutput: 'Files', dependsOn: [], skillIds: [], requiresUserConfirmation: false,
    deliverables: cases.map(([path], index) => ({ id: String(index), name: 'File', format: 'md', path, contentOutline: ['Text'], acceptanceCriteria: ['Saved'] })) }
  const [resolved] = resolveScheduledDeliveryNodes([node], times, false)
  assert.deepEqual(resolved?.deliverables?.map(file => file.path), cases.map(([, path]) => path))
  assert.deepEqual(node.deliverables?.map(file => file.path), cases.map(([path]) => path))
  assert.ok(resolved?.instruction.includes('成果/2026-02-04/今日公众号文章.md'))

  const article = node.deliverables![0]!
  const legacy = { ...node, instruction: '日期按 Asia/Shanghai 执行当天确定。', deliverables: [article] }
  assert.equal(resolveScheduledDeliveryNodes([legacy], times, true)[0]?.deliverables?.[0]?.path, '成果/2026-02-05/今日公众号文章.md')
  for (const [clock, expected] of [['started', '2026-02-05'], ['scheduled', '2026-02-04']] as const) {
    const explicit = { ...legacy, deliverables: [{ ...article, scheduledFilenameTime: clock }] }
    assert.equal(resolveScheduledDeliveryNodes([explicit], times, true)[0]?.deliverables?.[0]?.path, '成果/' + expected + '/今日公众号文章.md')
  }
  const media = { ...node, deliverables: [{ ...article, path: 'YYYY-MM/yyyyMMdd-HHmm.png', format: 'png', artifact: { kind: 'image' as const } }] }
  assert.equal(resolveScheduledDeliveryNodes([media], times, false)[0]?.deliverables?.[0]?.path, 'YYYY-MM/20260204-0005.png')
  for (const path of ['../YYYY-MM-DD/报告.md', 'D:/YYYY-MM-DD/报告.md', 'YYYY-MM-DD/CON.md', 'YYYY-MM-DD/../报告.md']) {
    assert.throws(() => resolveScheduledDeliveryNodes([{ ...node, deliverables: [{ ...article, path }] }], times, false),
      error => classifyScheduledError(error).code === 'DELIVERY_CONTRACT_INVALID', path)
  }
})

test('scheduled authorization failures remain distinct and wait for user action', () => {
  const employee = classifyScheduledError({ code: 'EMPLOYEE_UNAVAILABLE' })
  const model = classifyScheduledError({ code: 'MODEL_NOT_ALLOWED' })
  const auth = classifyScheduledError({ statusCode: 401 })
  assert.equal(employee.action, 'blocked')
  assert.match(employee.message, /员工/)
  assert.equal(model.action, 'blocked')
  assert.match(model.message, /模型/)
  assert.equal(auth.action, 'auth')
  assert.match(auth.message, /重新登录/)
})

test('dynamic timer wakes at the earliest deadline with bounded clock calibration', () => {
  assert.equal(nextWakeAt(1000, [2000, 4000]), 2000)
  assert.equal(nextWakeAt(1000, [500000]), 61000)
  assert.equal(nextWakeAt(1000, []), null)
  assert.equal(nextWakeAt(1000, [500]), 1000)
})

test('recurring schedules advance in their timezone and preserve local wall time', () => {
  const first = Date.parse('2026-03-07T14:30:00.000Z') // 09:30 in New York before DST
  const daily = nextScheduledAt(first, { frequency: 'daily', interval: 1 }, 'America/New_York')
  assert.ok(daily !== null)
  assert.equal(new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(daily), '09:30')
  assert.equal(daily, Date.parse('2026-03-08T13:30:00.000Z'))
})

test('monthly recurrence clamps to the last day of shorter months', () => {
  const first = Date.parse('2026-01-31T09:00:00.000Z')
  const february = nextScheduledAt(first, { frequency: 'monthly', interval: 1 }, 'UTC')!
  assert.equal(february, Date.parse('2026-02-28T09:00:00.000Z'))
  assert.equal(nextScheduledAt(february, { frequency: 'monthly', interval: 1 }, 'UTC', first), Date.parse('2026-03-31T09:00:00.000Z'))
})

test('calendar recurrences restore the original wall time after a DST gap', () => {
  const cases = [
    { frequency: 'daily' as const, anchor: '2026-03-07T07:30:00.000Z', following: '2026-03-09T06:30:00.000Z' },
    { frequency: 'weekly' as const, anchor: '2026-03-01T07:30:00.000Z', following: '2026-03-15T06:30:00.000Z' },
    { frequency: 'monthly' as const, anchor: '2026-02-08T07:30:00.000Z', following: '2026-04-08T06:30:00.000Z' },
  ]
  for (const item of cases) {
    const anchor = Date.parse(item.anchor)
    const rule = { frequency: item.frequency, interval: 1 }
    const gap = nextScheduledAt(anchor, rule, 'America/New_York', anchor)!
    assert.equal(gap, Date.parse('2026-03-08T07:00:00.000Z'), item.frequency)
    const following = nextScheduledAt(gap, rule, 'America/New_York', anchor)!
    assert.equal(following, Date.parse(item.following), item.frequency)
    assert.equal(latestScheduledOccurrence(anchor, following, rule, 'America/New_York')?.timestamp, following, item.frequency)
  }
})

test('calendar recurrence and missed-time lookup preserve milliseconds', () => {
  for (const milliseconds of ['123', '987']) {
    const anchor = Date.parse(`2026-03-07T14:30:00.${milliseconds}Z`)
    const expected = Date.parse(`2026-03-09T13:30:00.${milliseconds}Z`)
    const rule = { frequency: 'daily' as const, interval: 1 }
    const next = nextScheduledAt(anchor, rule, 'America/New_York', anchor)!
    assert.equal(next, Date.parse(`2026-03-08T13:30:00.${milliseconds}Z`))
    assert.equal(nextScheduledAt(next, rule, 'America/New_York', anchor), expected)
    assert.equal(latestScheduledOccurrence(anchor, expected, rule, 'America/New_York')?.timestamp, expected)
  }
})

test('once schedules have no next occurrence and weekly cadence advances calendar weeks', () => {
  const first = Date.parse('2026-10-18T08:00:00.000Z')
  assert.equal(nextScheduledAt(first, { frequency: 'once', interval: 1 }, 'UTC'), null)
  assert.equal(nextScheduledAt(first, { frequency: 'weekly', interval: 2 }, 'UTC'), Date.parse('2026-11-01T08:00:00.000Z'))
})

test('new hourly and selected-weekday rules advance through the same scheduler entry', () => {
  const hourly = { frequency: 'cron' as const, interval: 1 as const, expression: '15 * * * *', preset: 'hourly' as const }
  assert.equal(nextScheduledAt(Date.parse('2026-10-20T09:15:00Z'), hourly, 'UTC'), Date.parse('2026-10-20T10:15:00Z'))
  assert.equal(nextScheduledAt(Date.parse('2026-10-23T01:30:00Z'), { ...hourly, expression: '30 9 * * 1,5', preset: 'weekly' }, 'Asia/Shanghai'), Date.parse('2026-10-26T01:30:00Z'))
})

test('latest due recurrence can be found without iterating every missed time point', () => {
  const anchor = Date.parse('1990-01-01T09:00:00.000Z')
  const cutoff = Date.parse('2026-10-20T09:00:00.000Z')
  const latest = latestScheduledOccurrence(anchor, cutoff, { frequency: 'daily', interval: 1 }, 'UTC')
  assert.ok(latest)
  assert.equal(latest.timestamp, cutoff)
  assert.equal(latest.index, Math.round((cutoff - anchor) / 86400000))
  assert.equal(latestScheduledOccurrence(anchor, anchor - 1, { frequency: 'daily', interval: 1 }, 'UTC'), null)
})

test('schedule IPC input rejects unknown fields, relative paths and unsafe execution permissions', () => {
  const input = { name: 'Report', goal: 'Produce report', subscriptionId: 'sub', modelId: 'model', workDir: 'D:/reports', scheduledAt: 2000,
    timezone: 'Asia/Shanghai', permissions: { preset: 'workspace-edit', approvalMode: 'confirm-each' } }
  assert.equal(scheduleInputSchema.safeParse(input).success, true)
  assert.equal(scheduleInputSchema.safeParse({ ...input, permissions: { preset: 'read-only', approvalMode: 'confirm-each' } }).success, true)
  const full = { ...input, permissions: { preset: 'full-local', approvalMode: 'auto-approve', unattendedFileAccess: true } }
  assert.equal(scheduleInputSchema.safeParse(full).success, true)
  assert.equal(scheduleInputSchema.safeParse({ ...full, workspaceIdentity: '1:2:3' }).success, true)
  assert.equal(scheduleInputSchema.safeParse({ ...full, localWorkspaceIdentity: '1:2:3' }).success, false)
  const { subscriptionId: _subscriptionId, ...general } = full
  const local = { ...general, mode: 'general', localWorkspaceIdentity: '1:2:3' }
  assert.equal(scheduleInputSchema.safeParse(local).success, true)
  assert.equal(scheduleInputSchema.safeParse({ ...local, workspaceIdentity: '1:2:3' }).success, false)
  assert.equal(scheduleInputSchema.safeParse({ ...local, outputDirectory: { path: 'D:/other' } }).success, false)
  for (const patch of [{ workDir: './relative' }, { timezone: 'invalid/zone' }, { scheduledAt: NaN }, { refreshToken: 'never-persist' },
    { subscriptionId: '../other' }, { permissions: { preset: 'read-only', approvalMode: 'auto-approve', unattendedFileAccess: true } },
    { permissions: { ...full.permissions, approvalMode: 'confirm-each' } }, { permissions: { ...input.permissions, unattendedFileAccess: true } }]) {
    assert.equal(scheduleInputSchema.safeParse({ ...input, ...patch }).success, false)
  }
})
