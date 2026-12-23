# CSEP（元机AI桌面客户端）

CSEP 是硅基员工平台（SEP）的桌面客户端。用户使用 SEP 账号登录，选择已授权的员工，开展流式对话、安排工作、管理本地定时任务，并在工作区查看交付物。员工配置、算力计费和模型网关由 SEP 提供。本地文件读写、任务执行和工具审批由客户端负责。

官网发布工作流构建 Windows x64 和 macOS（Apple 芯片及 Intel）安装包。仓库也保留 Linux AppImage 配置。鸿蒙电脑端的兼容性待真机验证。

## 本地开发

使用 Node.js 22（与发布 CI 一致）和 npm。在具备图形桌面的环境中启动 Electron。首次安装依赖或启动开发版可能需要下载 Electron 和本地工具组件。

```sh
npm ci
```

联调前，在启动客户端的终端中指定测试环境。下面的示例连接本机 SEP，后端 API 在 `3001`，Web 在 `3000`。连接共享测试环境时，把三项地址换成该环境的实际值。`SEP_BASE_URL` 包含 `/api`，`SEP_GATEWAY_URL` 指向模型网关前缀。

**macOS 或其他 POSIX shell**

```sh
export SEP_BASE_URL=http://localhost:3001/api
export SEP_GATEWAY_URL=http://localhost:3001/api/gateway/v1
export SEP_WEB_ORIGIN=http://localhost:3000
npm run dev
```

**Windows PowerShell**

```powershell
$env:SEP_BASE_URL = 'http://localhost:3001/api'
$env:SEP_GATEWAY_URL = 'http://localhost:3001/api/gateway/v1'
$env:SEP_WEB_ORIGIN = 'http://localhost:3000'
npm run dev
```

`SEP_WEB_ORIGIN` 用于平台请求的来源校验，应与 SEP 的 `CORS_ORIGIN` 匹配。资源使用独立域名时可设置 `SEP_ASSET_BASE_URL`。从另一台设备联调时，使用设备能访问的测试环境地址。先用测试账号登录并选中已授权员工，再发起一轮对话。

只调试页面时，可用 `npm run dev:preview` 启动浏览器预览。涉及登录、文件、审批或模型流时，用 Electron 验证实际链路。

### SEP 模型网关协议路由

客户端内置三层协议路由（支持 `responses`、`messages`、`chat/completions`），默认零配置开箱即用：

1. **显式配置优先**：优先使用 SEP 服务端下发的协议声明（若提供）或用户数据目录 `gateway-protocols.json` 中 `modelProtocols` 的精确模型覆盖。
2. **模型前缀默认首选**：
   - `gpt` / `o1`–`o9` / `codex` 开头（或含 `/gpt`）：首选 `responses`，备选 `chat/completions`；
   - `claude` 开头（或含 `/claude`）：首选 `messages`，备选 `chat/completions`；
   - 其余模型（如 `deepseek`、`gemini`、`qwen` 等）：首选 `chat/completions`，备选 `messages`（可通过 `defaultFallbackChain` 调整顺序）。
3. **首包无感自动降级与短期缓存**：仅在尚未输出任何正文、且上游/平台明确返回「协议/端点不支持」时，静默切换到备选协议重放并将已验证协议缓存到 `gateway-protocol-cache.json`（默认 TTL 2 小时，按网关地址 + 企业 + 模型隔离）。

常规部署无需创建配置文件；Messages 默认输出上限统一由 [electron/common/config.ts](electron/common/config.ts) 中的 `MESSAGES_MAX_TOKENS`（支持环境变量 `SEP_MESSAGES_MAX_TOKENS` / `MESSAGES_MAX_TOKENS`，默认 `64000`）配置。仅在需要临时强制覆盖特定模型协议时，可在 `app.getPath('userData')` 下按需新建 `gateway-protocols.json`（如 `{"modelProtocols":{"<modelId>":"messages"}}`），重启生效。

## 代码结构

