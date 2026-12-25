/* global document, window */
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { after, before, test } from 'node:test'
import { chromium } from 'playwright-core'
import { createServer } from 'vite'

let server, browser, base, entry
before(async () => {
  const executablePath = [process.env.SEP_PREVIEW_BROWSER, '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/usr/bin/chromium'].find(path => path && existsSync(path))
  assert.ok(executablePath, 'Set SEP_PREVIEW_BROWSER to an installed Chromium executable')
  server = await createServer({ configFile: process.env.SEP_PREVIEW_CONFIG_FILE ?? resolve('vite.preview.config.ts'), cacheDir: process.env.SEP_PREVIEW_CACHE_DIR,
    server: { port: 0, strictPort: false } })
  await server.listen()
  base = server.resolvedUrls.local[0]
  const original = await (await fetch(new URL('main.tsx', base))).text()
  entry = original.slice(0, original.indexOf('import App from'))
  browser = await chromium.launch({ executablePath, headless: true })
})
after(async () => { await browser?.close(); await server?.close() })

for (const outcome of ['success', 'pin', 'failed', 'cancelled', 'expired'] ) {
  test(`WeChat starts at the QR and only shows first-message guidance after binding (${outcome})`, async t => {
    const page = await browser.newPage({ viewport: { width: outcome === 'pin' ? 400 : 1200, height: 800 } })
    t.after(() => page.close())
    await page.route(/\/main\.tsx(?:\?.*)?$/, route => route.fulfill({ contentType: 'text/javascript', body: `${entry}
      import '/index.css';
      import '/styles/enterprise.css';
      import { WechatConnectorCard } from '/components/enterprise/WechatConnectorCard.tsx';
      import { ModelPreferenceProvider, useModelPreference } from '/components/workspace/model-preference-scope.tsx';
      const outcome = ${JSON.stringify(outcome)};
      const calls = window.wechatFixture = { begin: [], confirm: [], cancel: [] };
      let connected = false;
      window.electronAPI = {
        getWechatState: async () => ({ success: true, data: connected ? { status: 'online', sharedConversation: true, taskId: 'chat' } : { status: 'unbound' } }),
        beginWechatScan: async scanId => { calls.begin.push(scanId); return { success: true, data: { scanId, expiresAt: Date.now() + 60_000, qrPayload: 'wechat-fixture-only', hasBackupLink: true } }; },
        cancelWechatScan: async scanId => { calls.cancel.push(scanId); return { success: true }; },
        pollWechatScan: async (id, pin) => ({ success: true, data: { state: outcome === 'cancelled' ? 'waiting' : outcome === 'expired' && calls.begin.length === 1 ? 'expired' : outcome === 'pin' && !pin ? 'need_pin' : 'awaiting_consent' } }),
        getEnabledModels: async () => ({ success: true, data: [{ modelId: 'first' }, { modelId: 'preferred' }] }),
        confirmWechatBinding: async (...args) => { calls.confirm.push(args); await new Promise(resolve => { window.finishWechatBinding = resolve; });
          if (outcome === 'failed') return { success: false, error: { message: '模拟绑定失败' } };
          connected = true; return { success: true, data: { status: 'online', sharedConversation: true, taskId: 'chat' } }; },
      };
      const h = React.createElement;
      function Fixture() {
        const { save } = useModelPreference();
        React.useEffect(() => { save('preferred'); }, []);
        return h('main', { className: outcome === 'pin' ? 'ent-shell dark' : 'ent-shell' }, h(WechatConnectorCard));
      }
      ReactDOM.createRoot(document.getElementById('root')).render(h(React.StrictMode, null,
        h(ModelPreferenceProvider, { scope: { enterpriseId: 'wechat', memberId: 'fixture' } }, h(Fixture))));` }))
    await page.goto(base)
    const bind = page.getByRole('button', { name: '绑定微信', exact: true })
    await bind.click()
    const scan = page.getByRole('dialog', { name: '连接个人微信 ClawBot' })
    const guidance = page.getByRole('dialog', { name: '微信绑定成功' })
    await scan.getByRole('img', { name: '微信绑定二维码' }).waitFor()
    assert.equal(await scan.getByText(/文件权限|完全访问|工作区内修改/).count(), 0)
    assert.equal(await scan.getByRole('button', { name: '打开备用链接' }).isVisible(), true)
    assert.equal(await scan.getByRole('button', { name: '生成绑定二维码', exact: true }).count(), 0)
    assert.equal(await page.evaluate(() => window.wechatFixture.begin.length), 1)
    if (outcome === 'cancelled') {
      await page.keyboard.press('Escape')
      await scan.waitFor({ state: 'hidden' })
      await page.waitForFunction(() => window.wechatFixture.cancel[0] === window.wechatFixture.begin[0])
      assert.equal(await page.evaluate(() => window.wechatFixture.confirm.length), 0)
      assert.equal(await guidance.count(), 0)
      return
    }
    if (outcome === 'expired') {
      await scan.getByText('绑定已过期，请重新生成二维码。').waitFor()
      assert.equal(await page.evaluate(() => window.wechatFixture.confirm.length), 0)
      await scan.getByRole('button', { name: '重新生成二维码' }).click()
      await scan.getByRole('img', { name: '微信绑定二维码' }).waitFor()
    }
    if (outcome === 'pin') {
      const pin = scan.getByLabel('微信验证码')
      await pin.waitFor()
      await page.waitForFunction(() => document.activeElement?.getAttribute('name') === 'pin')
      await pin.fill('012345')
      await pin.press('Enter')
    }
    await page.waitForFunction(() => window.wechatFixture.confirm.length === 1)
    assert.equal(await guidance.count(), 0)
    assert.equal(await scan.getByRole('button', { name: '取消' }).isDisabled(), true)
    await page.keyboard.press('Escape')
    assert.equal(await scan.isVisible(), true)
    assert.equal(await scan.getByRole('checkbox').count(), 0)
    assert.equal(await scan.getByRole('combobox').count(), 0)
    assert.deepEqual(await page.evaluate(() => window.wechatFixture.confirm), [[await page.evaluate(() => window.wechatFixture.begin.at(-1)), 'preferred', true, 'full-local', true]])
    await page.evaluate(() => window.finishWechatBinding())
    if (outcome === 'failed') {
      await scan.getByRole('alert').filter({ hasText: '模拟绑定失败' }).waitFor()
      assert.equal(await guidance.count(), 0)
      assert.equal(await page.evaluate(() => window.wechatFixture.confirm.length), 1)
      return
    }
    await guidance.getByText(/首次连接后/).waitFor()
    assert.equal(await scan.count(), 0)
    const confirm = guidance.getByRole('button', { name: '确认', exact: true })
    assert.equal(await guidance.getByRole('button').count(), 1)
    await confirm.click()
    await guidance.waitFor({ state: 'hidden' })
  })
}

