# SEP Client — PoC 验证阶段

基于 Electron + pi-coding-agent SDK 的企业 AI 员工桌面客户端。

## 📋 本周目标：4 个 PoC 验证（不写真实 UI）

根据 `项目升级开发顺序方案v3.md` §8.5 的建议，**第一周专注技术验证**，4 个 PoC 全部通过后再开始 UI 开发。

### ✅ PoC ① — SDK 导入验证
**目标**: Electron 主进程能 `import @earendil-works/pi-coding-agent` 且 `createAgentSession()` 不报 ESM/CJS 错误

**运行测试**:
```bash
npm run poc:01
```

**验证点**:
- ✓ import 成功（无模块加载错误）
- ✓ createAgentSession() 返回 AgentSession 对象
- ✓ session 具备 `.prompt()` 和 `.on()` 方法

---

### ✅ PoC ② — 自定义 Provider + 动态令牌注入
**目标**: 验证 `before_provider_headers` 事件能在每次 LLM 请求前动态注入不同的 access token

**运行测试**:
```bash
npm run poc:02
```

**验证点**:
- ✓ `ModelRuntime.registerProvider()` 注册指向 localhost 的 OpenAI-compatible provider
- ✓ `before_provider_headers` 在每次 HTTP 请求前触发
- ✓ 每次请求注入不同令牌，fake gateway 收到不同的 Authorization header

**原理**:
```typescript
pi.on('before_provider_headers', async (event) => {
  const token = await getAccessToken(); // 每次重新获取
  event.headers['authorization'] = token;
});
```

---

### ✅ PoC ③ — async tool_call 拦截验证
**目标**: 验证 `tool_call` handler 支持 `async` + `Promise`，主进程可以 await 用户确认后再返回 block/allow

**运行测试**:
```bash
npm run poc:03
```

**验证点**:
- ✓ `pi.on("tool_call", async handler)` 接收异步 handler
- ✓ handler 内部可以 `await` 用户确认 Promise（模拟 GUI 对话框）
- ✓ 返回 `{ block: true }` 能成功阻止工具执行

**架构**:
```typescript
pi.on('tool_call', async (event) => {
  const approved = await showApprovalDialog(event.toolName);
  return approved ? { block: false } : { block: true };
});
```

在 Electron 完整应用中，`showApprovalDialog` 通过 IPC 与 renderer 通信。

---

### ✅ PoC ④ — 失败态不静默降级
**目标**: 验证 gateway 返回 401/500 时，pi 层能捕获错误并冒泡到主进程（不是静默忽略）

**运行测试**:
```bash
npm run poc:04
```

**验证点**:
- ✓ gateway 返回 401 → pi 层报错
- ✓ 错误通过 `agent_end` 或 `auto_retry_end` 事件冒泡
- ✓ 未生成任何成功的 LLM 响应内容

---

## 🚀 快速开始

### CAD 建模与查看器

在桌面客户端的「连接器」页连接 CAD 建模工具箱。生产客户端从 `https://sep.longdaoec.com/sep-client/stable/connector-assets/` 下载并校验 CAD 组件包，包内包含 uv、Python 3.13 和 `cadgen 0.7.21` 的全部运行依赖，随后离线准备环境并验证 CAD 服务。下载过程显示进度，支持取消和失败重试，后续连接复用本地缓存。开发启动命令会预先生成本机目标的组件包。

在可写对话中选择 CAD 连接器，输入建模要求并指定 STEP 或工程图 PDF。模型生成的 Python 脚本由 `uvx` 管理的 Python 3.13 在临时目录中执行，无需安装 Docker 或单独安装 Python。脚本以当前用户权限执行，受管理模式下会请求工具确认。原始脚本和声明的产物会登记到生成它们的回复里。回复中的 STEP 使用 cadgen 的内嵌查看器，查看器不可用时使用客户端的 STEP 预览。成果列表也提供 STEP 预览。

脚本使用 `build123d` 和 `cadgen.eng_drawing`。同时交付 STEP 和 PDF 的最小示例如下。

```python
from build123d import Box, export_step
from cadgen.eng_drawing import Sheet, eng_drawing

plate = Box(60, 35, 6)
export_step(plate, "model.step")

@eng_drawing(out="drawing.pdf")
def drawing():
    sheet = Sheet(size="A4", title="Base plate")
    sheet.three_views(plate, iso=True)
    return sheet

drawing()
```

平台 JSON 写请求会携带 `Origin`，用于通过服务端来源校验。默认使用 `SEP_BASE_URL` 的站点来源；本地 API `:3001` 对应 Web `:3000`。Web 与 API 分域部署时，使用 `SEP_WEB_ORIGIN` 指定服务端 `CORS_ORIGIN` 允许的平台 Web 来源。该配置独立于图片资源的 `SEP_ASSET_BASE_URL`，无需使用 Electron 的 `file://` 或开发页面来源。

