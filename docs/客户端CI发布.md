# 客户端 CI 发布

`.github/workflows/client-release.yml` 只负责 SEP 客户端下载源，不部署 SEP 前端、后端或 Docker 镜像。

钉钉、飞书、企业微信采用独立组件分发。`scripts/connector-assets.mjs` 在 afterPack 中按锁定版本准备原生程序、许可证及钉钉资料包，输出到构建目录的 `connector-assets/`；安装包只包含 `connector-dependencies.json` 清单，不携带这三个 CLI。开发启动仍使用本地 npm 开发依赖。

Windows x64、macOS x64/arm64 构建的组件随平台产物合并，发布前由 `verify-connector-assets.mjs` 核对九个归档的大小及 SHA-256。上传脚本先将组件发布到 stable 下的 `connector-assets/`，校验后才发布客户端更新清单。组件文件名包含内容哈希，旧组件需要长期保留供旧客户端首次使用；不要随客户端版本目录一起清理。手动发布也必须带上完整 `connector-assets/` 和 upload-plan 中的组件清单。

客户端第一次连接时只下载对应连接器组件，验证归档及各文件后写入用户目录的 `connector-runtime/<id>/<归档哈希>/`。列表查询和任务工具发现不下载；已有授权但缓存缺失时，在首次调用资料、契约或命令前补齐。下载支持进度、取消及重试，失败不执行命令。下载由 Electron 网络栈使用系统网络配置，不携带平台登录凭据。腾讯会议和 QQ 邮箱继续使用内置实现。Mac 本地包组件采用 ad hoc 签名，正式签名包的组件另行 Developer ID 签名和公证；Windows 正式签名包组件使用现有打包签名器。各系统真实下载、执行及公证仍需在发布验收中验证。

### 原生脚本沙箱与安装验收

排查 Mac 原生执行故障时，先在目标分支单独运行 `mac-native-python-check.yml`，不生成安装包。它仍使用两台 Mac runner。`client-release.yml` 复用同一检查，只有两种架构都通过才启动 Windows 与 Mac 打包，打包后仍从 `.app` 取资源复测。先看失败用例对应的退出码和信号，再看定时任务汇总状态。若预检失败、跳过或取消，不要重跑完整打包。

`npm run package` / `npm run package:local:stable` 按本机平台构建。Windows x64、macOS 分机准备，不再从一台机器跨平台打两个系统的包。标准包构建会清理开发与内部候选开关；安装后的资源来自应用自身，不能要求用户配置开发目录。开发资源、未安装的包体、安装后运行和完整对话交付是四类不同证据。

Windows 发布前配置一次性、干净的 Windows x64 桌面验收机，标签 `self-hosted`、`Windows`、`X64`、`sep-disposable-desktop`。使用普通用户交互式桌面、全新用户资料、PowerShell 7 和系统 Windows PowerShell，不使用服务会话、管理员会话或日常办公机。限制可用仓库与受信任的发布引用，配置 `sep-native-validation` 环境审批，每次验收后由基础设施销毁虚拟机，不复用安装和登录状态。准备完成后将仓库变量 `SEP_WINDOWS_NATIVE_DESKTOP` 设为 `enabled`。未启用时标签发布及手动 `publish=true` 在预检失败；`publish=false` 可只生成候选，不代表安装验收完成。

`build-win` 生成 `sep-native-windows-receipt`，独立保存安装程序、客户端 EXE、`app.asar` 和资源摘要，不随下载文件发布。`verify-win-native` 校验同轮 NSIS 后在一次性桌面安装，使用 `scripts/verify-installed-native-scripts.mjs` 比对安装目录与回执，加载安装后的 broker 和 Python、系统 PowerShell，检查中文名文件字节、失败不交付、主动取消、超时及定时交付一次，再单独检查正式客户端首次启动窗口。汇总时复核 NSIS SHA-256。此处脚本测试由同一提交的 Node 测试驱动，不代表在已登录的 Electron 会话中通过了审批、实际对话、升级或回退；这些仍须同包验收。不要用 WASI、替换资源、提升权限或关闭执行策略解决失败。