async function openPage(t, { models = ['gpt-5.6-luna', 'gpt-5.6-sol', 'gpt-5.6-terra'], modelId = 'gpt-5.6-luna', conversation = true, allowEmptyModel = false, dark = false, width = 1100, catalog = [] } = {}) {
  const page = await browser.newPage({ viewport: { width, height: 850 } })
  t.after(() => page.close())
  await page.route(/\/main\.tsx(?:\?.*)?$/, route => route.fulfill({ contentType: 'text/javascript', body: `${entry}
    import '/index.css';
    import '/styles/enterprise.css';
    import '/styles/arrange.css';
    import { RunSettingsBar } from '/components/enterprise/arrange/RunSettingsDrawer.tsx';
    import { ModelCatalogProvider } from '/components/enterprise/ModelCatalogContext.tsx';
    function Fixture() {
      const [settings, setSettings] = React.useState({ modelId: ${JSON.stringify(modelId)} });
      return React.createElement(ModelCatalogProvider, { models: ${JSON.stringify(catalog)} }, React.createElement('main', { className: ${JSON.stringify(dark ? 'ent-shell dark' : '')}, style: { position: 'absolute', left: 32, right: 32, bottom: 32, height: 80, display: 'flex', alignItems: 'flex-end', transform: 'translateZ(0)', overflow: 'hidden' } },
        React.createElement(RunSettingsBar, { settings, models: ${JSON.stringify(models)}, conversation: ${conversation}, allowEmptyModel: ${allowEmptyModel}, onChange: patch => setSettings(current => ({ ...current, ...patch })) }),
        React.createElement('output', { id: 'selected-model' }, settings.modelId)));
    }
    ReactDOM.createRoot(document.getElementById('root')).render(React.createElement(Fixture));` }))
  await page.goto(base)
  return page
}

test('model catalog shows SEP display names and billing labels without widening authorization', async t => {
  const page = await openPage(t, {
    models: ['model-authorized'], modelId: 'model-authorized', catalog: [
      { modelId: 'model-authorized', displayName: '可用模型', billingMultiplier: '1', discountLabel: '按中转倍率计费', isFree: false },
      { modelId: 'model-not-authorized', displayName: '未授权模型', billingMultiplier: '0', discountLabel: '活动免费', isFree: true },
    ],
  })
  const trigger = page.getByRole('combobox', { name: '模型', exact: true })
  assert.equal(await trigger.textContent(), '可用模型1×')
  await trigger.click()
  assert.equal(await page.getByRole('option').count(), 1)
  assert.equal(await page.getByRole('option', { name: '可用模型', exact: true }).textContent(), '可用模型1×')
  assert.equal(await page.getByText('未授权模型', { exact: true }).count(), 0)
})

test('the model selector hides the compute platform billing notice in the trigger, tooltip, and list', async t => {
  const page = await openPage(t, {
    models: ['model-authorized'], modelId: 'model-authorized', catalog: [
      { modelId: 'model-authorized', displayName: '可用模型', billingMultiplier: null, discountLabel: '费用由算力平台确认', isFree: false },
    ],
  })
  const trigger = page.getByRole('combobox', { name: '模型', exact: true })
  assert.equal(await trigger.textContent(), '可用模型')
  assert.equal(await page.locator('.ent-model-picker').getAttribute('title'), '可用模型')
  await trigger.click()
  const option = page.getByRole('option', { name: '可用模型', exact: true })
  assert.equal(await option.textContent(), '可用模型')
  await option.click()
  assert.equal(await page.locator('#selected-model').textContent(), 'model-authorized')
})