### 1. 安装依赖
```bash
npm install
```

关键依赖:
- `@earendil-works/pi-coding-agent@0.83.0` — 锁定版本，不追最新
- `@earendil-works/pi-ai@0.83.0` — 用于 PoC③ 的 fauxProvider
- `express` — PoC② 和 PoC④ 的 fake gateway
- `tsx` — 运行 TypeScript PoC 脚本

### 2. 运行 PoC 测试

**方案 A — 逐个运行 (推荐)**:
```bash
npm run poc:01   # SDK import
npm run poc:02   # Provider + dynamic token
npm run poc:03   # Async tool_call
npm run poc:04   # Failure handling
```

**方案 B — 使用 fake-gateway (可选)**:
如果需要手动测试 gateway 交互，可以先启动 fake gateway:
```bash
npm run poc:gw   # 启动 fake gateway on port 9999
```

然后在另一个终端测试 PoC②：
```bash
curl -X POST http://localhost:9999/control -H "Content-Type: application/json" -d '{"mode":"ok"}'
npm run poc:02
curl http://localhost:9999/log  # 查看捕获的 tokens
```

### 3. 运行 Electron 完整应用 (PoC 全通过后)

```bash
npm run dev      # 开发模式 (hot reload)
npm run build    # 构建生产版本
npm run package  # stable 本地包，输出到 dist/local/stable
```

#### 标准包原生脚本验收

