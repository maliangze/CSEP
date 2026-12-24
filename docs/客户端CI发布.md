# 客户端 CI 发布

`.github/workflows/client-release.yml` 只负责 SEP 客户端下载源，不部署 SEP 前端、后端或 Docker 镜像。

钉钉、飞书、企业微信采用独立组件分发。`scripts/connector-assets.mjs` 在 afterPack 中按锁定版本准备原生程序、许可证及钉钉资料包，输出到构建目录的 `connector-assets/`；安装包只包含 `connector-dependencies.json` 清单，不携带这三个 CLI。开发启动仍使用本地 npm 开发依赖。

Windows x64、macOS x64/arm64 构建的组件随平台产物合并，发布前由 `verify-connector-assets.mjs` 核对九个归档的大小及 SHA-256。上传脚本先将组件发布到 stable 下的 `connector-assets/`，校验后才发布客户端更新清单。组件文件名包含内容哈希，旧组件需要长期保留供旧客户端首次使用；不要随客户端版本目录一起清理。手动发布也必须带上完整 `connector-assets/` 和 upload-plan 中的组件清单。

客户端第一次连接时只下载对应连接器组件，验证归档及各文件后写入用户目录的 `connector-runtime/<id>/<归档哈希>/`。列表查询和任务工具发现不下载；已有授权但缓存缺失时，在首次调用资料、契约或命令前补齐。下载支持进度、取消及重试，失败不执行命令。下载由 Electron 网络栈使用系统网络配置，不携带平台登录凭据。腾讯会议和 QQ 邮箱继续使用内置实现。Mac 本地包组件采用 ad hoc 签名，正式签名包的组件另行 Developer ID 签名和公证；Windows 正式签名包组件使用现有打包签名器。各系统真实下载、执行及公证仍需在发布验收中验证。

### 原生脚本沙箱与安装验收

**正式完全访问**：桌面对话和普通工作编排复用本次有效的完全访问策略，编排还须有本次确认；只读、逐次写入确认、显式路径规则和无人值守任务不能借用交互授权。定时任务单独核对计划、成员、执行批次、平台标记及持久授权。禁止自动把旧任务转为直写。两端都不需要额外选择目录或提权。

完全访问按系统账户权限操作普通文件，不承诺隔离该账户可读写的客户端资料或其他成员目录。客户端仍核对任务归属、登录会话及交付权限。Mac 保留 Seatbelt、系统隐私权限、进程限制与运行资源、暂存和占用记录的写入限制；Windows 保留普通令牌检查和 Job 限制。直写立即生效，取消和超时不撤销原件修改。原生失败或停止不明不得改用 WASI 重跑。工作区仍使用暂存交付，不具备完全访问的写入能力。

Windows 和 macOS 原生 Python、PowerShell 可以主动连接公网、内网和本机服务。客户端不注入脚本网络代理，不逐次审批连接，定时任务同样适用。实际可达性取决于系统和企业网络策略。文件写入权限、进程限制及其他工具审批独立生效；沙箱不防止脚本通过网络发送已读数据。此规则不改变 WASI 的能力。

排查 Mac 原生执行故障时，先在目标分支单独运行 `mac-native-python-check.yml`，不生成安装包。它仍使用两台 Mac runner。`client-release.yml` 复用同一检查，只有两种架构都通过才启动 Windows 与 Mac 打包，打包后仍从 `.app` 取资源复测。先看失败用例对应的退出码和信号，再看定时任务汇总状态。若预检失败、跳过或取消，不要重跑完整打包。

`npm run package` / `npm run package:local:stable` 按本机平台构建。Windows x64、macOS 分机准备，不再从一台机器跨平台打两个系统的包。标准包构建会清理开发与内部候选开关；安装后的资源来自应用自身，不能要求用户配置开发目录。开发资源、未安装的包体、安装后运行和完整对话交付是四类不同证据。

Windows 发布前配置一次性、干净的 Windows x64 桌面验收机，标签 `self-hosted`、`Windows`、`X64`、`sep-disposable-desktop`。使用普通用户交互式桌面、全新用户资料、PowerShell 7 和系统 Windows PowerShell，不使用服务会话、管理员会话或日常办公机。限制可用仓库与受信任的发布引用，配置 `sep-native-validation` 环境审批，每次验收后由基础设施销毁虚拟机，不复用安装和登录状态。准备完成后将仓库变量 `SEP_WINDOWS_NATIVE_DESKTOP` 设为 `enabled`。未启用时标签发布及手动 `publish=true` 在预检失败；`publish=false` 可只生成候选，不代表安装验收完成。