若 Windows 报 `NativeScriptHostIntegrity`，分开核对启动会话和安装目录中的 broker，不能仅凭父进程判断。若出现 PowerShell `AuthorizationManager`，保留非交互限制，在干净桌面核对脚本来源确认和企业策略，禁止自动重跑。macOS 两种架构按各自宿主跑真实解释器，`check-mac-native-results.mjs` 要求七项指定用例逐项通过且零跳过。

官网 Windows x64 构建仍运行 `npm run package:ci:stable:win`；命令经 `scripts/stable-native-script-build.mjs win` 下载并校验锁定版本的 Python 嵌入式发行包、编译 Windows 脚本 broker，在系统临时目录生成资源及 SHA-256 清单。清单随主进程构建写入 `app.asar`；`afterPack` 将匹配的资源复制到 `resources/native-chat-sandbox/` 并核验完整目录，`afterSign` 再核验一次。正式签名版 `npm run package:stable` 使用相同资源准备和检查逻辑，但仍先执行发布预检，并保留现有签名、签名验收、更新清单验签、校验和及版本说明步骤；本接入不触发发布或自动更新策略变化。

macOS 的 Apple 芯片和 Intel 安装包都随包分发原生 Python、PowerShell 7 与 WASI，无需试验开关。macOS 15 及以上，符合准入规则的工作区暂存型对话可优先选择原生 Python 和 PowerShell。兼容版能读取 `mac-staged-v1`，但在最低回退版本通过演练前，不为新定时任务签发该标记，不自动迁移旧任务。CI 的定时夹具使用隔离的合成授权，不能视为已开放新建入口。macOS 12–14 保留原有的 Python 路径，不注册 PowerShell。完全访问和显式路径规则不走 macOS 原生脚本沙箱，符合既有条件的 Python 请求仍可使用 WASI。原生执行一旦选中，失败不会回退重跑。打包、签名后及运行前校验锁定归档。发布 CI 在产物上传前从实际包体分别测试 WASI 和两个原生解释器，独立的 `mac-native-python-check.yml` 可在两个架构上验证内核隔离。

Windows x64 正式原生资源不包含验收专用 Python 扩展包；没有嵌入正式资源清单的 Windows 构建继续使用原有运行路径。普通聊天、定时任务及文件审批由客户端权限策略决定，不在构建步骤中额外授权。

触发方式：

- 推送与 `package.json` 版本一致的 `v<version>` 或 `client-v<version>` 标签：构建、校验并进入生产发布环境。推荐使用 `v<version>`，例如 `v0.5.1`。
- GitHub Actions 手动运行：`publish=false` 时只构建和汇总包；`publish=true` 时进入生产发布环境。
- `transfer` 默认选择 `server-pull`（服务器主动下载）；只有手动选择 `ssh` 才使用原来的 SSH/rsync 上传。推送版本标签时也默认使用 `server-pull`。

流水线在 macOS runner 构建 macOS ARM64/x64 DMG 与 ZIP，在 Windows runner 构建 Windows x64 NSIS EXE；Ubuntu runner 汇总并强制校验 10 个安装包及 blockmap。打包平台、缓存与完整性检查保持不变。

### Windows 微信分享组件

Windows x64 默认随包提供微信分享组件，无需配置 MSIX 路径。Windows x64 发布流水线使用 `npm run package:ci:stable:win` 构建；macOS 沿用原生分享扩展，不下载 Windows SDK。

Windows x64 的 `afterPack` 从 NuGet 获取锁定版本的 Microsoft.Windows.SDK.BuildTools 和 Contracts，核对大小及 SHA-256 后，用系统 .NET Framework 编译器和 MakeAppx 从 `scripts/windows-share-target/` 生成未签名 MSIX。SDK 与中间文件不随包分发。构建或校验失败会终止打包。Windows CI 上传前执行 `node scripts/windows-share-assets.mjs --verify <resources 绝对路径>`，复核 `win-unpacked/resources/windows-share-target/` 中的包身份、签名状态、版本和未签名包摘要。

默认采用本机临时签名。需要替换自动构建时，以下两个环境变量只能指定一个：

