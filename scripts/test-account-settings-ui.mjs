/* global window */
import assert from 'node:assert/strict'
import { mkdir, realpath } from 'node:fs/promises'
import { isAbsolute, join, resolve } from 'node:path'
import { chromium } from 'playwright-core'
import { tsImport } from 'tsx/esm/api'
import { createServer } from 'vite'

const output = process.env.CSEP_ACCOUNT_UI_OUTPUT
if (!output || !isAbsolute(output)) throw new Error('Set CSEP_ACCOUNT_UI_OUTPUT to an absolute verification directory')
await mkdir(output, { recursive: true })
const modules = await realpath(resolve('node_modules'))
const serve = process.argv.includes('--serve')
let html = ''
const { default: previewConfig } = await tsImport('../vite.preview.config.ts', import.meta.url)
const server = await createServer({
  ...previewConfig,
  configFile: false, // Avoid Vite's temporary config bundle inside the checkout.
  cacheDir: join(output, 'vite-cache'),
  logLevel: 'error',
  server: { host: '127.0.0.1', port: serve ? 5188 : 0, strictPort: false, fs: { allow: [resolve('.'), modules, output] } },
  plugins: [...previewConfig.plugins, { name: 'account-settings-fixture', configureServer(vite) {
    vite.middlewares.use('/__account-test', (_request, response) => {
      response.setHeader('Content-Type', 'text/html; charset=utf-8')
      response.end(html)
    })
  } }],
})
let browser
try {
  await server.listen()
  const origin = `http://127.0.0.1:${server.httpServer.address().port}`
  const previewUrl = `${origin}/__account-test`
  const main = await (await fetch(`${origin}/main.tsx`)).text()
  const reactUrl = main.match(/from "([^"]*react\.js[^"]*)"/)[1]
  const domUrl = main.match(/from "([^"]*react-dom_client[^"]*)"/)[1]
  html = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head><body><div id="root"></div><script type="module">
    import RefreshRuntime from '/@react-refresh';RefreshRuntime.injectIntoGlobalHook(window);window.$RefreshReg$=()=>{};window.$RefreshSig$=()=>type=>type;window.__vite_plugin_react_preamble_installed__=true;
    await import('/index.css');await import('/styles/enterprise.css');
    const React=(await import('${reactUrl}')).default;const {createRoot}=(await import('${domUrl}')).default;
    const {FeedbackProvider}=await import('/components/feedback/FeedbackProvider.tsx');
    const {ProfileSettingsDialog}=await import('/components/enterprise/ProfileSettingsDialog.tsx');
    const initial = { id:'example', name:'示例用户', email:'example@example.test', role:'USER', emailVerifiedAt:null };
    const params = new URLSearchParams(location.search);
    const state=window.accountFixture={ profile:initial, verify:0, email:0, password:0, logout:0, shareStarts:0, shareStatusReads:0 };
    const share = (status, message, extra) => ({ status, message, installed:false, certificateAvailable:false, localSigning:true, ...extra });
    const disabledShare = share('disabled','微信分享入口尚未启用。');
    state.share = disabledShare;
    state.shareProgress = progress => { state.share = share('busy','正在处理微信分享入口，请稍候。',{progress}); };
    state.finishShare = ok => {
      state.share = ok ? share('untrusted','请确认签名证书。',{certificateAvailable:true}) : disabledShare;
      state.resolveShare(data(ok ? state.share : share('error','下载或校验签名工具失败，请检查网络后重试。')));
    };
    const data = data => ({success:true,data:structuredClone(data)});
    window.electronAPI={
      platform:params.has('mac')?'darwin':'win32',
      getDefaultWorkspaceDirectory:async()=>data(null),
      getAccountProfile:async()=>data(state.profile),
      updateAccountName:async({name})=>data(state.profile={...state.profile,name}),
      verifyAccountEmail:async()=>{state.verify++;return data({message:'验证邮件已发送'});},
      changeAccountEmail:async()=>{state.email++;return data({message:'已向新邮箱发送确认邮件'});},
      changeAccountPassword:async({currentPassword})=>{state.password++;return currentPassword==='wrong'?{success:false,error:{message:'当前密码不正确'}}:data({message:'密码已修改',computePasswordSync:'PENDING'});},
      openForgotPassword:async()=>({success:true}),
      getWindowsWechatShareStatus:async()=>{state.shareStatusReads++;return data(state.share);},
      enableWindowsWechatShare:async()=>{
        state.shareStarts++;
        state.shareProgress({phase:'downloading',receivedBytes:12000000,totalBytes:46431500});
        return new Promise(resolve => { state.resolveShare = resolve; });
      },
    };
    function Fixture(){
      const [profile,setProfile]=React.useState({ user:{...initial,avatar:null}, enterprise:null });
      const update=React.useCallback(user=>setProfile(current=>({...current,user:{...current.user,...user}})),[]);
      const dark=params.has('dark');
      return React.createElement('div',{className:'ent-shell'+(dark?' dark':''), 'data-theme':dark?'dark':'light'},
        React.createElement(ProfileSettingsDialog,{profile,userName:profile.user.name,canManage:false,uploading:null,error:null,sidebarCollapsed:false,
          onToggleSidebar:()=>{},onUploadAvatar:async()=>{},onUploadLogo:async()=>{},onRefresh:async()=>{},onProfile:update,onLogout:async()=>{state.logout++;},onClose:()=>{},models:[]}));
    }
    createRoot(document.getElementById('root')).render(React.createElement(FeedbackProvider,null,React.createElement(Fixture)));
    </script></body></html>`
  if (serve) {
    console.log(`Account settings preview (fixture only): ${previewUrl}`)
    await new Promise(() => {})
  }
  browser = await chromium.launch({ channel: process.env.CSEP_TEST_BROWSER_CHANNEL ?? 'chrome', headless: true })
  for (const [theme, viewport] of [['light', { width: 1280, height: 900 }], ['dark', { width: 390, height: 844 }]]) {
    const page = await browser.newPage({ viewport })
    const errors = []
    page.on('pageerror', error => errors.push(error.message))
    const themeQuery = theme === 'dark' ? '?dark' : ''
    await page.goto(`${previewUrl}${themeQuery}`)
    const nav = name => page.getByRole('navigation', { name: '设置分类' }).getByRole('button', { name, exact: true })
    const count = key => page.evaluate(key => window.accountFixture[key], key)
    const screenshot = async name => {
      assert.equal(await page.locator('.ent-settings-content').evaluate(el => el.scrollWidth > el.clientWidth), false, name)
      await page.screenshot({ path: join(output, `${theme}-${name}.png`) })
    }
    const button = name => page.getByRole('button', { name, exact: true })
    const search = page.getByRole('searchbox', { name: '搜索设置' })
    await nav('账号').waitFor()
    for (const title of ['登录设备', '注销账号']) {
      assert.equal(await nav(title).count(), 0)
      await search.fill(title)
      await page.getByText('没有找到匹配的设置，请尝试其他关键词。').waitFor()
    }
    await search.clear()
    await nav('账号').click()
    await page.getByLabel('姓名', { exact: true }).fill('  新姓名  ')
    await button('保存姓名').click()
    await page.locator('.ent-profile-preview strong').getByText('新姓名', { exact: true }).waitFor()
    assert.equal(await page.getByLabel('新登录邮箱').isDisabled(), true)
    await button('发送验证邮件').click()
    await page.getByText('验证邮件已发送', { exact: true }).waitFor()
    assert.equal(await count('verify'), 1)
    await page.evaluate(() => { window.accountFixture.profile.emailVerifiedAt = '2026-12-05T08:00:00.000Z' })
    await button('刷新资料').click()
    await page.getByLabel('新登录邮箱').fill('new@example.test')
    await button('发送确认邮件').click()
    await page.getByText('已向新邮箱发送确认邮件。确认新邮箱后，刷新账号资料即可同步。', { exact: true }).waitFor()
    assert.equal(await page.getByText('new@example.test', { exact: true }).count(), 0)
    assert.equal(await count('email'), 1)
    await page.evaluate(() => { window.accountFixture.profile.email = 'new@example.test' })
    await button('刷新资料').click()
    await page.locator('.ent-profile-preview').getByText('new@example.test', { exact: true }).waitFor()
    await screenshot('profile')

    await button('退出登录').waitFor()

    await nav('登录密码').click()
    await page.getByLabel('当前密码', { exact: true }).fill('wrong')
    await page.getByLabel('新密码', { exact: true }).fill('fixture-password')
    await page.getByLabel('确认新密码', { exact: true }).fill('fixture-mismatch')
    assert.equal(await button('修改密码').isDisabled(), true)
    await page.getByLabel('确认新密码', { exact: true }).fill('fixture-password')
    await button('修改密码').click()
    await page.getByText('当前密码不正确', { exact: true }).waitFor()
    assert.equal(await page.getByLabel('当前密码', { exact: true }).inputValue(), '')
    assert.equal(await count('logout'), 0)
    await page.getByLabel('当前密码', { exact: true }).fill('correct')
    await page.getByLabel('新密码', { exact: true }).fill('fixture-password')
    await page.getByLabel('确认新密码', { exact: true }).fill('fixture-password')
    await button('修改密码').click()
    await page.getByText('密码已修改；算力平台密码仍在同步。', { exact: true }).waitFor()
    await screenshot('password')

    await nav('微信分享').click()
    await button('启用微信分享').click()
    await button('生成临时签名').click()
    const progress = page.getByRole('progressbar', { name: '签名工具下载进度' })
    await progress.waitFor()
    assert.equal(await progress.getAttribute('value'), '12000000')
    await page.getByText('25%', { exact: true }).waitFor()
    assert.equal(await button('处理中…').isDisabled(), true)
    await screenshot('wechat-share-download')
    await nav('账号').click()
    assert.equal(await progress.count(), 0)
    await nav('微信分享').click()
    await progress.waitFor()
    await page.evaluate(() => window.accountFixture.shareProgress({ phase: 'downloading', receivedBytes: 0, totalBytes: 46431500, retrying: true }))
    await page.getByText('正在重试下载签名工具', { exact: true }).waitFor()
    assert.equal(await progress.getAttribute('value'), '0')
    await page.evaluate(() => window.accountFixture.shareProgress({ phase: 'signing' }))
    await page.getByText('正在生成临时签名', { exact: true }).waitFor()
    assert.equal(await progress.count(), 0)
    await page.evaluate(() => window.accountFixture.finishShare(true))
    await button('打开签名证书').waitFor()

    await page.evaluate(() => { window.accountFixture.share = { ...window.accountFixture.share, status: 'disabled', certificateAvailable: false } })
    await button('刷新微信分享入口状态').click()
    await button('启用微信分享').click()
    await button('生成临时签名').click()
    await progress.waitFor()
    await page.evaluate(() => window.accountFixture.finishShare(false))
    await page.getByText('下载或校验签名工具失败，请检查网络后重试。', { exact: true }).waitFor()
    assert.equal(await progress.count(), 0)
    assert.equal(await button('启用微信分享').isEnabled(), true)
    assert.equal(await count('shareStarts'), 2)

    await nav('账号').click()
    await button('退出登录').click()
    await page.waitForFunction(() => window.accountFixture.logout === 1)
    assert.deepEqual(errors, [])
    console.log(`PASS account settings (${theme}, ${viewport.width}×${viewport.height})`)

    await page.goto(`${previewUrl}?mac${theme === 'dark' ? '&dark' : ''}`)
    await nav('微信分享').click()
    const guide = page.getByRole('region', { name: '微信聊天记录分享', exact: true })
    await guide.getByRole('heading', { name: '首次启用' }).waitFor()
    await guide.getByText('「系统设置 → 通用 → 登录项与扩展」', { exact: true }).waitFor()
    await guide.getByText(/访达（Finder）.*共享 → 编辑扩展/).waitFor()
    await guide.getByRole('heading', { name: '转发微信聊天记录' }).waitFor()
    await guide.getByText('「合并转发」', { exact: true }).waitFor()
    await guide.getByText(/转发到其他应用/).first().waitFor()
    await guide.getByText('「加入草稿」', { exact: true }).waitFor()
    assert.equal(await guide.getByRole('button').count(), 0)
    assert.equal(await count('shareStatusReads'), 0)
    assert.equal(await count('shareStarts'), 0)
    await screenshot('wechat-share-mac')
    await search.fill('macOS 共享扩展')
    await page.getByRole('heading', { name: '微信分享 / 微信聊天记录分享' }).waitFor()
    await page.getByRole('heading', { name: '首次启用' }).waitFor()
    assert.equal(await count('shareStatusReads'), 0)
    assert.deepEqual(errors, [])
    await page.close()
    console.log(`PASS macOS WeChat share guide (${theme}, ${viewport.width}×${viewport.height})`)
  }
} catch (error) {
  console.error(error)
  process.exitCode = 1
} finally {
  await browser?.close()
  server.httpServer?.closeAllConnections()
  await server.close()
}