`build-win` 生成 `sep-native-windows-receipt`，独立保存安装程序、客户端 EXE、`app.asar` 和资源摘要，不随下载文件发布。`verify-win-native` 校验同轮 NSIS 后在一次性桌面安装，使用 `scripts/verify-installed-native-scripts.mjs` 比对安装目录与回执，加载安装后的 broker 和 Python、系统 PowerShell，检查中文名文件字节、失败不交付、主动取消、超时及定时交付一次，再单独检查正式客户端首次启动窗口。汇总时复核 NSIS SHA-256。此处脚本测试由同一提交的 Node 测试驱动，不代表在已登录的 Electron 会话中通过了审批、实际对话、升级或回退；这些仍须同包验收。不要用 WASI、替换资源、提升权限或关闭执行策略解决失败。

若 Windows 报 `NativeScriptHostIntegrity`，分开核对启动会话和安装目录中的 broker，不能仅凭父进程判断。若出现 PowerShell `AuthorizationManager`，保留非交互限制，在干净桌面核对脚本来源确认和企业策略，禁止自动重跑。Windows 安装后检查还要验证两个解释器不能删除另一运行任务的暂存文件。

**Windows 完全访问异常中断后的离线核对（仅运维）**：先确认发生中断的账户和准确的客户端本机资料根目录（不是安装目录或任务目录）。检查实际文件和外部操作，退出所有客户端实例，重启 Windows 后用原普通桌面账户操作，不提权，也不要重新启动客户端。通过受信任的项目脚本执行 `./scripts/review-windows-direct-script.ps1 -UserDataDir '<资料根目录绝对路径>'`，默认只读。核对返回的 `run` 与事故记录一致、`priorBoot` 为真且已人工确认副作用后，才可在同一命令追加 `-ReviewedRun '<完整的32位运行编号>'` 归档这一次占用记录。归档不代表操作成功或已撤销，不改变未知作业状态、不删除暂存、不重跑。不能确认编号、时间或目录、记录损坏、已存在归档或互斥占用时停止操作，保留现场人工排查，禁止直接删除或修改记录。时间和文件检查用于避免误操作，不是防篡改证明。

macOS 两种架构按各自宿主验证，`check-mac-native-results.mjs` 要求三十九项指定用例逐项通过且零跳过。两项完全访问检查使用已校验的正式后端，在不选择目录的情况下跨目录修改原件，验证禁止子进程、不得改写暂存输入和占用记录、只交付一次。四项后台交接检查覆盖工作区和完全访问，缩短前台等待时间，验证原对话结束后同一个脚本继续运行、只交付一次并清理，不能替代正式版长时验收。解压取消检查要求系统 `tar` 关闭后才允许清理。两项定时预算检查要求解释器解压后剩余时间不足时拒绝启动、不收取结果并清理暂存。两项并发检查要求 Python 和 PowerShell 互换角色，在另一任务运行期间不能在其输入、输出和嵌套临时目录新建文件或覆盖、改名、删除样本，自身仍可交付。另两项验证解释器直连本机回环服务，不能替代公网域名解析、HTTPS 和企业内网的实机验收。

**保留的单目录验收路径（暂停扩展）**：以下十九项、选择器和资料根快照检查仅描述独立验收路径，不是正式完全访问的前置条件。一项验证只读目录在授权及启动前均被拒绝且不修改原件；两个引擎各自验证对话原件直写与私有文件读写保护、编排节点主动取消、撤销授权、登出、同名根目录替换、运行中失去目录写权限、其他资料根的成员在运行中把归档改到直写范围和超时，另有双引擎定时执行与恢复、同次开机跨资料根互斥各一项。对话测试同时为三个入口指定互不重叠的目录，验证脚本不能读写另外两个入口的原件。宿主在打开系统选择框或异步检查目录前绑定登录会话和本次入口，每个入口只在内存中保留一份有效或正在检查的目录授权。同入口重新授权时立即取消旧授权，取消选择或检查失败均不恢复旧目录，先前回调不能继承新授权。入口撤销只影响该入口；登出、切换成员或重新载入登录会话则取消原会话全部直写，旧回调不能复用。确认解释器退出后才能清理暂存及占用记录。原件修改立即生效，中断不回滚，未完成的暂存成果不得发布。

