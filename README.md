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

### 标准包原生脚本验收

`npm run package` 仅构建当前宿主的平台包，Windows x64 和 macOS 分机打包。标准包使用包内资源，不读取开发目录；Windows PowerShell 来自系统。安装后验收机、同包摘要校验及发布前置条件见[客户端 CI 发布](docs/客户端CI发布.md#原生脚本沙箱与安装验收)。开发资源测试不能替代安装包验证。

### 在开发版验证原生脚本沙箱

不用打包。在 `CSEP` 目录运行以下命令。首次准备的目标须是仓库外尚不存在的绝对路径，之后直接复用。Windows 请使用普通用户的 PowerShell，不要以管理员身份运行；Electron 和 broker 都需要 Windows 中完整性级别。

```powershell
$env:SEP_NATIVE_SCRIPT_DEV_RESOURCES = Join-Path $env:LOCALAPPDATA 'CSEP-dev-native'
npm run dev:native:prepare -- "$env:SEP_NATIVE_SCRIPT_DEV_RESOURCES"
npm run dev
```

macOS arm64 和 x64 均使用以下命令。

```sh
export SEP_NATIVE_SCRIPT_DEV_RESOURCES="$HOME/Library/Caches/CSEP-dev-native-scripts"
npm run dev:native:prepare -- "$SEP_NATIVE_SCRIPT_DEV_RESOURCES"
npm run dev
```

显式设置 `SEP_NATIVE_SCRIPT_DEV_RESOURCES` 后，开发版在系统应用数据目录使用独立的 `CSEP-Native-Development` 用户资料，首次需重新登录，定时任务和会话不与正式版共用。正式包忽略该变量。Windows 开发版资源通过验证后，按正式版相同的定时权限规则运行；Mac 在回退演练通过前不为新定时任务签发原生标记。

彻底退出已运行的客户端后再启动。在无显式路径规则的工作区会话中，请员工用 `run_python` 执行 `print(__import__('sys').platform)`，并在启动终端确认 `script backend selected tool=run_python backend=native`。Windows 返回 `win32`，macOS 返回 `darwin`。未配置资源、资源校验失败或任务不符合原生权限规则时，支持的 Python 请求仍使用 WASI（日志 `backend=wasi`）；原生执行开始后不会改用 WASI 重跑。

同一会话中，请员工用 `run_powershell` 执行 `$PSVersionTable.PSVersion.ToString()`，并确认日志包含 `tool=run_powershell backend=native`。macOS 15 及以上使用随应用分发的 PowerShell 7，不需要系统安装 `pwsh`；只准备过原生 Python 的开发机需换一个尚不存在的绝对路径重新准备。macOS 12–14 保留原有 Python 支持，不注册 `run_powershell`。

## 相关文档

- [会话回归验证](docs/testing/conversation-regression-verification.md)
- [模型链路记录](docs/architecture/model-trace.md)
- [文档索引](docs/README.md)
- [版本说明](release-notes/README.md)

提交使用 Conventional Commits，例如 `docs(readme): refresh client setup`。目录边界、IPC 约定和验证要求见 [协作规范](AGENTS.md)。