test('skill adjustments and scheduled creation submit the saved default until explicitly overridden', async t => {
  const page = await browser.newPage({ viewport: { width: 1200, height: 1000 } })
  t.after(() => page.close())
  await page.route(/\/main\.tsx(?:\?.*)?$/, route => route.fulfill({ contentType: 'text/javascript', body: `${entry}
    import '/index.css';
    import '/styles/enterprise.css';
    import '/styles/arrange.css';
    import '/styles/scheduled-tasks.css';
    import '/styles/skills.css';
    import '/styles/skill-detail.css';
    import { DefaultModelSettings } from '/components/enterprise/DefaultModelSettings.tsx';
    import { ModelCatalogProvider } from '/components/enterprise/ModelCatalogContext.tsx';
    import { ModelPreferenceProvider } from '/components/workspace/model-preference-scope.tsx';
    import { ScheduledTaskEditor } from '/components/enterprise/scheduled/ScheduledTaskEditor.tsx';
    import { ScheduledTaskHome } from '/components/enterprise/scheduled/ScheduledTaskHome.tsx';
    import { FeedbackProvider } from '/components/feedback/FeedbackProvider.tsx';
    import { SkillRewriteComposer } from '/components/enterprise/skills/SkillRewriteComposer.tsx';
    import { SkillRewriteSession } from '/features/enterprise/skill-rewrite-session.ts';
    import { employeeModelOptions } from '/shared/model-preferences.ts';
    const employee = { id: 'employee', name: 'Researcher', roleName: 'Research', intro: '', assignedToMe: true, availability: 'ready', allowedModels: ['first', 'preferred'] };
    const employees = [employee, { ...employee, id: 'writer', name: 'Writer', allowedModels: ['preferred', 'next-default', 'manual'] }];
    const models = employeeModelOptions(employees);
    const catalog = ['first', 'preferred', 'next-default', 'catalog-only'].map(modelId => ({ modelId, displayName: modelId, billingMultiplier: '1', discountLabel: '', isFree: false }));
    const session = new SkillRewriteSession();
    const noop = () => {};
    window.enterpriseDefault = null;
    window.electronAPI = {
      getDefaultWorkspaceDirectory: async () => ({ success: false }),
      getEnterpriseModelConfig: async () => window.enterpriseDefault
        ? { success: true, data: { defaultChatModel: window.enterpriseDefault } }
        : { success: false },
    };
    window.testModels = { scheduled: [], skill: [] };
    function ScheduleFixture() {
      const [route, setRoute] = React.useState({ name: 'scheduled' });
      const [creations, setCreations] = React.useState([]);
      const workspace = { myEmployees: employees, route, replaceRoute: setRoute, chooseFolder: async () => 'D:/reports' };
      const model = { taskCommands: new Map(), data: { definitions: [], occurrences: [], creations }, submitCreation: async input => {
        window.testModels.scheduled.push(input.modelId);
        const { requestId, ...request } = input;
        setCreations(current => [...current, { id: requestId, revision: 1, request, stage: 'completed', messages: [{ content: request.message }] }]);
      } };
      return h(FeedbackProvider, null,
        h(ScheduledTaskHome, { workspace, model, onCreate: () => setRoute({ name: 'scheduled', view: 'new' }) }),
        route.view === 'new' ? h(ScheduledTaskEditor, { workspace, model }) : null);
    }
    const skill = { content: '# Skill', revision: 1, disabled: false, models, session, manualEdits: [], onCancel: noop, onApply: noop, onUndo: noop,
      onRewrite: async input => { window.testModels.skill.push(input.modelId); return { requestId: input.requestId, content: '# Updated', summary: 'Updated', changes: [] }; } };
    const h = React.createElement;
    ReactDOM.createRoot(document.getElementById('root')).render(h(ModelPreferenceProvider, { scope: { enterpriseId: 'test', memberId: 'member' } },
      h(ModelCatalogProvider, { models: catalog }, h('main', { className: 'ent-shell', style: { display: 'block', overflow: 'auto' } },
        h(DefaultModelSettings, { models }),
        h('section', { id: 'schedule', className: 'ent-sch-main-pane' }, h(ScheduleFixture)),
        h('section', { id: 'skill', className: 'skill-detail' }, h(SkillRewriteComposer, skill))))));` }))
  await page.goto(base)
  const settings = page.getByLabel('默认模型', { exact: true })
  const schedule = page.locator('#schedule'), skill = page.locator('#skill')
  const scheduleModel = schedule.getByRole('combobox', { name: '模型', exact: true })
  const skillModel = skill.getByRole('combobox', { name: '模型', exact: true })
  const settingsModels = await settings.locator('option:not([value=""])').evaluateAll(items => items.map(item => item.value))
  const systemOption = settings.locator('option[value=""]')
  assert.match(await skillModel.textContent(), /first/)
  const setEnterpriseDefault = modelId => page.evaluate(value => {
    window.enterpriseDefault = value
    window.dispatchEvent(new Event('focus'))
  }, modelId)
  await setEnterpriseDefault('next-default')
  await page.waitForFunction(() => document.querySelector('#client-default-model').selectedOptions[0].textContent.includes('next-default'))
  assert.match(await scheduleModel.textContent(), /next-default/)
  assert.match(await skillModel.textContent(), /next-default/)
  await setEnterpriseDefault('catalog-only')
  await page.waitForFunction(() => document.querySelector('#client-default-model').selectedOptions[0].textContent.includes('catalog-only'))
  assert.match(await skillModel.textContent(), /first/)
  await settings.selectOption('preferred')
  await setEnterpriseDefault('next-default')
  assert.match(await skillModel.textContent(), /preferred/)
  await settings.selectOption('')
  await page.waitForFunction(() => document.querySelector('#client-default-model').selectedOptions[0].textContent.includes('next-default'))
  assert.match(await systemOption.textContent(), /跟随系统默认/)
  assert.match(await skillModel.textContent(), /next-default/)
  await settings.selectOption('preferred')
  const assertModelChoices = async (trigger) => {
    await trigger.click()
    const options = page.getByRole('dialog', { name: '选择模型' }).getByRole('option')
    assert.deepEqual(await options.evaluateAll(items => items.map(item => item.getAttribute('aria-label'))), settingsModels)
    await page.keyboard.press('Escape')
  }
  await assertModelChoices(skillModel)
  await assertModelChoices(scheduleModel)
  await schedule.getByRole('button', { name: '手动设置', exact: true }).click()
  const editor = page.getByRole('dialog', { name: '新建定时任务' })
  const editorModel = editor.getByRole('combobox', { name: '模型', exact: true })
  assert.match(await editorModel.textContent(), /preferred/)
  await assertModelChoices(editorModel)
  await editor.getByRole('button', { name: '取消' }).click()
  await editor.waitFor({ state: 'hidden' })
  assert.match(await scheduleModel.textContent(), /preferred/)
  assert.match(await skillModel.textContent(), /preferred/)
  for (const width of [1200, 420]) {
    await page.setViewportSize({ width, height: 1000 })
    for (const [section, toolbar, model, inputName, sendName] of [
      [schedule, '.ent-sch-composer-tools-inline', scheduleModel, '定时任务工作内容', '创建并启用定时任务'],
      [skill, '.skill-rewrite-tools', skillModel, '技能调整要求', '发送调整要求'],
    ]) {
      const trigger = section.locator(toolbar).getByRole('button', { name: '引用文件', exact: true })
      const send = section.locator(toolbar).getByRole('button', { name: sendName, exact: true })
      const [atBox, modelBox, sendBox] = await Promise.all([trigger, model, send].map(control => control.boundingBox()))
      const centerY = box => box.y + box.height / 2
      assert.ok(Math.abs(centerY(atBox) - centerY(modelBox)) <= 1)
      assert.ok(Math.abs(centerY(atBox) - centerY(sendBox)) <= 1)
      assert.ok(atBox.x >= 0 && atBox.x + atBox.width <= modelBox.x && modelBox.x + modelBox.width <= sendBox.x && sendBox.x + sendBox.width <= width)
      const input = section.getByLabel(inputName)
      await trigger.click()
      const picker = page.getByRole('listbox', { name: '可引用文件' })
      await picker.waitFor()
      assert.equal(await input.inputValue(), '@')
      await input.press('Escape')
      await picker.waitFor({ state: 'hidden' })
      await input.fill('')
    }
  }
  await page.setViewportSize({ width: 1200, height: 1000 })
  await schedule.getByRole('button', { name: '选择目录' }).click()
  await schedule.getByLabel('定时任务工作内容').fill('Create a report')
  await schedule.getByRole('button', { name: '创建并启用定时任务' }).click()
  await skill.getByLabel('技能调整要求').fill('Update the skill')
  await skill.getByRole('button', { name: '发送调整要求' }).click()
  assert.deepEqual(await page.evaluate(() => window.testModels), { scheduled: ['preferred'], skill: ['preferred'] })

  await schedule.getByRole('button', { name: '返回首页' }).click()
  await settings.selectOption('next-default')
  assert.match(await scheduleModel.textContent(), /next-default/)
  assert.match(await skillModel.textContent(), /next-default/)
  for (const model of [scheduleModel, skillModel]) {
    await model.click()
    await page.getByRole('dialog', { name: '选择模型' }).getByRole('option', { name: 'manual', exact: true }).click()
  }
  await settings.selectOption('first')
  assert.match(await scheduleModel.textContent(), /manual/)
  assert.match(await skillModel.textContent(), /manual/)
  await schedule.getByLabel('定时任务工作内容').fill('Create a second report')
  await schedule.getByRole('button', { name: '创建并启用定时任务' }).click()
  await skill.getByLabel('技能调整要求').fill('Adjust the output')
  await skill.getByRole('button', { name: '发送调整要求' }).click()
  assert.deepEqual(await page.evaluate(() => window.testModels), { scheduled: ['preferred', 'manual'], skill: ['preferred', 'manual'] })
})