**Mac 独立目录选择验收（无需打包）**：使用普通账户，在安装好依赖的客户端源码根运行 `./node_modules/.bin/electron scripts/check-mac-direct-picker.cjs "/仓库外已有的验收目录绝对路径"`，将参数替换为实际路径。工具新建独立资料、登记、资源和样例目录，不启动正式客户端。操作入口位于屏幕顶部的系统菜单栏，没有工作台窗口。

1. 分别从对话、工作编排、定时任务菜单选择本次 samples 下的 A、B、C，核对菜单各自显示的目录和定时任务的无人值守提示。
2. 撤销工作编排，确认只有它变为未授权。重新授权后再打开选择框并取消，确认旧授权不恢复；选择 samples 父目录也应拒绝。
3. 退出后再次启动，三个入口都应未授权。分别在浅色、深色主题验证菜单键盘导航与 Esc 取消。此工具不执行脚本，不能替代双架构解释器、系统隐私权限与签名安装包验收。

Mac 客户端初始化时在当前系统账户的 `~/Library/Application Support/CSEP-Direct-v1/profiles-v1` 中独占登记当前客户端资料根，目录权限 0700、记录权限 0600。每份记录仅含版本、规范路径和绑定摘要，不记录企业、成员、任务或凭据。登记失败只写通用警告，不阻断普通启动。直写授权必须绑定包含当前资料根的完整登记快照，单条记录最多 8 KiB。新增、移除、替换登记使旧快照失效；新授权也不得跳过损坏、不可达或身份不符的记录。保留现场，禁止通过手删记录放行。登记表不能证明旧客户端、尚未启动的资料根或已丢失的历史登记全部在内，也不能抵御同一账户恶意改写。

测试只操作宿主新建、与应用资料及资源分离的目录，使用隔离账户登记表。授权时绑定应用资源目录的规范路径和身份，直写范围不得与其相交。授权、启动、运行中和成功退出后均检查资料范围、资源目录身份及宿主对直写根的读、写和遍历权限，不创建写入探针。此检查不能证明单文件 ACL、系统隐私权限（TCC）或 Seatbelt 允许实际操作。启动前、运行中和成功退出后复核当前成员、登录会话、暂存归属、两层占用记录和登记快照，按输入树上限检查直写目录身份及链接（256 项、16 层、64 MiB）。每次只读检查最多 8 个已登记资料根，共计最多 128 个企业和成员层目录项、4 MiB 配置及备份。检查统一存储布局、历史归档、旧工作区、媒体临时目录和附件索引，遇到重叠、损坏、超限或资料根被替换均拒绝。未记录的历史位置不在覆盖范围内。

运行中每 250 毫秒尝试一次，上次检查未完成时不重叠执行，到期后只保留一次待补检查。退出或取消后不补查，成功退出仍单独复核。发现范围变化或无法复核时请求停止并拒绝交付；停止未知时保留现场。抽查可能漏掉两次检查之间的短暂替换，不能阻止已经发生的读写，不可用于整个账户。普通开发版与正式版均不注入该授权。禁止通过提权、取消 Seatbelt 或绕过系统隐私权限完成验收。

**macOS 直写异常中断后的离线核对（仅运维）**：宿主按系统账户定位 `~/Library/Application Support/CSEP-Direct-v1`，同时保留资料根下的本次占用记录。实机测试使用隔离目录，不使用真实账户记录。无法获取 `kern.bootsessionuuid`、占用冲突或无法确认停止时，不允许自动接管。先检查原件和外部操作，退出所有实例，重启系统后用原普通账户在受信任客户端源码根运行 `node --import tsx scripts/review-mac-direct-script.ts '<资料根目录绝对路径>'`。默认只读；只有确认 `priorBoot` 为真、`run` 与事故记录完全一致且已人工核对副作用后，才可追加 `--reviewed-run '<32位小写运行编号>'`。`profileOnly` 表示只剩资料根记录，仍须通过重启及身份检查。归档保持结果未知，不删除暂存、不更改业务状态、不重跑。记录损坏、旧格式、目录被替换、已有归档或核对失败时保留现场，禁止手删。该流程防止误操作，不提供对同账户恶意修改的防篡改保证。独立预检不能替代真机跨重启验收。

