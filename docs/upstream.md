# 源码来源与跟进方式

cli-remote 的 Claude Code 适配和公共基础代码来自 [AkaraChen/cc-remote 0.2.1](https://github.com/AkaraChen/cc-remote/tree/95f5d792534bdbe20a57794645a95394b81adff2)，基线提交为 `95f5d792534bdbe20a57794645a95394b81adff2`。原作者的 MIT 版权和许可见 [LICENSE](../LICENSE)。本仓库包含维护和测试所需的移植源码。上游停更或不可访问时，可以继续在此修复、测试和发布。

| 原文件 | 本项目位置和主要差异 |
| --- | --- |
| `src/main.ts`、`platform.ts` | `src/main.ts`、`adapter.ts`、`platform.ts`、`claude/client.ts`、`claude/server.ts`。统一入口、按工作区隔离状态、检查会话归属。 |
| `src/ssh.ts`、`wire.ts` | 公共参数解析和协议在 `src/ssh.ts`、`wire.ts`。Claude 的探测、工作目录与会话上传在 `src/claude/ssh.ts`。Claude ACP 和 `doctor` 默认要求 `cli-remoted`，不自动回退到直连。 |
| `src/options.ts`、`proxy.ts`、`tools.ts`、`names.ts`、`sessions.ts`、`prompt.ts`、`mcp.ts` | `src/claude/`。保留原生工具、会话和审批行为。 |
| `src/bridge.ts`、`oauth.ts` | `src/mcp/`。两个后端共享本地 MCP 客户端和工具桥接。 |
| `src/channel.ts`、`daemon*.ts`、`spool.ts` | 同名公共模块。程序、控制套接字、服务单元、工作目录使用 cli-remote 名称。Codex 和 Grok 复用 `src/relay.ts`。 |
| `patches/` | 根目录维护 Claude 和 Codex 的 ACP 补丁，Bun 按锁定版本应用。 |
| `test/*.test.ts`、`test/e2e/` | `test/claude/` 和 `test/e2e/`，适配本项目路径和命令，两个后端共享模拟 ACP 客户端和 SSH 回环环境。 |

工作机项目指令由 `src/instructions.ts` 读取。Claude 在恢复时设置 SDK 的 `systemPrompt.snapshot: false`，避免旧快照覆盖本次工作机规则。升级 SDK 时用 `test/e2e/claude.test.ts` 核对新建和恢复后的实际系统提示词。Codex 保留原生加载，用 `test/e2e/codex.test.ts` 核对工作机标记只出现一次。Grok 和 DSH 的首轮传递及恢复去重见 `test/e2e/worker-acp.test.ts`。

Claude ACP 0.119.0 的 v1 补丁还处理限额、断线恢复和取消。顶层合成限额消息由本轮错误返回，保留重置时间和错误数据。工作机收到守护进程明确的实例缺失响应后，在下一次输入前复用上游 `replaceSessionQuery`，禁用历史缺失时创建空会话的回退。新输入等待回放时，取消只终止本会话尚未提交的请求。保持共享通道的回放和其他会话继续工作。升级时运行 `test/channel.test.ts` 和 `test/e2e/claude.test.ts`，检查限额去重、普通断线续跑、空闲及执行中重启、审批和离线取消、历史归属和请求次数。故障注入和长时间测试的运行方式见[可靠性报告](reliability-report.md)。

Claude ACP 的 v1、v2 在初始化时异步启动认证检查。连接释放时终止并等待所有还在运行的检查，包括重新协商前的检查。失败诊断只给出状态，避免输出参数或辅助程序的 stderr。升级时用 `test/claude/helper.test.ts` 验证两种协议、直接 SSH、daemon 探测和已启动的辅助进程。

Codex ACP 2.16.1 的 v1 补丁保留上游限额错误码和数据，省去相同的正文提示。工作机 `CODEX_PATH` 包装进程只向本地适配器发送 `cliRemote/reconnecting` 通知。新轮次等待传输回放完成或旧进程退出，随后交给官方适配器检查和恢复原线程。升级时运行 `test/e2e/codex.test.ts`，检查 429、执行环境、消息次数和历史上下文。候选版试装同时检查两份适配器补丁。

Grok 与 DSH 的会话恢复由本仓库维护。只有重新附着时明确返回 `gone / session not found` 才允许按原 ID 加载。每次替换连接都销毁旧工具路由，重新协商能力、校验目录、绑定工作机 MCP 并恢复配置。`test/e2e/worker-acp.test.ts` 覆盖限额去重、审批、重启和缺失历史。`test/e2e/dsh-review.test.ts` 使用真实 DSH 与模拟模型验证重启后的自动审批。

本轮在 Linux x64 上通过 210 项常规测试、98 项 Claude 专项、8 项 OpenSSH 回环端到端测试。临时签名独立版通过 23 项测试，另用同一构建单独通过双端角色、绑定与更新测试。模型响应由隔离服务模拟，Grok 使用模拟 ACP 进程。ARM64 仅交叉编译，未做真实双机和订阅限额验收。

## Paseo 插件

`paseo-plugin/` 与上表采用同一 [cc-remote 源码基线](https://github.com/AkaraChen/cc-remote/tree/95f5d792534bdbe20a57794645a95394b81adff2/paseo-plugin)。保留 MIT 声明、图标、Settings 界面、Command Center 入口、主机级配置和诊断逻辑。独立的 npm 锁文件固定开发依赖。部署不拉取 cc-remote 或其插件。

- SDK 从 `@getpaseo/plugin@0.10.3` 升至 `0.21.3`。使用 [命令式 ACP Provider](https://github.com/getpaseo/paseo/blob/main/docs/plugins.md#contribute-a-provider) 分别注册四个后端，SDK 负责启动子进程和传递会话目录。移除原插件的手写 ACP 流转接。
- 连接由 Paseo 复用。启动新项目进程前重新读取设置，现有会话保留原来的启动参数。升级 SDK 时验证启动参数是否仍按会话读取，保留四个后端的目录校验。
- 旧版 Linux 入口可能先解析参数再选择工作机已缓存的签名版本。Claude、Grok 和 DSH 的默认权限通过 Paseo 的 `session.open.config.mode` 应用。模型探测只标记上游实际提供的默认选项。升级 SDK 时核对新建、显式覆盖和导入。以官方 v0.1.10 入口、v0.1.11 工作机和中心机、Grok 2.0.21 以及 Paseo SDK 0.21.3 在 Linux x64 复现旧版拒绝启动，并验证修复后的模型列表、Auto 和 Manual 权限与真实回复。
- Paseo SDK 0.21.3 在[列举会话](https://github.com/getpaseo/paseo/blob/78ce8ef31e010c3aaa8045b946b644d2a57e6db1/packages/plugin/src/server/acp-internal/connection.ts#L472-L499)时将目录传给 ACP 请求，但没有传给启动进程。插件通过工作机 `sessions` 处理列表，按 SDK 的 `{version: 1, data: {sessionId}}` 返回原生句柄。恢复仍用 `runAcpProvider`。升级时核对句柄格式、`session.load` 回放、配置更新和[已导入会话过滤](https://github.com/getpaseo/paseo/blob/78ce8ef31e010c3aaa8045b946b644d2a57e6db1/packages/server/src/server/agent/import-sessions.ts#L126-L176)。`npm test` 验证离线列举、导入历史、模式切换和新会话默认值。
- 插件 1.1.7 的自适应连接检查使用 Paseo 的 `defineSubscription`、订阅清理回调和 React Native `AppState`。升级时用两个独立客户端验证共用同一工作机缓存、设置切换、全员后台暂停和前台恢复。
- 插件 1.1.6 通过 SDK 0.21.3 的 `addSidebarHeaderItem`、`openPopover` 和 `addScreen` 提供主机入口。新建工作区的预检由 `addComposerItem` 读取 `useComposer().agent.provider`，普通会话和其他 Provider 不显示。用隔离的 Paseo 0.21.3 Daemon、网页客户端和模拟工作机验证侧栏、管理页、手动诊断、设置和切换 Provider。窄屏测试使用浏览器，未做原生移动端验收。
- 插件 1.1.3 的 Provider 与 Usage 共用 `icons/` 下的 SVG。主图形取自 [Lobe Icons 的 Claude、OpenAI 和 Grok](https://github.com/lobehub/lobe-icons/tree/c71762f85b4eb965f369de91a1063cd5cebbd623/packages/static-svg/icons)，重新排版并添加远程角标。保留 [MIT 声明](../paseo-plugin/icons/LICENSE)。Paseo 0.21.3 使用缓存目录渲染菜单，连接面板按工作区、Agent 和后端展示实时 `session.config`，关闭连接后清除。
- CLI 0.1.7 在 Claude ACP 的 `buildModelConfigOption` 和 `withEffortInEffect` 中只为默认行补充标签。使用 SDK 的 `resolvedModel` 和 `getSettings().applied.effort`，两种 ACP 版本恢复默认时均重新读取。升级时核对 `test/claude/defaults.test.ts`，确保默认 ID 和清除显式档位的语义不变。以真实三家 CLI、Paseo SDK 和同机模拟 SSH 验证模型列表，另验证 Claude 切换强度后恢复默认。
- 插件 1.1.2 使用 Paseo 的 `on_demand` 模型缓存。缓存键区分后端、绑定、工作机版本、启动配置和目录。SDK 0.21.3 的 `perModelThinkingOptions` 在切换任一模型失败时会终止整个列表。插件通过独立的 SDK 连接发送 `session.open` 和 `session.configure`，读取每次确认的 `session.config`。不发送提示词，不复用交互会话。升级 SDK 时检查是否已支持跳过单个被拒绝的选项。
- 本机隔离的 Paseo Daemon 0.21.3 与三家真实后端通过模拟 SSH 验证了无目录模型列表、思考强度和重启缓存。另用 SDK 验证新会话预选及切换。测试不覆盖真实双机网络和手机界面。
- 控制面板和会话面板使用 SDK 的 `addWorkspacePanel` 与 `addAgentPanel`。项目诊断通过 `workspaces.ref(id).refresh()` 解析目录。升级时复核 `PASEO_AGENT_ID`、`PASEO_WORKSPACE_ID` 的传递以及订阅取消时子进程的退出。连接状态取自工作机传输层，不将厂商会话列表用作在线状态。
- 在隔离的 Paseo 0.21.3 Daemon 上使用模拟中心机验证 Agent 连接匹配、三家模拟额度、同步阶段、诊断失败隔离、日志和清理预览。在同一环境切换到锁定的 Codex 0.177.4 后，执行器认证通过。官方沙箱在回环网络设置处报 `RTM_NEWADDR`，插件和直接运行官方二进制的结果一致。窄屏和桌面宽度的交互测试使用浏览器与模拟 SDK 数据。额度通知使用模拟发送接口，未验收真机推送。
- 工作机通过 `status --json` 读取绑定，带 `--host` 时检查中心机身份。同步调用 `update --host`，只在工作机生效且不改写绑定。检查与同步使用可取消的 Paseo 订阅。
- 在插件目录运行 `npm ci`、`npm run typecheck`、`npm test`。测试使用真实 SDK 和模拟 ACP 进程，覆盖双项目隔离、保存配置、禁用后端、检查与同步。另以 Paseo CLI 和 Daemon 0.21.3、Linux x64 独立版、OpenSSH 回环和模拟模型验证两个后端的真实会话启动、状态和同步。通过 Paseo Web 验证设置保存、切换 Codex 传输、版本显示、沙箱报错和同步。未做手机或跨设备 UI 验收。

## 订阅额度

`src/usage/` 和 `paseo-plugin/server/usage.ts` 由本仓库维护。Claude Agent SDK 0.3.353 的用量方法仍为实验接口。升级时核对 `get_usage` 的 `skip_behaviors`、`rate_limits` 与模型周额度。Codex CLI 0.178.0 使用 App Server 的 `account/rateLimits/read`，按 `windowDurationMins` 识别周期。Paseo SDK 0.21.3 的 `registerUsageSource` 支持按后端注册，`fetch` 没有显式刷新参数。插件在成功读取后的缓存期内再次收到获取请求时，会要求中心机刷新。

`test/e2e/usage.test.ts` 使用模拟厂商 CLI，验证守护进程、缓存、失败隔离、只返回周额度和同时返回两个周期。另以隔离的未登录环境检查 Claude Code 2.1.340 和 Codex CLI 0.177.4 的返回，以真实 Paseo Daemon 和模拟额度验证 `paseo usage` 和刷新。另以真实 Claude 和 Codex 订阅验证双周期及单周额度，并使用 Paseo Daemon 验证三家用量展示。

## DeepSeek Harness

`src/dsh/balance.ts` 用一次性 DSH 插件调用 `ctx.deepseekAccount.getBalance`。升级时检查 [账号服务](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/account/deepseek-account/README.zh.md) 的客户端元数据、`value` 和 `bonusWallets`，并与官方 Web 金额格式核对。CLI 通过与 DSH Web 相同的 `big.js` 按币种求和。Paseo 0.21.3 的 `UsageBalance.unit` 不支持 CNY，人民币总额按 1:1 写入 `credits`，美元用 `usd`。均只提供 `remaining`，`shortLabel` 置空，分项用 `UsageReport.details`。升级时核对[手动固定和侧栏格式](https://github.com/getpaseo/paseo/blob/v0.21.3/packages/app/src/usage/pinned.ts)。真实账号通过回环 OpenSSH 验证了中心机查询、插件刷新、Paseo 协议和控制面板数据。

[官方 ACP](https://github.com/deepseek-ai/deepseek-harness/tree/master/packages/acp/acp) 使用 `deepseek-account`。工作机与 Grok 共用 `src/worker-acp/server.ts`。升级时核对插件名、合并配置、模型值中的账号标识和 `session/resume`，再按[验证记录](dsh.md)测试实际执行位置。Paseo 使用与其他后端同一来源的 [DeepSeek 图标](https://github.com/lobehub/lobe-icons/blob/c71762f85b4eb965f369de91a1063cd5cebbd623/packages/static-svg/icons/deepseek.svg)，保留 MIT 许可并添加 Remote 箭头。

DSH 0.3.0-rc.2 和 0.3.0-rc.4 通过 Cordis 插件挂载官方实验性审查。升级时核对 `permissionPresets`、`tools/pre-execute` 顺序、MCP 工具名和参数。用 `CLI_REMOTE_TEST_DSH=/absolute/path/to/dsh bun test test/e2e/dsh-review.test.ts` 运行真实 ACP 和本地模拟模型，指定的启动器需要在隔离 HOME 下可执行。已在 Linux x64 验证源码和编译版，并用真实 Paseo SDK、编译版和 DSH 在模拟 SSH 下验证检索、导入、文本回放及权限切换。

## Grok Build

`src/worker-acp/server.ts` 使用 `@agentclientprotocol/sdk@2.15.0` 的 AgentApp 和 ClientApp 对接官方 ACP。复用 `src/relay.ts`、`src/mcp/gateway.ts`、`src/sessions.ts` 和 `src/claude/tools.ts`。Paseo 复用命令式 Provider 和用量接口，Grok 额度来自 `grok usage --json`。支持范围及测试见 [Grok Build](grok.md#会话与升级)。

官方 Auto 通过 [Grok ACP](https://github.com/xai-org/grok-build/blob/main/crates/codegen/xai-grok-pager/docs/user-guide/15-agent-mode.md) 的 `_meta.autoMode` 启用，始终显式关闭 `yoloMode`。Grok 2.0.21 实测 `_x.ai/yolo_mode_changed` 通知无法可靠按客户端标识限定范围，因此一个 ACP 客户端同时打开多个 Grok 会话时，每个会话独立启动上游进程和中继。升级时核对 `permissionMode`、`toolUseId`、`toolInputTruncated` 和 `use_tool` 参数封装。ACP 没有单独返回分类器判定，工作机以实际 Auto 回调和后续匹配的 MCP 调用共同确认。用 `test/e2e/worker-acp.test.ts` 核对权限切换、人工审批和跨会话隔离。

## 比对上游

以下命令只取回 Git 对象并查看差异，不向工作区检出另一份工程。比对前先确认基线，按需要调整目标分支或提交。

```sh
base=95f5d792534bdbe20a57794645a95394b81adff2
git fetch --no-tags https://github.com/AkaraChen/cc-remote.git main
tip=$(git rev-parse FETCH_HEAD)
git log --oneline "$base..$tip"
git diff "$base" "$tip" -- src patches test paseo-plugin package.json bun.lock
```

按表中映射移植相关修复，保留本项目的 CLI 参数、会话隔离、目录约定和 Codex 协议。将采纳的提交号、对应测试和有意保留的差异写进本文件。只有在检查完整段差异后才前移基线。升级 ACP 或 Agent SDK 时核对补丁、更新锁文件，并运行类型检查、全量测试和真实 SSH 回环测试。

## 自动跟踪与候选验证

[兼容性清单](../compatibility.json) 随程序编译。上游兼容性检查只读取本机和已连接中心机提供的信息。中心机守护进程按可执行文件路径、设备、inode、大小和时间戳缓存成功的版本查询。Claude 的 SSH 预检结果最多缓存五分钟，单独运行 `cc doctor` 可立即刷新。Codex 与 Grok 直接复用初始化响应。

[上游检查工作流](../.github/workflows/upstreams.yml) 每天 06:23 UTC 运行，也可手动触发。在开发机运行 `bun scripts/upstreams.ts` 可以只查看差异。正式构建始终安装锁文件指定的版本。

| 检查组 | 变更后的验证 |
| --- | --- |
| Claude Code | 单独使用候选 CLI 与已锁定的适配器和 SDK 验证工具、审批、会话与传输。 |
| Claude 适配器 | 使用基线 Claude Code，试装候选 Agent SDK 和 ACP 适配器并重新应用现有补丁。 |
| Codex | 试装候选 CLI 和 ACP 适配器。用 `bun scripts/check-protocols.ts` 生成实验接口的 JSON Schema，检查依赖的 RPC、环境字段、账号额度和 Exec Server 参数。 |
| ACP | 试装公共 TypeScript SDK，运行类型和协议回归。 |
| DSH | 跟踪 `@deepseek-ai/dsh` 的 npm 最新版，在临时 HOME 验证受限配置、HTTP MCP、会话恢复能力和官方 ACP 初始化。 |
| Grok | 跟踪官方稳定渠道和源码提交，使用临时 HOME 启动官方程序进行 ACP 初始化，检查恢复、工具钩子和 HTTP MCP。 |
| Paseo | 试装 CLI 与插件 SDK，检查 CLI 启动、插件类型和测试。 |
| cc-remote | 记录提交差异并运行本仓库的传输与重连测试。源码改动由维护者按上节流程审阅和移植。 |

正式发布和候选试装都在安装后运行 `bun run check:deps`。它从 Claude ACP 和 Codex ACP 的实际入口解析公共 ACP SDK、Claude Agent SDK 和 Codex CLI，核对根依赖、适配器要求的版本范围、安装路径和 `bun.lock`。若适配器仍加载旧 SDK、存在重复安装或锁文件不一致，检查会返回非零状态。Actions 摘要列出各适配器的声明范围、实际版本与根版本。工作机启动时不执行此检查。

每个有变化的组使用独立检出，依赖检查通过后运行类型检查、模拟模型测试和签名独立版 SSH 回环测试。测试密钥临时生成。失败时另一个任务创建或更新同一条 GitHub Issue，列出变化、失败步骤和运行链接。工作流不会提交依赖变更、发布版本或使用真实订阅。上游测试通过后，仍需人工检查变更、真实账号与双机执行位置，再决定是否更新基线。

### 独立发布推荐版本

[签名清单工作流](../.github/workflows/catalog.yml)在 Lite 发布成功后为对应标签制作初始清单。后续只变更 Claude Code、Grok 或 DSH 推荐时，在 GitHub Actions 的 **Signed CLI recommendations** 选择目标本体的 `v0.x.x` 标签，填写单个后端和精确发行版本。工作流要求检出该标签，在两种 Linux 架构上解包、运行模拟会话与能力测试。DSH 还必须通过官方实验性 Auto Review 测试。未知 DSH 版本须先验证并更新适配代码。

通过 Git 维护清单时，也可以推送带注释的标签 `recommend/v<本体版本>/<cc|grok|dsh>/<发行版本>`。例如 `recommend/v0.1.12/cc/2.1.347` 只更新 v0.1.12 的 Claude Code 推荐。工作流从指定的 Lite 发行标签检出源码，在两个平台测试目标 CLI，然后只发布该后端的签名文件。无需创建新的 Lite 发行版。推送前核对目标版本和既有清单，避免重复发布或降级。

若 Lite 已发布且首次生成整套清单失败，可从修复后的提交推送带注释的标签 `recommend/v<本体版本>/all/<重试序号>`，序号从 1 开始。先确认该版本尚未发布清单，并将轻量标签 `cli-v<本体版本>` 推到与 Lite 发行标签相同的提交。v0.3.5 的 DSH 启动器按自身路径查找 Node，重建清单时只从指定的修复提交取 ACP 测试文件，保留 Lite 发行标签的程序、依赖与签名流程。

签名任务独立检出可信代码，检查候选元数据和 DSH 包摘要，不启动候选程序。Ed25519 签名覆盖用途、本体版本、平台、后端、发行版本和 SHA-256。签名清单独立保存在 `cli-v<版本>` 预发布中，不改变 Lite 的 latest。相同版本的包必须保持相同摘要。日常扫描不会直接将未经确认的新版本推给用户。Codex、更换 SDK、协议或审批适配需要发布新版 Lite。

### 2026-12-15 Claude Code 2.1.347

- 核对 [Claude Code v2.1.347 发布说明](https://github.com/anthropics/claude-code/releases/tag/v2.1.347) 中的 Auto 与上下文压缩改动。测试基线从 2.1.346 更新至 2.1.347，最低支持版本仍为 2.1.248。Claude ACP、Agent SDK 和补丁版本未变。
- Linux x64 实际安装的 Claude Code 2.1.347 通过隔离 HOME 下的 OpenSSH 回环测试，覆盖直连和守护模式的工作机文件与 Shell 工具、审批允许与拒绝、项目指令和恢复。模型使用模拟响应。中心机实际账号查询通过，未进行跨物理主机的真实模型会话测试。
- v0.1.12 中心机执行 `cli-remote cli check cc` 刷新该版本的签名推荐，再运行 `cli-remote doctor`。报告中的 `tested` 为 Lite 构建时的基线，`recommended` 随清单独立更新。

### 2026-12-15 托管安装验证

- Linux x64 在隔离 HOME、临时 Ed25519 密钥和离线目录下运行签名独立版，依次安装 Claude Code 2.1.346、Codex 0.177.4、Grok 公开版 1.0.112 和 DSH 0.3.0-rc.2。守护进程识别四个托管版本，重复执行 `cli update --all` 无重复下载。
- 验证签名范围、损坏包、旧清单、回滚、无交互确认、预取保留、并发传输校验和清理。使用实际 Claude CLI 与 DSH 审批插件接入模拟模型。四个后端通过签名独立版 SSH 回环测试。ARM64 仅交叉编译，尚未运行 GitHub 发布任务或跨主机验收。

### 2026-12-14 验证记录

- Codex ACP 从 2.14.1 升至 2.15.0，配合 Codex CLI 0.177.4。保留本地标题和额度窗口处理。Claude Code 从 2.1.340 升至 2.1.346，Claude ACP 仍为 0.117.1。
- 依赖检查确认两个适配器共用 ACP SDK 2.14.0，Claude 使用 Agent SDK 0.3.341。分别试装 Agent SDK 0.3.346、ACP SDK 2.15.0 时，检查均报告适配器加载旧版本及锁文件重复项。
- Linux x64 常规测试、真实 SSH 回环和签名独立版测试通过。回环及独立版测试使用本机 Claude Code 2.1.346 和模拟模型。中心机实际账号查询通过，未做跨主机或 ARM64 原生验收。

### CLI v0.1.15 · 2026-12-15

Claude Code 验证基线从 2.1.347 前移到 [2.1.348](https://github.com/anthropics/claude-code/releases/tag/v2.1.348)，包括 HTTP MCP 短时断网修复。后续以当前实测版本为升级起点，不维护最低版本矩阵。版本不一致时报告未测试，Codex 两端继续精确匹配。Claude 工具回归按 tool_result 查找随机工作机标记。

重连新增回放完成确认和最终游标校验。通过删除隔离 SQLite 中最后一条输出，验证退出码为零也不能掩盖缺失。中心机 UUID 从绑定、连接检查到恢复始终参与校验，旧路径历史仅保留在原地。

### CLI v0.1.16 · ACP 联合升级

- [Claude ACP 0.118.0](https://github.com/agentclientprotocol/claude-agent-acp/releases/tag/v0.118.0) 与 [Codex ACP 2.16.0](https://github.com/agentclientprotocol/codex-acp/releases/tag/v2.16.0) 共用 [SDK 2.15.0](https://github.com/agentclientprotocol/typescript-sdk/releases/tag/v2.15.0)。Claude Agent SDK 精确使用 0.3.347，Codex 保持 0.177.4。传输源码基线未变。
- 重做 v1、v2 和模型发现补丁，保留上游探测时关闭 hooks 和 MCP 的选项。阻止两家上游新增的会话回退接口，保留会话加载与恢复。
- 扫描按适配器的实际依赖声明求交集，候选版本不得低于当前实测组合。能独立验证的变更继续单测，需要同时更新的放进 joint 组。无法满足的范围在摘要中说明，单个来源失败时继续检查其他来源。CI 使用隔离目录安装实测 Claude CLI，发布签名前用临时密钥运行独立版测试。

### Paseo v1.1.12

更新到 [Paseo SDK 0.21.5](https://github.com/getpaseo/paseo/releases/tag/v0.21.5)。保留按工作目录启动与配置更新测试。连接诊断字段全部可选，旧工作机仍可展示传输状态。使用 npm ci、类型检查和 48 项插件测试验证。尚未验收真实桌面和移动端 UI。

### CLI v0.2.0

- Codex 改为默认守护模式，显式直连使用 `--direct`。旧启动器会在选择新版前解析参数。核对 [v0.1.12](https://github.com/wadaxiyang/cli-remote/releases/download/v0.1.12/release.json)、[v0.1.13](https://github.com/wadaxiyang/cli-remote/releases/download/v0.1.13/release.json)、[v0.1.14](https://github.com/wadaxiyang/cli-remote/releases/download/v0.1.14/release.json) 的 Ed25519 签名和版本后，将两个架构的未压缩摘要加入旧启动器清单。三个版本都能传递已签名的激活清单。
- 扫描跳过落后于实测基线的版本。单一来源失败时保留其他结果，所有来源失败时检查返回非零。实跑发现 Claude Agent SDK 0.3.348 与当前适配器的 0.3.347 精确依赖不符，Codex 0.178.0 超出 `^0.177.4`，两者保留原锁定值。
- 诊断中 Claude Code 的 `tested` 与 `recommended` 分别记录。已签名的推荐不会覆盖 Lite 的 Claude 实测结论。

### CLI 更新进度

`update` 由启动器执行。核对 [v0.2.0](https://github.com/wadaxiyang/cli-remote/releases/download/v0.2.0/release.json) 和 [v0.2.1](https://github.com/wadaxiyang/cli-remote/releases/download/v0.2.1/release.json) 清单的 Ed25519 签名和版本后，将 Linux x64、ARM64 的未压缩摘要加入旧启动器清单。这两个版本均可传递签名清单。Linux x64 使用临时签名构建验证直接命令、管理首页、管道和缓存命中，另以 OpenSSH 回环验证同步和 Paseo 逐行输出。ARM64 仅交叉编译。

### Paseo 0.22.0 与 Codex 会话恢复

核对 `@getpaseo/server@0.22.0` 的 `plugin-provider.js`、`session.js` 与插件锁定的客户端 SDK。插件会话的持久化句柄由 `plugin:` 和版本化数据组成。工作机只读取版本 1 的 `data.sessionId`，若元数据也保存了会话 ID，两者必须一致。目录来自工作区 API，并与 Agent 的工作目录比较。升级 SDK 时重新核对这两个来源和配置变更后的启动参数。

`refresh()` 读取快照，`reload()` 可能中断活跃轮次。插件在操作前和恢复前校验工作区、会话、后端与启动设置，检查正在打开的 Provider、轮次、后台任务和待审批请求。SDK 没有提供按快照版本执行的原子重载，最后一次读取与重载之间仍有竞争窗口。中心机的释放操作独立校验实例身份与断开状态，拒绝已重连的旧确认。

插件测试使用模拟 Paseo 快照、临时 CLI 进程和真实 SDK。真实 Codex CLI 配合模拟模型在模拟 SSH、OpenSSH 回环下验证断线、手动释放、恢复历史和不重放输入。尚未验证真实双机与 Paseo 图形界面。

### Paseo 0.22.0 会话指令

[Paseo Provider](https://github.com/getpaseo/paseo/blob/v0.22.0/packages/server/src/server/agent/plugin-provider.ts#L2354-L2358) 将预设、Daemon 和其他插件的追加指令合并为 `systemPrompt`。[SDK 的 ACP 启动流程](https://github.com/getpaseo/paseo/blob/v0.22.0/packages/plugin/src/server/acp-internal/connection.ts) 将其交给 `sessionOpen`，新建和恢复请求只携带转换器返回的扩展元数据。普通会话协商 `_meta.cliRemoteAppendPrompt` 后按会话转交。上游直接传递 ACP `systemPrompt` 后应复核并移除重复转换。编排会话已将合并指令写入角色策略。

Codex 和 Claude 使用官方 ACP `append` 模式。Codex CLI 0.178.0 接收 `thread/resume.developerInstructions` 后，模拟模型的首轮请求仍只有历史开发者消息。普通 Paseo 会话在指令变化时通过 `turn/start.additionalContext` 补充当前指令，保留历史和其他来源的上下文。Grok 和 DSH 在首轮工作机上下文中附加变化的指令。工作机使用按会话保存的摘要去重，读取历史或取消不确认更新。

已通过 Codex 协议检查、桥接测试和四个后端的模拟 SSH 与 OpenSSH 回环测试。Codex 和 Claude 检查模拟模型收到的请求，Grok 和 DSH 检查模拟 ACP 收到的首轮上下文。插件测试使用真实 SDK 和模拟 ACP，验证跨分块的 Markdown 和音频链接进入聊天记录。

另在两台 Linux 主机上通过真实 SSH 验证 Codex Remote。隔离的 Paseo Daemon 0.21.5 加载 GenUI 0.3.3，Codex CLI 0.178.0 连接模拟模型。CLI 0.2.6 与插件 1.2.2 会传递 `render_ui` 工具定义，但缺少 GenUI 自动追加的组件说明。将 `/genui` 生成的说明作为用户消息发送后，模拟模型能收到说明。本次修改后，新建会话和重启 Daemon 后恢复会话的模型请求中各有一份说明。

GenUI 从聊天记录中解析并编译了柱状图、Mermaid 结构图和带音频引用的 `Transcript`。单独调用 GenUI 音频加载器，指定测试工作目录后，解码得到的 WAV 与原文件一致。未验证真实模型主动生成组件、客户端绘制和音频播放。

### Paseo 0.22.0 工作区派工兼容性

对照本地安装的 `@getpaseo/server@0.22.0` 中的 `loopback-agent-endpoint.js`、`agent/runtime-mcp-config.js` 和 `agent/tools/paseo-tools.js`。0.22 使用回环地址上的 `/_internal/mcp/agents`，创建附属成员时使用 `subscribe`，旧的 `notifyOnFinish` 会被严格参数校验拒绝。插件依据受认证的管理路径预先选定通知字段，旧路径 `/mcp/agents` 保留原参数。两种路径的别名都从编排配置移除。验证见[冲突指令与单层派工复测](plan-orchestration.md#冲突指令与单层派工复测)。

### CLI v0.2.6 与 Paseo 插件 v1.2.2 · 2026-12-19

- [cc-remote](https://github.com/AkaraChen/cc-remote/commit/95f5d792534bdbe20a57794645a95394b81adff2) 和 [Grok Build 源码快照](https://github.com/xai-org/grok-build/commit/2bdd1d6a6369de0e8c68132ea4539e9abd9e14a8) 与各自的 main 相同，无新增提交要移植。
- [Claude Code 2.1.353](https://github.com/anthropics/claude-code/releases/tag/v2.1.353) 搭配 [Claude ACP 0.118.1](https://github.com/agentclientprotocol/claude-agent-acp/releases/tag/v0.118.1)。保留查询转换、工具与审批、模型显示和思考强度补丁。v1 代码偏移 11 行，原补丁可直接应用。适配器精确要求 Agent SDK 0.3.347 和 ACP SDK 2.15.0。托管升级与回滚测试从当前推荐基线派生样例版本，避免样例被防降级检查拒绝。
- [Codex ACP 2.16.1](https://github.com/agentclientprotocol/codex-acp/releases/tag/v2.16.1) 与 [Codex CLI 0.178.0](https://github.com/openai/codex/releases/tag/rust-v0.178.0) 一同升级。复核工作区沙箱配置、初始模式、审批命令和恢复。所查 11 个实验 Schema 的顶层字段和必填项未变，Exec Server 参数检查通过。适配器要求 `^0.178.0`。试装 Codex 0.179.0 与 Agent SDK 0.3.353 时，锁文件分别保留适配器下的 0.178.0 和 0.3.347，因此暂缓这两项。
- Grok 的[公开稳定渠道](https://x.ai/cli/stable)从 1.0.112 更新至 1.0.116，`cli.grok.public` 用于托管安装。Linux x64 公开版通过空 HOME 下的初始化、工作目录、HTTP MCP、恢复和工具钩子能力检查。未登录时新建会话返回需要认证。保留统一版 2.0.21 的双机验证记录，公开版仍需登录验收。
- [DSH rc.4](https://github.com/deepseek-ai/deepseek-harness/releases/tag/dsh-v0.3.0-rc.4) 与 rc.2 的 ACP、ACP App、账号服务和实验性审查包仅 package.json 不同。rc.4 复用现有 Cordis 适配器。默认 ACP 配置未启用电脑操作。因 Web 的电脑操作插件名不带 `tool-` 前缀，额外检查合并配置中的官方桌面插件。未验证版本继续使用工作机规则。
- [Paseo SDK 0.22.0](https://github.com/getpaseo/paseo/releases/tag/v0.22.0) 保留命令式 ACP 接口。列举会话时仍未向启动进程传入目录，继续通过工作机 `sessions` 返回原生句柄。保留最低版本 0.21.5 与现有人民币余额表示。插件回归覆盖无目录时浏览模型、拒绝空目录启动、工作区隔离、配置更新和导入。

#### v0.2.6 验证范围

- Linux x64 使用 Bun 1.4.5 通过冻结安装、依赖与类型检查、Codex 协议检查。常规测试和 OpenSSH 回环各通过 195 项，Claude 专项 96 项，临时签名独立版 22 项，History Web 12 项。插件通过 `npm ci`、类型检查和 78 项测试。重新扫描未发现满足当前适配器约束的其他升级组合。
- 四个 x64 目标 CLI 均通过托管安装探测。另以 Node.js 24.24.0 和 `scripts/catalog.ts prepare` 制作 DSH 包，解包后使用真实 DSH、模拟模型和回环 SSH 验证工作机写入、官方审查放行与转人工拒绝、模式切换和重启后的 `session/resume`。恢复保留已选权限，不重复回放。执行中断线续跑由模拟 Grok、DSH 与真实 Codex 配合模拟模型验证。
- Linux x64、ARM64 的 Codex 执行包均通过锁文件摘要校验。Lite 已交叉编译到 ARM64，未做 ARM64 原生运行。本轮未用真实订阅请求模型，未做双机和 Paseo 桌面、移动端验收。
- Ubuntu 24.04 x64 上复现 Codex 0.177.4、0.178.0 的 `RTM_NEWADDR: Operation not permitted` 并验证失败诊断。安装系统 `bubblewrap` 0.9.0-1ubuntu0.3 并加载 Ubuntu 的 `bwrap-userns-restrict` 后，两版均通过只读、项目内写入、项目外测试目录拒写及回环网络隔离检查。全局 AppArmor 用户命名空间限制保持开启。0.178.0 另通过模拟 SSH 和 OpenSSH 回环的 `doctor`、审批、恢复及受限 Shell 测试，见[验证记录](codex.md#验证记录和后续工作)。

### CLI v0.2.9 与 Paseo 插件 v1.2.5 · 2026-12-22

- [Claude Code 2.1.354](https://github.com/anthropics/claude-code/releases/tag/v2.1.354) 增加 Opus 5.6 和 Sonnet 5.6。[Claude ACP 0.119.0](https://github.com/agentclientprotocol/claude-agent-acp/releases/tag/v0.119.0) 指定 Agent SDK 0.3.353。与 Codex ACP 2.16.1 继续共用 ACP SDK 2.15.0。中心机官方 CLI 和 SDK 版本分别锁定。
- 对比 0.118.1 和 0.119.0 的发布包，`dist/claude-cli.js` 新增读取最低 CLI 版本的导入，旧补丁首个插入位置的上下文失效。以新包为基准重新生成补丁，实际增删的代码行不变。保留上游在 `session/options` 和模型探测中限制项目凭据辅助命令的逻辑。回归覆盖 v1、v2、模型探测的查询转换、最终权限、模型名称与思考强度。
- Codex 0.178.0 通过 App Server 的 `willRetry` 事件报告重试。仅在轮次和次数匹配时补充 `codex_core::responses_retry` 诊断中的等待时间。守护连接由工作机显式请求时间信息，兼容未请求该信息的旧工作机。SSH 重连期间优先显示传输状态。连接记录不保存原始错误或轮次 ID。测试覆盖事件先后次序、无时间信息、跨轮过滤、进度清除和执行中断线续跑。
- Paseo 插件通过 `addChatFooterItem` 和已有的工作区连接订阅展示重试。仅运行中的 Remote 会话订阅，按工作区、中心机、Agent 和后端匹配。使用锁定 SDK 0.22.0 和临时替换的最低 SDK 0.21.5，类型检查与各 81 项测试通过。未验收真实桌面或移动端倒计时显示。
- Linux x64 使用 Bun 1.4.5 通过依赖、类型和协议检查。常规测试和 OpenSSH 回环测试各通过 202 项，Claude 专项 97 项，临时签名独立版 22 项，History Web 12 项。Claude Code 2.1.354 原生 Linux 隔离测试通过 93 项断言。模型由测试服务模拟，回环测试未覆盖真实双机网络，ARM64 Lite 在本机仅做交叉编译。

### Paseo 插件 v1.2.6 · 2026-12-22

- 使用工作机 Paseo 0.21.5 和插件 v1.2.5，在临时项目选择默认 Opus 5.6、High、Auto。Claude ACP 未提供 `fast`，Paseo 回填 `fast=off` 时收到 `Invalid params: Unknown config option: fast`。仅打开会话即可复现，无需发送提示词。
- 插件在 Claude 的 `configure` 回调中读取模型切换后的配置。仅当 `fast` 缺失时跳过已保存的 `"off"` 或 `false`。显式开启、支持 Fast 的模型和其他配置仍交给 ACP 校验。其余三个后端保持原有行为。
- Paseo SDK 0.21.5 与 0.22.0 均通过类型检查和 82 项测试，覆盖新建、恢复、会话中切换模型以及未知配置的错误处理。

### CLI v0.3.1 与 Paseo 插件 v1.2.7

- Codex 0.178.0 新建和恢复线程时传入 `config.auto_review.timeout_ms`，默认 600000 毫秒。沿用官方审批、重试和取消机制。以模拟服务延迟 95 秒验证批准后仅执行一次，另验证超时和拒绝时均未执行。
- 工作机按线程、轮次和审批 ID 跟踪官方审批事件。连接记录不保存审批 ID、命令或理由。Paseo 在聊天底部和会话连接中显示等待时间，同一连接收到过载信号时提示上游繁忙。官方审批内部轮次与主轮次不同，无法据此推算具体审批的重试时间。
- Linux x64 在模拟模型下通过 207 项 OpenSSH 回环测试、24 项临时签名独立版测试。ARM64 仅交叉编译。Paseo SDK 0.21.5 和 0.22.0 各通过类型检查和 83 项测试，覆盖按项目读取启动设置、订阅隔离和等待提示。回环验证不代表真实双机验收。