| 路径 | 职责 |
| --- | --- |
| `src/` | React 界面和共享类型 |
| `electron/preload.ts`、`electron/controller/` | `window.electronAPI`、IPC 和输入验证 |
| `electron/service/`、`electron/data/` | 业务用例、权限和本地持久化 |
| `electron/runtime/`、`electron/pi/sdk/` | 任务生命周期、工具运行和 Pi 会话 |
| `pi-extension/`、`poc/` | Pi 扩展与兼容性验证脚本 |
| `scripts/`、`release-notes/` | 构建、检查、发布脚本和版本说明 |

Electron 主进程运行 Pi SDK，通过 SEP 网关发起模型请求。React 渲染进程通过 preload 暴露的接口调用主进程。凭据使用系统安全存储，本机工具受客户端权限策略约束。

## 测试与构建

```sh
npm run typecheck
npm run lint
npm run check:boundaries
npm run test:renderer
npm run test:tasks
npm run build
```

修改并发或任务生命周期时补跑 `npm run test:invariants`。修改主进程入口、Pi 集成或启动加载流程时，按 [协作规范](AGENTS.md) 运行 `poc:01` 至 `poc:04`，覆盖 SDK 导入、令牌注入、异步工具审批和失败传播。

## 打包与发布

`npm run build` 生成 Electron 应用构建产物。`npm run package` 使用 stable 配置尝试生成本地 Windows 和 macOS 安装包，输出到 `dist/local/stable`。正式发布由客户端工作流按标签或手动触发。手动运行时，`publish=false` 可生成并验证候选产物。发布步骤和平台依赖见 [客户端 CI 发布](docs/客户端CI发布.md)。

## 本地工具调试

### CAD 建模与查看器

在桌面客户端的「连接器」页连接 CAD 建模工具箱。生产客户端从 `https://sep.longdaoec.com/sep-client/stable/connector-assets/` 下载并校验 CAD 组件包，包内包含 uv、Python 3.13 和锁定版本的 cadgen 运行依赖，随后离线准备环境并验证 CAD 服务。下载过程显示进度，支持取消和失败重试，后续连接复用本地缓存。开发启动命令会预先生成本机目标的组件包。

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

### 在开发版验证原生脚本沙箱

不用打包。在 `CSEP` 目录运行以下命令。首次准备的目标须是仓库外尚不存在的绝对路径，之后直接复用。Windows 请使用普通用户的 PowerShell，不要以管理员身份运行；Electron 和 broker 都需要 Windows 中完整性级别。

```powershell
$env:SEP_NATIVE_SCRIPT_DEV_RESOURCES = Join-Path $env:LOCALAPPDATA 'CSEP-dev-native'
npm run dev:native:prepare -- "$env:SEP_NATIVE_SCRIPT_DEV_RESOURCES"
npm run dev
```

macOS arm64 和 x64 均使用以下命令。

```sh
export SEP_NATIVE_SCRIPT_DEV_RESOURCES="$HOME/Library/Caches/CSEP-dev-native"
npm run dev:native:prepare -- "$SEP_NATIVE_SCRIPT_DEV_RESOURCES"
npm run dev
```

彻底退出已运行的客户端后再启动。在无显式路径规则的工作区会话中，请员工用 `run_python` 执行 `print(__import__('sys').platform)`，并在启动终端确认 `script backend selected tool=run_python backend=native`。Windows 返回 `win32`，macOS 返回 `darwin`。未配置资源、资源校验失败或任务不符合原生权限规则时，支持的 Python 请求仍使用 WASI（日志 `backend=wasi`）；原生执行开始后不会改用 WASI 重跑。

## 相关文档

- [会话回归验证](docs/testing/conversation-regression-verification.md)
- [模型链路记录](docs/architecture/model-trace.md)
- [文档索引](docs/README.md)
- [版本说明](release-notes/README.md)

提交使用 Conventional Commits，例如 `docs(readme): refresh client setup`。目录边界、IPC 约定和验证要求见 [协作规范](AGENTS.md)。