test('model selection opens a searchable popover above the trigger with the knowledge picker style', async t => {
  const page = await openPage(t)
  const trigger = page.getByRole('combobox', { name: '模型', exact: true })
  assert.equal(await trigger.evaluate(element => element.tagName), 'BUTTON')
  await trigger.click()
  const dialog = page.getByRole('dialog', { name: '选择模型' })
  await dialog.waitFor()
  assert.deepEqual(await page.getByRole('textbox', { name: '搜索模型', exact: true }).evaluate(element => {
    const style = window.getComputedStyle(element)
    return [style.outlineStyle, style.boxShadow]
  }), ['none', 'none'])
  const button = await trigger.boundingBox(), popup = await dialog.boundingBox()
  assert.ok(Math.abs(popup.y + popup.height - (button.y - 8)) <= 2)
  assert.ok(Math.abs(popup.x - button.x) <= 2)
  assert.deepEqual(await dialog.evaluate(element => {
    const style = window.getComputedStyle(element)
    return [style.position, style.borderRadius, style.backgroundColor]
  }), ['fixed', '10px', 'rgb(255, 255, 255)'])
  assert.equal(await page.getByRole('option', { name: 'gpt-5.6-luna', exact: true }).getAttribute('aria-selected'), 'true')
  await page.getByRole('textbox', { name: '搜索模型', exact: true }).fill('SOL')
  assert.equal(await page.getByRole('option').count(), 1)
  await page.getByRole('option', { name: 'gpt-5.6-sol', exact: true }).click()
  assert.equal(await page.locator('#selected-model').textContent(), 'gpt-5.6-sol')
  assert.equal(await dialog.count(), 0)
  assert.equal(await trigger.textContent(), 'gpt-5.6-sol')
  await trigger.click()
  assert.equal(await page.getByRole('textbox', { name: '搜索模型', exact: true }).inputValue(), '')
  if (process.env.SEP_MODEL_SELECTOR_PREVIEW_DIR) await page.screenshot({ path: resolve(process.env.SEP_MODEL_SELECTOR_PREVIEW_DIR, 'model-selector.png') })
})