- 未签名包覆盖：设置 `SEP_WINDOWS_SHARE_TARGET_UNSIGNED_MSIX` 为来自受控构建的未签名 MSIX 绝对路径。与默认构建一样，随包只复制候选 MSIX、版本和 SHA-256 校验值，不能直接安装未签名候选。用户在「设置 → 微信分享」明确确认后才下载锁定的 Jsign 和 Azul Zulu JRE（合计约 46 MB，版本及 SHA-256 在客户端代码中），只签候选组件，不安装 Java，不上传私钥。临时的 14 天自签证书私钥和签名工具用完即清理；临时签名包和公钥等待手动确认证书，超时、取消或安装后清理。
- 预签名：设置 `SEP_WINDOWS_SHARE_TARGET_DIR` 为存放 `YuanjiAI.ShareTarget.msix` 和可选 `YuanjiAI.ShareTarget.cer` 的绝对目录。MSIX 须单独签名；客户端 EXE 签名不代替此步骤。自签包须随附匹配的 DER 公钥，不得随包提供私钥。当前身份与 `scripts/windows-share-target/AppxManifest.xml` 一致；正式签名若使用不同的 Publisher，须同步调整安装与卸载的身份校验并验证迁移。

NSIS 安装时只复制资源；用户登录后从设置明确确认才安装或更新。自签证书须由用户通过 Windows 证书向导，经管理员确认加入「本地计算机 → 受信任的人」，不要加入根证书存储。客户端不自行添加或删除证书；用户已经手动加入的信任不会因取消启用或关闭入口而撤销，管理员可按指纹移除。「关闭入口」只移除分享组件；覆盖升级保留入口，常规当前用户卸载尝试清理指向本安装路径的分享协议及其包。不启用分享或下载、信任失败，不影响主客户端其他功能。首次分发前须在无旧组件的 Windows x64 机器验收安装、升级、卸载及真实微信点击分享。

### 本地音视频组件

Windows x64、macOS Intel 与 Apple Silicon 安装包内置 FFmpeg 和 FFprobe，不要求用户安装 Python、Homebrew 或系统 FFmpeg。发布流程按 `resources/local-media/source.json` 固定 FFmpeg 和 MP3 编码库 LAME 的源码及校验值，安装包随附对应源码、许可证及构建脚本。macOS 使用系统 VideoToolbox 编码 H.264，在两个架构的 runner 上分别构建，并在签名后检查应用内可执行文件的架构、签名及媒体处理结果。Windows 发布也使用随包二进制测试；两端均覆盖批量转码、体积上限、抽帧、网格、GIF 和三种音频导出。

媒体专项测试还覆盖片头片尾、Logo 水印、静音画中画、变速与定格、原声降噪、响度测量、自动压低配乐，以及静音和场景候选点检测。候选点只供确认，不直接生成剪辑；降噪和压低配乐使用原声音频信号，不使用语音识别模型。

本地字幕复用安装包内的 SenseVoice 模型，无需额外下载或安装 Python。它读取单个会话附件的第一条音轨（最长 60 分钟），经授权后将可编辑的 UTF-8 SRT 保存到对话成果目录，不烧录、不上传、不修改原素材。自动识别的文字和时间需要复核。发布验收时请用一段跨过 20 秒识别窗口、含停顿的语音素材，另测无音轨、取消及临时目录清理。

本地打包 macOS 时，先在对应架构的 Mac 上运行 `bash scripts/build-local-media-mac.sh x64` 或 `bash scripts/build-local-media-mac.sh arm64`，再运行打包命令。首次验收请使用 DMG 安装后从客户端运行一次带中文路径的本地剪辑，并检查外接盘作为临时目录时的空间提示和取消清理。

### OpenMotion 已移除

Windows x64、macOS Intel 和 macOS Apple Silicon 安装包不包含 OpenMotion 动效运行资源及其专用浏览器。发布流程无需为它配置仓库变量或下载资源，并在汇总前检查安装包资源目录没有 `openmotion`。客户端不提供 OpenMotion 动效；常规 FFmpeg、本地语音识别和云端生视频流程不变。

### Windows 随包 Bash

Windows x64 安装包在 `resources/bash-runtime/` 放置精简的 MSYS2 Bash 和常用文本、文件命令（含 `grep`、`sed`、`awk`、`find`，不含 Git、WSL 或包管理器）。客户端工具通过绝对路径优先使用这一份 Bash，仅为其子进程调整 `PATH`，不改系统配置或工具授权；开发环境没有随包目录时查找本机 Bash，但不使用 Windows 自带的 WSL 启动器。macOS/Linux 不打包该目录。