macOS arm64 和 x64 正式客户端默认启用原生脚本后台交接，仍须通过对应引擎的资源与权限校验。开发客户端仍需指定绝对路径 `SEP_NATIVE_SCRIPT_DEV_RESOURCES` 和 `SEP_INTERNAL_SCRIPT_JOBS=1`。工作区和完全访问的桌面对话均可交接；不改变定时任务、工作编排、独立目录授权和显式路径规则。后台交接后，原对话结束不会中断脚本，登出或切换成员会取消。`started` 表示系统已创建沙箱启动器进程，不等价于脚本进入用户代码；交付必须另外验证输出。

同一客户端进程内按次排队准备 macOS 原生解释器，启动后可并行。准备含排队最多等待 60 秒（解压另限 30 秒，定时任务另保留收尾时间），取消或超时仍须等待已发起的文件操作和解压进程结束。只对已锁定摘要的单成员 gzip 归档按压缩大小、展开估值、64 MiB 余量和 128 MiB 工作区检查可用空间，不是系统硬配额。更换资源时复核归档格式、实际展开体积和峰值。按架构与引擎采集 `mac-script-broker` 各阶段耗时，`execute` 包括启动和运行，不能单独当作启动耗时。

官网 Windows x64 构建仍运行 `npm run package:ci:stable:win`；命令经 `scripts/stable-native-script-build.mjs win` 下载并校验锁定版本的 Python 嵌入式发行包、编译 Windows 脚本 broker，在系统临时目录生成资源及 SHA-256 清单。清单随主进程构建写入 `app.asar`；`afterPack` 将匹配的资源复制到 `resources/native-chat-sandbox/` 并核验完整目录，`afterSign` 再核验一次。正式签名版 `npm run package:stable` 使用相同资源准备和检查逻辑，但仍先执行发布预检，并保留现有签名、签名验收、更新清单验签、校验和及版本说明步骤；本接入不触发发布或自动更新策略变化。

macOS 的 Apple 芯片和 Intel 安装包都随包分发原生 Python、PowerShell 7 与 WASI，无需试验开关。macOS 15 及以上，引擎资源校验通过后，工作区暂存和已批准完全访问的桌面对话、普通工作编排优先选择原生 Python 和 PowerShell。当前读写器区分 `mac-staged-v1`（仅工作区）和 `mac-direct-v1`（仅明确授权的无人值守完全访问），正式客户端不为新定时任务签发这两个标记，也不自动迁移旧任务。读到直写标记但宿主不支持时阻止启动，不借用其他平台或暂存授权。开放前必须验证最低回退版本能读取混合快照，并完成定时授权、撤销和双架构验收。macOS 12–14 保留原有的 Python 路径，不注册 PowerShell。显式路径规则不走原生脚本沙箱，符合既有条件的 Python 请求仍可使用 WASI。原生执行一旦选中，失败不会回退重跑。打包、签名后及运行前校验锁定归档。发布 CI 在产物上传前从实际包体分别测试 WASI 和两个原生解释器，独立的 `mac-native-python-check.yml` 可在两个架构上验证内核隔离。

Windows x64 正式原生资源不包含验收专用 Python 扩展包；没有嵌入正式资源清单的 Windows 构建继续使用原有运行路径。普通聊天、定时任务及文件审批由客户端权限策略决定，不在构建步骤中额外授权。

**Windows 独立并发复验**：使用专用普通用户桌面，将 `TEMP`、`TMP` 指向独立验收目录，`SEP_WINDOWS_NATIVE_SCRIPT_TEST_RESOURCES` 指向本次准备且带匹配清单的开发资源，设置 `SEP_WINDOWS_SCRIPT_MUTEX_TEST=1`，在仓库根目录执行 `node --import tsx --test --test-name-pattern="Windows full-local brokers" electron/runtime/windows-script-broker.test.ts`。必须首次 PowerShell 写出启动标记，两个引擎的完全访问竞争均被拒绝，独立暂存 Python 正常，取消后完全访问 Python 再次正常。启动前拒绝、跳过或状态未知均不算通过。这项检查不代替安装包验收。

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