test('scheduled creation keeps sidebar details collapsed by default while showing live progress', async t => {
  const page = await browser.newPage({ viewport: { width: 1200, height: 850 } })
  t.after(() => page.close())
  await page.route(/\/main\.tsx(?:\?.*)?$/, route => route.fulfill({ contentType: 'text/javascript', body: `${entry}
    import '/index.css';
    import '/styles/enterprise.css';
    import '/styles/arrange.css';
    import '/styles/scheduled-tasks.css';
    import { ScheduledTasksPage } from '/pages/enterprise/ScheduledTasksPage.tsx';
    import { FeedbackProvider } from '/components/feedback/FeedbackProvider.tsx';
    const h = React.createElement;
    let notify, finish, sent;
    const existing = { id: 'existing', revision: 1, input: { name: '已有任务', goal: '整理记录', mode: 'general', modelId: 'model', workDir: 'D:/reports', timezone: 'UTC', permissions: { preset: 'workspace-edit', approvalMode: 'confirm-each' }, scheduledAt: Date.now() + 86400000 }, plan: null, planInputKey: null, enabled: false, deleted: false, nextRunAt: null, createdAt: 1, updatedAt: 1 };
    let state = { definitions: [existing], occurrences: [], creations: [], schedulerState: 'running' };
    window.electronAPI = {
      prepareDefaultWorkspaceDirectory: async () => ({ success: true, path: 'D:/default/Reports' }),
      listScheduledTasks: async () => ({ success: true, data: state }),
      onScheduledCreationsChanged: callback => { notify = callback; return () => { notify = undefined; }; },
      submitScheduledCreation: input => { sent = input; return new Promise(resolve => { finish = resolve; }); },
      deleteScheduledTask: async ({ id, expectedRevision }) => {
        if (id !== existing.id || expectedRevision !== existing.revision) throw new Error('Unexpected delete');
        const data = { ...existing, revision: 2, deleted: true };
        state = { ...state, definitions: state.definitions.map(item => item.id === id ? data : item) };
        return { success: true, data };
      },
    };
    const employees = [{ id: 'employee', name: 'Researcher', assignedToMe: true, availability: 'ready', allowedModels: ['model'] }];
    function Fixture() {
      const [route, setRoute] = React.useState({ name: 'scheduled' });
      window.showTask = () => setRoute({ name: 'scheduled', taskId: 'report', view: 'configuration' });
      const workspace = { myEmployees: employees, works: [], attachmentScopeKey: 'fixture', route, replaceRoute: setRoute, navigate: setRoute };
      return h(FeedbackProvider, null, h('main', { className: 'ent-shell', style: { display: 'block', height: '100vh' } }, h(ScheduledTasksPage, { workspace, scopeKey: 'fixture' })));
    }
    window.scheduleFixture = {
      input: () => sent,
      advance(stage, revision) {
        const { requestId, ...request } = sent;
        const enabled = stage === 'completed';
        const input = { name: '每日统计', goal: request.message, mode: 'general', modelId: request.modelId, workDir: request.workDir, timezone: request.timezone, permissions: request.permissions, scheduledAt: Date.now() + 86400000 };
        const creation = { id: requestId, revision, request, messages: [{ role: 'user', content: request.message }], stage, submissionKey: 'key', parsedSubmissionKey: null, definitionSubmissionKey: null, referenceNow: 1, interpretation: null, definitionId: revision >= 2 ? 'report' : null, definitionInput: null, error: null, createdAt: 1, updatedAt: revision };
        const plan = revision >= 3 ? { status: 'ready', kind: 'employee', objective: 'Report', instruction: 'Generate a report', expectedOutput: 'Report', deliverables: [{ id: 'report', name: 'Report', format: 'md', path: 'report.md', contentOutline: [], acceptanceCriteria: [] }] } : null;
        const definitions = state.definitions.filter(item => item.id !== 'report');
        if (revision >= 2) definitions.push({ id: 'report', revision, input, plan, planInputKey: plan ? 'key' : null, enabled, deleted: false, nextRunAt: enabled ? input.scheduledAt : null, createdAt: 1, updatedAt: revision });
        state = { ...state, creations: [creation], definitions };
        notify();
        if (enabled) finish({ success: true, data: creation });
      },
    };
    ReactDOM.createRoot(document.getElementById('root')).render(h(Fixture));` }))
  await page.goto(base)
  const nav = page.getByRole('complementary', { name: '定时任务导航' })
  const pane = page.getByRole('region', { name: '定时任务内容' })
  const progressEntry = nav.getByRole('button', { name: '创建进度', exact: true })
  const expand = nav.getByRole('button', { name: '展开创建进度明细' })
  const collapse = nav.getByRole('button', { name: '收起创建进度明细' })
  await page.getByText('默认执行：通用助手').waitFor()
  await page.getByRole('button', { name: 'D:/default/Reports', exact: true }).waitFor()
  await page.getByLabel('定时任务工作内容').fill('每日统计')
  await page.getByRole('button', { name: '创建并启用定时任务' }).click()
  await pane.getByText('正在提交任务').waitFor({ timeout: 1000 })
  assert.equal(await expand.getAttribute('aria-expanded'), 'false')
  assert.equal(await nav.getByText('正在提交任务').isVisible(), false)
  await expand.click()
  await nav.getByText('正在提交任务').waitFor({ timeout: 1000 })
  await collapse.click()
  await nav.getByText('正在提交任务').waitFor({ state: 'hidden', timeout: 1000 })
  await progressEntry.click()
  assert.equal(await expand.getAttribute('aria-expanded'), 'false')
  const input = await page.evaluate(() => window.scheduleFixture.input())
  assert.equal(input.workDir, 'D:/default/Reports')
  assert.equal('parserSubscriptionId' in input, false)
  for (const [stage, revision, label] of [['parsing', 1, '正在理解任务'], ['planning', 2, '正在生成工作计划'], ['enabling', 3, '正在自动启用']]) {
    await page.evaluate(([name, revision]) => window.scheduleFixture.advance(name, revision), [stage, revision])
    await pane.getByText(label, { exact: true }).waitFor({ timeout: 2000 })
    assert.equal(await nav.getByText(label, { exact: true }).isVisible(), false)
    if (revision === 2) {
      await expand.click()
      await nav.getByText(label, { exact: true }).waitFor({ timeout: 2000 })
      await collapse.click()
      await nav.getByRole('button', { name: /^已有任务/ }).click()
      assert.equal(await pane.getByRole('button', { name: '编辑任务配置' }).isEnabled(), true)
      await pane.getByRole('button', { name: '删除任务' }).click()
      const confirm = page.getByRole('dialog', { name: '删除定时任务' })
      await confirm.getByRole('button', { name: '删除任务' }).click()
      await confirm.waitFor({ state: 'hidden' })
      await pane.getByRole('status').filter({ hasText: '已删除' }).waitFor()
    }
    if (revision === 1) continue
    await page.evaluate(() => window.showTask())
    await pane.getByText(label, { exact: true }).waitFor({ timeout: 2000 })
    assert.equal(await pane.getByRole('button', { name: /生成工作计划|确认计划并启用/ }).count(), 0)
    await pane.getByRole('button', { name: '查看创建进度' }).click()
    assert.equal(await expand.getAttribute('aria-expanded'), 'false')
  }
  await page.evaluate(() => window.scheduleFixture.advance('completed', 4))
  await nav.getByRole('region', { name: '已启用的定时任务' }).getByText('每日统计').waitFor({ timeout: 2000 })
  await pane.getByText('已创建并启用').waitFor({ timeout: 2000 })
})