`npm run package` 仅构建当前宿主的平台包，Windows x64 和 macOS 分机打包。标准包使用包内资源，不读取开发目录；Windows PowerShell 来自系统。安装后验收机、同包摘要校验及发布前置条件见[客户端 CI 发布](docs/客户端CI发布.md#原生脚本沙箱与安装验收)。开发资源测试不能替代安装包验证。

#### 在开发版验证原生脚本沙箱

不用打包。在 `CSEP` 目录运行以下命令。首次准备的目标须是仓库外尚不存在的绝对路径，之后直接复用。Windows 请使用普通用户的 PowerShell，不要以管理员身份运行；Electron 和 broker 都需要 Windows 中完整性级别。

```powershell
$env:SEP_NATIVE_SCRIPT_DEV_RESOURCES = Join-Path $env:LOCALAPPDATA 'CSEP-dev-native'
npm run dev:native:prepare -- "$env:SEP_NATIVE_SCRIPT_DEV_RESOURCES"
npm run dev
```

macOS arm64/x64：

```sh
export SEP_NATIVE_SCRIPT_DEV_RESOURCES="$HOME/Library/Caches/CSEP-dev-native-scripts"
npm run dev:native:prepare -- "$SEP_NATIVE_SCRIPT_DEV_RESOURCES"
npm run dev
```

显式设置 `SEP_NATIVE_SCRIPT_DEV_RESOURCES` 后，开发版在系统应用数据目录使用独立的 `CSEP-Native-Development` 用户资料，首次需重新登录，定时任务和会话不与正式版共用。正式包忽略该变量。Windows 开发版资源通过验证后，按正式版相同的定时权限规则运行；Mac 在回退演练通过前不为新定时任务签发原生标记。

彻底退出已运行的客户端后再启动。在无显式路径规则的工作区会话中，请员工用 `run_python` 执行 `print(__import__('sys').platform)`，并在启动终端确认 `script backend selected tool=run_python backend=native`。Windows 返回 `win32`，macOS 返回 `darwin`。未配置资源、资源校验失败或任务不符合原生权限规则时，支持的 Python 请求仍使用 WASI（日志 `backend=wasi`）；原生执行开始后不会改用 WASI 重跑。

同一会话中，请员工用 `run_powershell` 执行 `$PSVersionTable.PSVersion.ToString()`，并确认日志包含 `tool=run_powershell backend=native`。macOS 15 及以上使用随应用分发的 PowerShell 7，不需要系统安装 `pwsh`；只准备过原生 Python 的开发机需换一个尚不存在的绝对路径重新准备。macOS 12–14 保留原有 Python 支持，不注册 `run_powershell`。

---

## 📁 项目结构

```
sep-client/
├── poc/                          # PoC 验证脚本 (Node.js standalone)
│   ├── fake-gateway.ts           # OpenAI-compatible fake gateway
│   ├── 01-sdk-import.ts          # PoC ①
│   ├── 02-provider.ts            # PoC ②
│   ├── 03-tool-call-async.ts     # PoC ③
│   └── 04-failure.ts             # PoC ④
├── electron/                     # Electron 主进程
│   ├── main.ts                   # 主进程入口
│   ├── preload.ts                # contextBridge IPC
│   ├── pi-host.ts                # pi session 生命周期管理
│   └── credentials.ts            # safeStorage 封装
├── pi-extension/                 # SEP 扩展 (guard + provider)
│   ├── index.ts                  # 组合导出
│   ├── guard.ts                  # 权限拦截 (tool_call handler)
│   └── provider.ts               # 动态令牌注入 (before_provider_headers)
├── src/                          # React 渲染进程
│   ├── index.html                # 入口 HTML
│   ├── main.tsx                  # React 入口
│   ├── App.tsx                   # PoC 验证面板 (简化 UI)
│   ├── shared/types.ts           # 共享类型定义
│   └── index.css                 # 全局样式
└── package.json
```

---

## 🔧 技术架构

### 核心决策 (来自交接文档 §8.4)

1. **pi-coding-agent 版本锁定**: `0.83.0` — 不追最新，避免破坏性变更
2. **进程内模式**: SDK 在 Electron 主进程内运行，**不是** sidecar 模式
3. **Extension 系统**: 通过 `ExtensionFactory` 注入自定义逻辑
   - `before_provider_headers` → 动态令牌注入
   - `tool_call` → 异步权限拦截

### 动态令牌注入流程 (PoC②)

```
[Renderer] user action
    ↓
[Main] ipcMain.handle('pi:send-prompt')
    ↓
[PiHost] session.prompt(text)
    ↓
[pi-coding-agent] agent loop starts
    ↓
[ModelRuntime] prepare HTTP request to SEP gateway
    ↓
[Extension] before_provider_headers fires
    ↓
[provider.ts] getAccessToken() → injects fresh token
    ↓
[HTTP] request sent with Authorization: Bearer <fresh-token>
```

### 工具审批流程 (PoC③)

```
[pi-agent] LLM returns bash tool_call
    ↓
[Extension] tool_call event fires
    ↓
[guard.ts] async handler starts
    ↓
[pi-host.ts] onToolApprovalRequest callback
    ↓
[main.ts] forwards to renderer via IPC
    ↓
[App.tsx] shows approval dialog
    ↓
[User] clicks "允许" or "拒绝"
    ↓
[App.tsx] sends response via IPC
    ↓
[main.ts] resolves pending Promise
    ↓
[guard.ts] returns { block: false } or { block: true }
    ↓
[pi-agent] executes or skips tool
```

---

## ⚠️ 已知限制 (PoC 阶段)

1. **无真实 SEP 后端**: PoC 使用 fake-gateway 模拟，返回固定响应
2. **无真实 OAuth**: refresh token 硬编码，未实现 /auth/refresh 调用
3. **无持久化**: credentials 仅内存存储，未写入磁盘
4. **简化 UI**: 仅状态面板 + 工具审批对话框，无完整聊天界面

这些都是**故意的**。根据 §8.5 开发顺序，本周只验证技术可行性，下周才开始 UI 和后端集成。

---

## 📚 参考文档

- `docs/对接/SEP客户端-项目交接文档.md` — 架构设计与技术选型
- `docs/plans/项目升级开发顺序方案v3.md` — 开发计划 (§8.5)
- [pi-coding-agent GitHub](https://github.com/earendil-works/pi-coding-agent) — SDK 官方文档

---

## 🎯 下一步 (PoC 全通过后)

1. **UI 层开发** — 真实聊天界面、消息流、工具执行状态
2. **后端集成** — 调用真实 SEP Gateway API (`/chat/completions`, `/auth/refresh`)
3. **凭证管理** — 持久化 refresh token 到 OS 加密存储
4. **错误处理** — 网络断线重连、token 过期刷新、失败重试
5. **打包发布** — 签名、公证、auto-update

---

## 💡 常见问题

**Q: PoC② 和 PoC④ 需要先启动 fake-gateway 吗？**  
A: 不需要。poc/02-provider.ts 和 poc/04-failure.ts 内嵌了 HTTP server，完全自包含。

**Q: PoC③ 需要真实的 LLM API key 吗？**  
A: 不需要。使用 `@earendil-works/pi-ai` 的 `fauxProvider` 预编程响应，无网络调用。

**Q: 为什么锁定 pi-coding-agent@0.83.0？**  
A: 根据交接文档 §8.4 要求，**不追最新版本**。0.83.0 是已知稳定版本，避免后续 API 变更影响开发进度。

**Q: 4 个 PoC 必须全部通过吗？**  
A: **是的**。引用文档原文："PoC 第一周就把这四件事跑通，它们是整个方案的技术前提。任一失败都需要回头重新讨论方案。"

---

**当前状态**: PoC 验证阶段 — 等待依赖安装完成后逐个运行测试