打包钩子按 `resources/bash-runtime/packages.json` 锁定版本及 SHA-256，从 MSYS2 下载并仅提取白名单。在 Windows 构建机上，随后用限制后的 `PATH` 运行各命令；跨平台构建 Windows 安装包时需要支持 Zstandard 的系统 `tar`，只检查资源与体积。离线构建可以用 `SEP_BASH_ARCHIVE_DIR` 指向已准备好的同版本 `.pkg.tar.zst` 文件目录，仍须通过哈希校验。LZMA 压缩负载上限为 15,000,000 字节；这个校验不代替首次发布前同配置 NSIS 有/无 Bash 的实际差值测量。

安装包内 `THIRD-PARTY-NOTICES.txt` 提供每个已锁定版本的 MSYS2 对应源码归档地址，许可证随运行时分发。Windows 发布作业会检查上游源码仍可获取；发布方应持续核对已发布版本所指向的对应源码，必要时为旧版提供可公开访问的镜像，不应只保留二进制。首次发布前，在未安装 Git 和 WSL 的 Windows x64 上从客户端对话触发并批准 Bash，核对基本管道、中文路径与失败退出码。

### 默认发布路径：服务器主动下载

1. Actions 合并三平台文件、合并 macOS 清单、校验安装包和九个连接器组件，并生成带版本说明的更新清单和官网使用的 `client-release.json`。JSON 的版本、三个平台安装包名称及地址必须与同一发布计划一致，不复用旧版网站数据；最低系统要求和平台标签沿用官网契约。
2. `server-pull-release.mjs --prepare` 将已验证的文件整理为单独的 GitHub Artifact，不再次压缩安装包；产物名称包含本次运行 ID 和重试次数。
3. 发布 job 以自身的临时 `github.token` 获取该产物的信息及临时下载地址，校验产物所属运行、提交、大小及 GitHub SHA256。只有该 job 增加 `actions: read`，无需新增长期 GitHub Token Secret。
4. SSH 只传递小型脚本及发布指令。服务器用 Python 3 标准库和 curl 下载产物，支持断点续传；单次最多下载 300 秒，最多四次，重试时重新获取临时地址。GitHub Token 不发送到服务器，临时地址只经 stdin 传递，不打印、不写入磁盘。
5. 服务器校验整个归档的 SHA256，限制 ZIP 路径、条目类型、文件数量和大小，再校验版本身份及每个文件的大小和 SHA256。只接受本次发布的文件，拒绝符号链接、越界路径和缺失组件。
6. 先发布版本目录和内容寻址的连接器组件，保留旧入口文件；文件完整且公开地址可访问后，依次原子替换 `latest.yml`、`latest-mac.yml`、`client-release.json`。三个文件不是一次文件系统操作，切换失败会一起恢复之前的三个文件；首次发布前不存在的文件在回退时删除。
7. 服务器通过匿名公开 HTTPS 实际下载五个安装包并核验大小和 SHA512，下载九个连接器组件并核验大小和 SHA256，同时核对三个公开入口文件与本次准备内容完全一致；全部通过后才向 Actions 返回发布成功。失败或取消时恢复旧入口文件，已完整上传的版本文件保留供排查和重试。

额外的汇总下载产物只保留三天，减少重复占用 GitHub 存储；原始三平台产物仍按原配置保留十四天。临时下载地址过期会重新申请，但已被 GitHub 清理的产物无法继续下载。

服务器需要 Linux、Python 3.10+、curl 以及发布目录写入权限；预检会检查这些条件和剩余磁盘空间。当前下载服务器已具备这些条件，不需要依赖或重启业务 Docker 容器。

私有缓存默认保存在 `/www/sep/.sep-client-releases/<版本>-<运行ID>-<ArtifactID>/`，目录权限为 700。可通过 Environment Variable `SEP_RELEASE_WORK_ROOT` 调整到公开下载目录以外的专用路径；已有目录必须归 SSH 用户所有且权限为 700，脚本不会修改任意已有目录的权限。缓存包含续传数据、发布事务、旧清单备份及发布结果，不会清理历史客户端版本或历史连接器组件。已完成发布的私有下载归档需要按运维保留策略定期清理，清理前先确认没有运行中的发布及回退需要。