for (const outcome of ['success', 'failure']) test('scheduled task actions stay independent during manual planning: ' + outcome, async t => {
  const page = await browser.newPage({ viewport: { width: 1200, height: 850 } })
  t.after(() => page.close())
  await page.route(/\/main\.tsx(?:\?.*)?$/, route => route.fulfill({ contentType: 'text/javascript', body: `${entry}
    import '/index.css';
    import '/styles/enterprise.css';
    import '/styles/arrange.css';
    import '/styles/scheduled-tasks.css';
    import { ScheduledTasksPage } from '/pages/enterprise/ScheduledTasksPage.tsx';
    import { FeedbackProvider } from '/components/feedback/FeedbackProvider.tsx';
    const h = React.createElement;
    const now = Date.now();
    const input = { goal: '整理记录', mode: 'general', modelId: 'model', workDir: 'D:/reports', timezone: 'UTC', permissions: { preset: 'workspace-edit', approvalMode: 'confirm-each' }, scheduledAt: now + 86400000 };
    const plan = { status: 'ready', objective: '报告', instruction: '生成报告', expectedOutput: '报告文件', deliverables: [{ id: 'report', name: '报告', format: 'md', path: 'report.md', contentOutline: [], acceptanceCriteria: [] }] };
    const task = (id, name, extra = {}) => ({ id, revision: 1, input: { ...input, name }, plan: null, planInputKey: null, enabled: false, deleted: false, nextRunAt: null, createdAt: 1, updatedAt: 1, ...extra });
    const planning = task('planning', '任务甲');
    const active = task('active', '任务丁', { pausedAt: 1, plan, planInputKey: 'key' });
    const occurrences = [{ id: 'run', definitionId: active.id, taskId: 'run-task', revision: 1, input: active.input, plan, status: 'review', scheduledAt: now, firstEligibleAt: now, startDeadline: now + 60000, startedAt: now, finishedAt: null, nextRetryAt: null, error: null, stopReason: null, attempts: [] }];
    const definitions = [planning, task('detail', '任务乙', { pausedAt: 1, plan, planInputKey: 'key' }), task('menu', '任务丙'), active];
    let finish;
    const deletions = [];
    window.electronAPI = {
      prepareDefaultWorkspaceDirectory: async () => ({ success: true, path: input.workDir }),
      listScheduledTasks: async () => ({ success: true, data: { definitions, occurrences, schedulerState: 'running' } }),
      planScheduledTask: ({ id, expectedRevision }) => new Promise(resolve => {
        if (id !== planning.id || expectedRevision !== planning.revision || finish) throw new Error('Unexpected plan');
        finish = resolve;
      }),
      deleteScheduledTask: async ({ id, expectedRevision }) => {
        const current = definitions.find(item => item.id === id);
        if (!current || current.revision !== expectedRevision || !['detail', 'menu'].includes(id)) throw new Error('Unexpected delete');
        deletions.push(id);
        // Simulate a stale follow-up list; only the mutation result has the committed revision.
        return { success: true, data: { ...current, revision: 2, deleted: true, pausedAt: null } };
      },
    };
    window.scheduleFixture = {
      deletions: () => [...deletions],
      finish: success => finish(success ? { success: true, data: { ...planning, revision: 2, plan, planInputKey: 'key' } } : { success: false, error: { message: '此任务生成计划失败' } }),
    };
    function Fixture() {
      const [route, setRoute] = React.useState({ name: 'scheduled', taskId: planning.id, view: 'configuration' });
      const workspace = { myEmployees: [{ id: 'employee', name: 'Researcher', assignedToMe: true, availability: 'ready', allowedModels: ['model'] }], works: [], attachmentScopeKey: 'fixture', route, replaceRoute: setRoute, navigate: setRoute };
      return h(FeedbackProvider, null, h('main', { className: 'ent-shell', style: { display: 'block', height: '100vh' } }, h(ScheduledTasksPage, { workspace, scopeKey: 'fixture' })));
    }
    ReactDOM.createRoot(document.getElementById('root')).render(h(Fixture));` }))
  await page.goto(base)
  const nav = page.getByRole('complementary', { name: '定时任务导航' })
  const pane = page.getByRole('region', { name: '定时任务内容' })
  const disabledGroup = nav.getByRole('region', { name: '已暂停的定时任务' })
  const openTask = name => disabledGroup.getByRole('button', { name: new RegExp('^' + name) }).click()
  const openMenu = name => nav.getByRole('button', { name: '更多操作：' + name, exact: true }).click()
  const menuItem = name => page.getByRole('menuitem', { name, exact: true })
  const editDetail = pane.getByRole('button', { name: '编辑任务配置' })
  const deleteDetail = pane.getByRole('button', { name: '删除任务' })
  const confirmDelete = async () => {
    const dialog = page.getByRole('dialog', { name: '删除定时任务' })
    await dialog.getByRole('button', { name: '删除任务' }).click()
    await dialog.waitFor({ state: 'hidden' })
  }
  await pane.getByRole('button', { name: '生成工作计划' }).click()
  await pane.getByRole('status').filter({ hasText: '正在生成计划' }).waitFor()
  assert.equal(await deleteDetail.isDisabled(), true)
  await openMenu('任务甲')
  assert.equal(await menuItem('删除任务').getAttribute('title'), '正在生成计划，请稍后再试。')
  await page.keyboard.press('Escape')

  await openTask('任务丁')
  assert.equal(await deleteDetail.getAttribute('title'), '请先处理或停止当前执行。')
  await openMenu('任务丁')
  assert.equal(await menuItem('删除任务').isDisabled(), true)
  await page.keyboard.press('Escape')

  await openTask('任务乙')
  assert.equal(await pane.getByRole('button', { name: '恢复调度' }).isEnabled(), true)
  await editDetail.click()
  const edit = page.getByRole('dialog', { name: '编辑定时任务' })
  assert.equal(await edit.getByPlaceholder('定时任务标题').isEnabled(), true)
  await edit.getByRole('button', { name: '取消' }).click()
  await edit.waitFor({ state: 'hidden' })
  await deleteDetail.click()
  await confirmDelete()
  await disabledGroup.getByRole('button', { name: /^任务乙/ }).waitFor({ state: 'detached' })

  await openMenu('任务丙')
  await menuItem('编辑任务').click()
  assert.equal(await edit.getByPlaceholder('定时任务标题').isEnabled(), true)
  await edit.getByRole('button', { name: '取消' }).click()
  await edit.waitFor({ state: 'hidden' })
  await openMenu('任务丙')
  await menuItem('删除任务').click()
  await confirmDelete()
  await disabledGroup.getByRole('button', { name: /^任务丙/ }).waitFor({ state: 'detached' })
  assert.deepEqual(await page.evaluate(() => window.scheduleFixture.deletions()), ['detail', 'menu'])
  await openTask('任务甲')
  await pane.getByRole('status').filter({ hasText: '正在生成计划' }).waitFor()
  await page.evaluate(success => window.scheduleFixture.finish(success), outcome === 'success')
  if (outcome === 'success') await pane.getByRole('heading', { name: '工作计划 只读' }).waitFor()
  else {
    await pane.getByRole('alert').filter({ hasText: '此任务生成计划失败' }).waitFor()
    assert.equal(await pane.getByRole('button', { name: '生成工作计划' }).isEnabled(), true)
    await openTask('任务丁')
    assert.equal(await pane.getByText('此任务生成计划失败', { exact: true }).count(), 0)
  }
  assert.equal(await disabledGroup.getByRole('button', { name: /^任务[乙丙]/ }).count(), 0)
})

test('model search has an empty state and supports keyboard selection and dismissal', async t => {
  const page = await openPage(t)
  const trigger = page.getByRole('combobox', { name: '模型', exact: true })
  await trigger.focus()
  await page.keyboard.press('Enter')
  const search = page.getByRole('textbox', { name: '搜索模型', exact: true })
  await search.fill('missing-model')
  assert.equal(await page.getByText('没有匹配的模型', { exact: true }).count(), 1)
  await search.fill('')
  await search.press('ArrowDown')
  await page.keyboard.press('ArrowDown')
  await page.keyboard.press('Enter')
  assert.equal(await page.locator('#selected-model').textContent(), 'gpt-5.6-sol')
  await trigger.click()
  await page.keyboard.press('Escape')
  assert.equal(await trigger.getAttribute('aria-expanded'), 'false')
  assert.equal(await trigger.evaluate(element => element === window.document.activeElement), true)
  await trigger.click()
  await page.mouse.click(800, 80)
  assert.equal(await trigger.getAttribute('aria-expanded'), 'false')
})

test('a long model list fits a narrow window and keeps the dark theme', async t => {
  const page = await openPage(t, { models: Array.from({ length: 40 }, (_, index) => `model-${index}`), modelId: 'model-0', dark: true, width: 390 })
  await page.getByRole('combobox', { name: '模型', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: '选择模型' })
  const popup = await dialog.boundingBox()
  assert.ok(popup.x >= 16 && popup.x + popup.width <= 374 && popup.y >= 16)
  assert.equal(await dialog.evaluate(element => window.getComputedStyle(element).backgroundColor), 'rgb(26, 29, 38)')
  await page.getByRole('option', { name: 'model-39', exact: true }).click()
  assert.equal(await page.locator('#selected-model').textContent(), 'model-39')
})