Actions 保持 SSH 连接并发送心跳，关闭连接或超过 45 秒没有心跳时服务器会在后续检查点取消操作；入口文件切换后取消会执行回退。强制杀进程、主机断电等不可恢复中断仍需根据私有事务和备份检查现场，不能将三个入口文件理解为跨文件原子事务。

### 手动备用：SSH 上传

在 Actions 中选择 Run workflow，设置 `publish=true`、`transfer=ssh`，即可使用原来的上传脚本。该方式不自动降级触发，避免默认下载失败后悄悄进入极慢的大文件上传。原有 Secrets、版本目录保护及更新清单最后发布规则保留。

备用上传同样要求三个入口文件齐全且版本一致。安装包发布后，先检查官网三个下载地址的 HTTP 状态和大小，再备份旧入口并逐个原子替换；替换后的公开内容必须与暂存文件完全一致，验证失败时回退三个文件。此步骤通过服务器 Python 3 标准库访问官方 HTTPS，不携带平台凭据，不重启业务服务。

官网只读取 `https://sep.longdaoec.com/sep-client/stable/client-release.json`，不会从 YML 推断下载地址。后续发布必须执行完整准备和发布流程，不能仅手动上传安装包及两份 YML。修补已发布版本的 JSON 不需要重新打包或重传安装包，但仍需核对线上 YML 的版本、目标安装包大小和哈希，并备份、原子替换和验证 JSON；普通全量发布会拒绝覆盖已有版本目录，不应用于这种补发。

Windows 的 `npm ci` 使用 CMD，并在安装进程中清除继承的 `PSModulePath`。钉钉 CLI 的安装脚本会经 Node/CMD 启动 `powershell.exe`；清除后由 Windows PowerShell 构造系统模块路径，避免误加载 PowerShell 7 的 Archive 模块导致 `Expand-Archive` 失败。依赖安装脚本仍正常执行。

语音模型在验证、Windows 和 macOS 构建任务中使用 GitHub Actions 缓存；OfficeCLI 在 Windows 和 macOS 构建任务中缓存对应平台的程序，macOS 同时包含 ARM64 和 x64。缓存键由操作系统和对应 `manifest.json` 的哈希组成，不随客户端版本变化，也不回退匹配旧版本缓存。各平台始终按同一提交中的清单固定组件版本，缓存不包含清单、源码配置或签名凭据。

恢复缓存后仍执行 `speech:prepare` 和 `office:prepare`，核验大小与哈希；OfficeCLI 还会恢复所需执行权限。首次运行、缓存未命中或文件校验失败时才从固定版本的来源下载；打包前后仍保留原有完整性校验。缓存位于 GitHub，不会写入生产下载服务器，缓存被清理后可以重新下载。

在 GitHub Environment `sep-download-production` 配置以下 Secrets：

- `SEP_UPLOAD_SSH_KEY_BASE64`：访问华为云下载服务器的私钥文件内容经 Base64 编码后的单行文本
- `SEP_UPLOAD_KNOWN_HOSTS`：服务器的固定 SSH host key，禁止关闭 host key 校验
- `SEP_UPLOAD_HOST`：默认 `121.37.128.126`
- `SEP_UPLOAD_USER`：默认 `root`
- `SEP_UPLOAD_ROOT`：默认 `/www/sep/downloads/sep-client/stable`
- `SEP_UPLOAD_PORT`：默认 `22`

将与服务器 `authorized_keys` 匹配的私钥文件做 Base64 编码后，完整保存为 `SEP_UPLOAD_SSH_KEY_BASE64`（macOS/Linux 可运行 `base64 < ~/.ssh/sep_deploy | tr -d '\n'`）。这样可以避免 GitHub Secret 对私钥多行换行的转换导致 OpenSSH 报 `error in libcrypto`。`SEP_UPLOAD_KNOWN_HOSTS` 必须包含 `SEP_UPLOAD_HOST` 对应的完整 host key 行。发布器会在一次运行中为 `ssh` 和 `rsync` 使用同一份临时 SSH 配置，强制使用该私钥并启用 host key 校验。

发布 job 使用 GitHub Environment 审批。版本目录已存在时会拒绝覆盖；更新清单发布失败时会恢复旧清单。工作流不会执行 SEP 容器重启、镜像拉取或前端部署。