test('empty and unavailable model catalogs preserve the existing selection rules', async t => {
  const empty = await openPage(t, { models: [], modelId: '' })
  assert.equal(await empty.getByRole('combobox', { name: '模型', exact: true }).isDisabled(), true)
  const conversation = await openPage(t, { models: ['available'], modelId: 'revoked' })
  await conversation.getByRole('combobox', { name: '模型', exact: true }).click()
  assert.equal(await conversation.getByRole('option', { name: 'available', exact: true }).getAttribute('aria-selected'), 'true')
  assert.equal(await conversation.locator('#selected-model').textContent(), 'revoked')
  const arrangement = await openPage(t, { models: ['available'], modelId: '', conversation: false })
  const trigger = arrangement.getByRole('combobox', { name: '模型', exact: true })
  assert.equal(await trigger.textContent(), '模型')
  await trigger.click()
  await arrangement.getByRole('option', { name: 'available', exact: true }).click()
  await trigger.click()
  assert.equal(await arrangement.getByRole('option', { name: '暂不选择', exact: true }).count(), 0)
  assert.equal(await arrangement.getByRole('option').count(), 1)
  await arrangement.keyboard.press('Escape')
  const manual = await openPage(t, { models: ['available'], modelId: '', conversation: false, allowEmptyModel: true })
  const manualTrigger = manual.getByRole('combobox', { name: '模型', exact: true })
  await manualTrigger.click()
  await manual.getByRole('option', { name: 'available', exact: true }).click()
  await manualTrigger.click()
  await manual.getByRole('option', { name: '暂不选择', exact: true }).click()
  assert.equal(await manual.locator('#selected-model').textContent(), '')
})
