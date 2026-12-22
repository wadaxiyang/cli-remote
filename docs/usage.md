# 连接、会话与工具

[返回快速开始](../README.md#快速开始) · [安装与更新](distribution.md) · [Codex 接入设计](codex.md)

## 管理首页

终端中直接运行 `cli-remote`。首次使用选 **初始化与绑定**。首页只读取本地配置，不在后台轮询、启动服务或发起 SSH 连接。

- 工作机从项目目录打开。可查看项目连接、会话和日志，按后端诊断、查询订阅额度、从中心机同步版本。**Paseo 插件** 使用工作机 PATH 中的 `paseo`，可分别检查、启用插件功能、安装或更新。启用第三方插件会影响当前用户的 Paseo，请只安装可信插件。
- 中心机可查看守护进程和工作机，管理厂商 CLI，运行诊断或更新 Lite。
- 按 ↑ ↓ 或 j / k 移动，回车选择，数字键直接打开，Esc 返回，q 或 Ctrl+C 退出。执行前会显示对应命令。同步 Lite、启用第三方插件、安装或更新 Paseo 插件都需要明确确认。命令输出保留在终端滚动记录里。

菜单仅在标准输入、输出、错误都连接到终端且 `TERM` 不是 `dumb` 时显示。`NO_COLOR=1` 关闭菜单配色。脚本、ACP 客户端和重定向场景继续使用显式命令。`cli-remote --help` 始终输出文本帮助。

## 连接中心机

在管理首页选择 **初始化与绑定**，或运行 `cli-remote init`。先在中心机选 1，登录需要使用的厂商 CLI。再在工作机选 2，输入 SSH 别名，核对中心机 ID 和守护进程状态。向导只检查版本，登录和项目执行位置需另外运行 `cli-remote doctor --backend <后端>` 验证。向导默认延迟安装 Codex，非交互的 `init worker` 默认立即安装。回车跳过最后确认或按 Ctrl+C 可取消绑定。

工作机是启动 `cli-remote` 并持有项目的主机。若通过 [Paseo](https://github.com/getpaseo/paseo) 使用 ACP，工作机就是运行 Paseo Daemon 的主机。手机或桌面端可以只负责交互。

建议在工作机的 `~/.ssh/config` 设置主机名、端口、用户、密钥与跳板机。下例将中心机命名为 `devbox`。

```sshconfig
Host devbox
    HostName dev.example.com
    User alice
    Port 2222
```

```sh
ssh -o BatchMode=yes devbox true
cli-remote init worker --host devbox
```

两条命令均应成功退出。只想临时连接另一台中心机时，使用 `cli-remote cc --host otherbox doctor`。要更换默认绑定，重新运行 `init worker`。同一中心机换别名后，重新绑定即可找回按中心机 ID 隔离的历史。原别名指向其他机器时会停止连接，请先核对 SSH 目标再显式绑定。旧版只按主机名保存、无法核实中心机 ID 的历史保留在原目录，不会自动并入新会话列表。

主机按以下顺序选取，前面的设置优先。

1. `--host`
2. `CLI_REMOTE_HOST`，Claude 还会检查 `CC_REMOTE_HOST`
3. `init worker` 保存的绑定
4. `~/.config/cli-remote/host`，Claude 还会检查 `~/.config/cc-remote/host`

使用 `CLI_REMOTE_SSH="ssh -p 2222"` 可自定义 SSH 命令。Claude 在该变量未设置时读取 `CC_REMOTE_SSH`。

## 工作机项目指令

将通用规则写入工作机项目根目录的 `AGENTS.md` 即可，Claude Code 也能直接使用。需要给 Claude 单独补充规则时，再添加 `CLAUDE.md`。Paseo 和其他 ACP 客户端都使用会话的工作目录。Paseo 通过 cli-remote 为子 Agent 新建独立 ACP 会话时，子 Agent 也按自己的工作目录加载规则。`cc --cli` 是中心机登录入口，不经过这套适配。

| 后端 | 如何加载 |
| --- | --- |
| Claude Code | 新建或恢复会话时，工作机将通用规则和 Claude 补充规则依次加入系统提示词。只有 `CLAUDE.md` 的项目也能继续使用。 |
| Codex | 由官方 CLI 通过工作机执行环境原生读取。cli-remote 不重复注入，实际范围和大小限制由 Codex 配置决定。 |
| Grok Build、DSH | 首次发消息时随工作机上下文传入。正常完成一轮后，工作机记录规则摘要。恢复会话时仅在规则变更后重新发送，全部删除时会提示旧规则已失效。 |

### 目录范围与去重

Claude、Grok 和 DSH 从最近的 Git 仓库根目录沿路径读到会话工作目录。每层优先使用非空的 `AGENTS.override.md`，否则使用 `AGENTS.md`，更深目录的规则优先。没有 Git 仓库时只检查当前目录。不会递归扫描子目录，也会跳过指向项目外的通用规则软链接。通用文件共用 32 KiB 的读取上限，按从根到当前目录的顺序读取。

Claude 另行读取工作机的 `~/.claude/CLAUDE.md`，以及从文件系统根目录到工作目录各层的 `CLAUDE.md`、`.claude/CLAUDE.md` 和 `CLAUDE.local.md`。这些文件不占用通用规则的读取额度。指向同一文件的软链接、相同正文、复制的完整普通段落，以及单独一行指向已加载文件的 `@AGENTS.md` 引用会去重。措辞不同的规则会保留，请自行消除相互矛盾的要求。

修改规则后，在 Claude、Grok 或 DSH 中新建或重新加载会话即可。普通追问和网络重连不会触发重新加载。规则会发给对应的上游，并可能留在会话历史里，请勿写入凭据。

### 查看匹配结果

在工作机的项目目录运行 `cli-remote doctor --backend cc --json`，查看 `cc instructions`。也可以运行 `cli-remote cc doctor`。结果列出加载方式、文件名和原始字节数，标注重复、截断或跳过的文件，不打印正文。项目指令这一项只检查本地文件，无法证明模型已收到或遵循规则。Codex 的诊断仅按默认路径预览。

## Paseo 插件

按 [README](../README.md#paseo-插件) 在工作机安装插件。每台工作机各安装一次，连接到同一台 Paseo Daemon 的设备共享插件配置。中心机只需要 cli-remote 和所用的官方 CLI。

在 **Settings → Plugins → cli-remote** 保存配置，或通过 Command Center 搜索 `cli-remote`。新会话会读取刚保存的设置，已打开的会话继续使用原来的进程。

| 设置 | 作用 |
| --- | --- |
| Center host | 临时指定本插件使用的中心机。留空时沿用工作机配置。 |
| SSH command | 可选，设置 `CLI_REMOTE_SSH`。端口和密钥建议放进 SSH 配置文件。 |
| Worker executable | 默认从 PATH、`~/.local/bin` 和 `~/.bun/bin` 寻找 `cli-remote`，也可指定绝对路径。 |
| Providers | 分别启用 Claude Code、Codex、[Grok Build](grok.md) 和 [DeepSeek Harness](dsh.md)。DSH 单独展示账号余额。 |
| Codex daemon mode | 默认开启。关闭后 Codex 改用 SSH 反向转发。Claude、Grok 和 DSH 始终通过守护进程运行。 |
| Default Codex permissions | 预设此工作机新会话的 [Codex 权限](#codex-权限)。默认沿用上游设置。选择完全访问后需点击“确认默认完全访问”才会保存。 |
| Claude Code sign-in alerts | 插件 1.2.1 起提供，默认关闭。开启后由 Paseo 每小时检查 Claude Code 登录状态，独立于额度预警。 |
| Quota alerts | 默认关闭。开启后每 5 分钟检查已启用且提供百分比额度的后端，也会在查询额度时检查。剩余比例阈值默认为 20%，可设为 1 至 99 的整数。 |
| Check | 设置页的单项检查在工作机用户主目录运行。要验证项目实际使用的环境，请从工作区打开控制面板。 |
| Sync | 仅已绑定的工作机可用。按插件指定的中心机同步版本，保留原绑定。缺失的程序优先从 GitHub 和 npm 下载，失败时回退到 SSH。启动文件版本与会话实际使用的签名版本可能不同。 |

### Paseo 的图表与媒体展示

普通 Remote 会话在新建和恢复时接收 Paseo 合并的预设、Daemon 和插件指令。需要工作机 CLI 和 Paseo Provider 都支持该功能。旧工作机仍可对话，但不会收到这部分追加指令。工作区编排会话沿用原有的角色指令通道。

可以先让 Agent「直接在回复里用 Mermaid 代码块画一张流程图」。图表、交互组件和音视频播放器由 Paseo 客户端或已启用的展示插件提供。cli-remote 保留回复中的代码块和文件引用，不执行 HTML。需要文件时，使用展示插件能读取的工作机路径，仍受当前会话写入权限限制。

启停展示插件后，重新打开会话让 Paseo 传入当前指令。历史上下文可能仍包含旧指令。若要完全从新的指令开始，请新建会话。

### Claude Code 登录提醒

在管理页查看登录状态和最晚到期时间，点按 **检查登录** 可以复查。启用提醒后，插件启动和保存设置时也会检查。插件仅使用官方 `auth status` 返回的 `loggedIn` 和 `loginExpiresAt`，不读取凭据文件、不发模型请求。到期日期缺失时显示“未提供”。连接超时、解析失败或启动文件不兼容时不发送退出通知。

进入到期前 7 天、3 天、1 天的窗口时，Paseo 按当前最紧急的阶段提醒一次，到期或明确未登录时也会通知。每个工作机的插件进程独立去重，重载后记录清空。实际授权可能提前结束，建议收到首次提醒后尽快续登。点按通知进入管理页查看命令，在工作机终端完成授权。普通绑定可使用 `cli-remote cc --cli auth login`，使用自定义 SSH 时请沿用插件配置。

工作机的 `--cli` 登录维护入口需要 v0.2.3 或更新的启动文件。可运行 `CLI_REMOTE_PIN=1 cli-remote --version` 核对。旧启动文件即使已同步新会话版本，也可能读到中心机的默认登录。遇到该提示时，请按[安装说明](../README.md#1-两端安装)更新启动文件后再检查。插件不会自动安装软件或打开浏览器登录。

### 侧栏与工作机管理

从插件 1.1.6 起，点击侧栏顶部的 **cli-remote** 打开快捷面板。可在 **Settings → Sidebar** 调整位置或隐藏入口。从插件 1.1.7 起，同一工作机上的 Paseo Daemon 会在内存中缓存最近一次连接检查结果，并推送给所有正在查看的客户端。多个界面同时检查只发起一次 SSH 查询。点击 **检查连接** 可立即重查，已有检查进行时复用该次结果。

| 使用场景 | 检查时机 |
| --- | --- |
| 首次查看且没有缓存 | 立即检查 |
| 只显示侧栏或停留在新建工作区 | 每 5 分钟 |
| 打开快捷面板或选择 Remote 后端 | 距上次检查满 30 秒时立即检查 |
| 保持打开快捷面板、工作机管理或工作区控制面板 | 每 60 秒 |
| 工作机检查失败、SSH 失败或中心机守护进程停止 | 依次等待 15 秒、30 秒、60 秒，之后每 60 秒重试，恢复后按当前界面调整 |
| 所有客户端都在后台或已断开 | 暂停定时检查，回到前台后按当前界面和缓存时间补查 |

多个界面同时打开时采用其中较短的轮询间隔。故障期间重复打开面板沿用重试计划。保存插件设置后清除旧的检查结果。额度预警是独立的后台任务，启用后仍按原计划运行。

| 状态灯 | 含义 |
| --- | --- |
| 绿色 | 中心机可达，守护进程运行中，两端版本一致。 |
| 黄色 | 工作机与中心机版本不同，可在管理页从中心机同步。 |
| 红色 | 工作机程序、设置或 SSH 检查失败，或中心机守护进程未运行。 |
| 灰色 | 正在检查、尚未配置中心机或状态未知。 |

- 快捷面板显示工作机、中心机、版本、最近检查时间和活跃连接数。订阅额度与 DeepSeek 余额统一在 Paseo 的 **Usage** 中查看，快捷面板和管理页不会额外轮询额度。
- 点击 **管理 · 诊断与更新** 或在 **Command Center** 搜索 **cli-remote · 工作机管理**。无需打开项目即可运行诊断、同步工作机版本、查看日志、预览清理项和修改设置。全局诊断在工作机用户主目录运行，项目环境仍通过工作区控制面板检查。
- 连接列表仅汇总当前 Paseo Daemon 跟踪、连向当前中心机的工作区连接，每 15 秒刷新。只将已连接的传输计入活跃数，重连中单列。点击列表条目可进入对应会话。
- 在 **新建工作区** 选择四个 Remote 后端之一，模型旁会显示中心机和连接状态，点按可重查。Codex 直连模式只要求 SSH 可达。预检不会发送提示词、运行完整诊断或阻止发送，也无法保证订阅、权限或项目工具可用。

### 模型与思考强度

Claude Code 2.1.354 在多数账号上将 `opus`、`sonnet` 分别解析为 Opus 5.6、Sonnet 5.6。企业账号可能需要管理员启用，显式设置的旧模型 ID 不会自动迁移。若更新后仍显示 5.5，请先核对中心机的 `cli-remote cli list` 和隔离环境的 `cli-remote runtime status cc`，再比较全局与项目模型列表。切换模型后请确认思考强度。[官方模型配置](https://code.claude.com/docs/en/model-config)

从插件 1.1.2 起，在新建会话的模型选择器中选择任意 Remote 后端，即可在选择项目之前查看模型。先选模型，再选择该模型支持的思考强度。没有上报强度选项的模型不显示相应档位。保留默认值时沿用上游设置。

从插件 1.1.3 和 CLI 0.1.7 起，模型菜单与额度栏使用各自的品牌图标，右下角蓝色箭头表示 Remote。Claude 的 `Default (Opus 5.6)` 和 `Default (High)` 分别显示 SDK 解析的模型和该模型生效的强度。选中 Default 仍交给上游决定。无法确认时只保留原标签。Codex 和 Grok 如果直接返回具体选项，插件在启动时选中的那一行标记 Default，保留原 ID。Grok 的 Auto 仍单独列出。

菜单显示最近一次加载的结果。会话中切换模型或恢复默认强度后，可打开“会话连接”查看该会话最新上报的模型和强度。

插件通过官方 ACP 在独立临时会话中读取模型和各自的选项。某个模型拒绝切换时跳过该项。检查不发送对话提示词，也不验证实际请求的订阅权限。首次加载需要连接中心机，按需安装的工作机可能在启动 Codex 探测进程时下载执行包。正式会话仍须指定工作机项目目录。

Claude Code 由中心机在独立的临时 ACP 会话中逐项读取模型和思考强度，再一次返回工作机。选择项目之前，Paseo 查看全局列表。选定项目后，工作机通过 Claude Agent SDK 合并项目目录的 `.claude/settings.json` 和 `.claude/settings.local.json`。只传递模型、允许列表、模型映射、思考强度与上限、SDK 过滤后的默认权限模式及项目标识摘要。完整设置文件、环境变量表、Hook 和 MCP 配置不会随探测发送。

在工作机的项目目录中可对比两种结果。

```sh
cli-remote models cc
cli-remote models cc --global
cli-remote models cc --refresh --json
```

中心机按工作机、项目和有效配置分别缓存 5 分钟。同一范围的并发请求只启动一次探测。修改配置后再次请求会使用新的缓存键，已打开的模型菜单可能需要在 Paseo 刷新。新会话沿用项目的模型和强度偏好，显式选择优先，恢复会话时保留历史选择。中心机登录状态和上游策略仍决定最终可用的模型。临时故障重试后仍失败时，默认项会标出 `Stale` 和上次成功时间。旧版工作机仍使用原有 ACP 探测。

Grok Build 的模型和思考强度由中心机一次返回。全局和项目目录的查询共享中心机的 5 分钟缓存。旧版工作机没有该能力时，插件继续通过 ACP 逐项检查。需要跳过中心机缓存时，先运行 `cli-remote models grok --refresh`，再刷新 Paseo 提供商。详见 [Grok 模型列表和额度查询](grok.md#模型列表和额度查询)。

Paseo 按后端、工作机绑定、启动配置和目录缓存结果。全局和项目列表分别读取。切换订阅、变更中心机模型配置后，可在 Paseo 中手动刷新提供商列表。若仍只显示默认值，可在工作机确认插件版本，比较各后端返回的模型和思考强度。

```sh
paseo plugin ls cli-remote
paseo provider models cli-remote-cc --thinking
paseo provider models cli-remote-codex --thinking
paseo provider models cli-remote-grok --thinking
paseo provider models cli-remote-dsh --thinking
```

### 工作区编排

工作区编排从 CLI v0.2.1 和插件 v1.2.0 开始提供，使用 Paseo 0.21.5 的工作区元数据与工具接口。先更新中心机，确认守护进程已重载，再同步工作机并更新插件。旧工作机没有声明编排能力时会拒绝启动团队会话。

1. 在 Paseo 的 **Settings → Host → Tools & prompts** 启用工具，允许主代理使用 `create_agent` 和插件附加的 `team_status`、`team_prepare`。工作机在派工前调用 `team_prepare`，模型只看到 `delegate` 和 `team_status`。在 **Agent profiles** 中创建 Remote 预设。明确选择模型和权限模式，可选思考强度、系统提示词和 **When to use**。给每个成员取不同的名字。
2. 从当前工作区的 **新标签页（+）** 或 **Command Center** 打开 **cli-remote · 工作区编排**。选择一个主代理和 1 至 16 个成员预设，点击 **保存**。列表仅展示后端已启用且指定了模型与权限模式的 Remote 预设。如果另一客户端更改了团队或可用预设，面板会要求刷新后再保存或启动。**刷新** 会放弃面板里未保存的选择，请重新核对模型和权限。
3. 点击 **新建主代理**，在打开的会话里描述任务。例如让 Codex 实现改动，完成后交给名为“审查员”的 Claude 独立检查。也可以复用同一个预设，Paseo 会创建不同的会话。
4. 直接描述目标和验收条件。主代理根据成员的 **When to use** 自行分工，独立的检查可以并行，简单任务可以自行完成。需要派工时，主代理调用 `delegate`。工作机只接受已选角色和任务内容，由 Paseo 在同一工作区创建子代理。按各会话的权限要求审批。在 **Subagents** 中检查进度和完整输出。Paseo 会把完成、异常或待审批通知送回主代理，过长的报告可能截断。

**权限与额度**

- 保存时会记录选中预设的摘要。主代理和成员的模型、平台、权限、思考强度、提示词等设置变更后，旧主代理不能按新预设恢复或继续派工。已有成员的当前任务保持原权限。刷新面板，核对 Agent Profiles 和权限模式，点击 **确认变更**，再新建主代理。早期开发版没有摘要，也需重新确认。
- 默认每个工作区同时最多运行 3 个团队成员，每条用户请求最多创建 8 个成员。用加减按钮调整，设为 0 表示不限。保存后对后续派工生效。已运行的成员不受缩减上限影响。等待审批也占并发名额，完成通知和权限通知不会重置本次派工计数。达到上限时拒绝新派工，等待成员结束或由用户决定是否继续。限制次数不能保证费用上限。
- 在 **编排运行状态** 中刷新查看成员状态、并发数和最近主代理的派工次数，点 **查看** 打开原生会话。待审批时在 Paseo 里处理，不会自动批准或改换权限。成员失败时，主代理应检查具体原因并报告，不自动重试。轮次完成只表示模型已经回复，仍需检查实际交付物。
- 取消主代理正在执行的轮次或归档主代理，会停止并软归档仍在运行或等待审批的成员。归档工作区时同样处理工作区内的团队成员。完成的报告保留。主代理处于空闲等待时，可以在面板单独选择成员，点击 **停止并归档**，再确认。关闭标签、退出客户端和取消执行是不同操作。取消不会撤销已写入的文件。

**恢复与重试**

- 主代理可用 `team_status` 查询当前工作区中自己最近更新的 100 个未归档成员，查看角色、会话状态和待审批数量。用列表中的 `agentId` 查询该成员的最近回复。只检查时间线尾部 32 条记录，回复最多返回 3000 个字符。完整记录仍在 Paseo 中。会话已关闭不代表工作已成功完成。
- 派工超时或重新打开主代理时，建议让它先检查已有分工。示例请求为“请核对团队状态，找回已经完成的审查结果，列出需要我审批的任务，先不要重新派工。”
- 同一主代理可以给同一角色指定稳定的 `taskId`。任务改写后沿用该 ID 仍会复用原会话。省略 ID 时按角色和去除首尾空白的任务文本匹配。命中未归档会话会返回 `reused: true`，不再创建成员。换角色、改 ID 或未指定 ID 时改写任务，可能创建新会话。
- 需要修改后复审或重做任务时，告诉主代理“请用上次实现成员的 ID 作为 retryOf，按新要求重新执行”。`retryOf` 必须指向同一主代理下同角色的已停止执行成员。工作机会创建一个新会话并计入额度，重复提交同一重试会复用该次结果。下一次返修使用最新成员 ID。把必要上下文交给新成员，避免依赖旧对话。

工作区按 ID 保存预设引用，路径相同的工作区可以使用不同团队。已有普通会话保持独立。**清除编排配置** 只移除该工作区的默认选择。已经创建的主代理保留创建时选定的成员 ID，恢复时按这些 ID 重新读取主机预设。若成员已删除或停用，恢复会停止，请先检查预设。改换团队后新建主代理。

**项目指令与团队名单**。建议在 `AGENTS.md` 中说明任务分工、验收标准和哪些工作必须亲自完成，把模型、角色和权限留在 Workspace 预设里。项目文件要求使用名单外的成员时，主代理应报告缺少的角色或模型。工作机只接受名单内的角色，不能通过派工参数改写模型或权限。项目要求独立完成时，主代理会收到遵守该要求的指引。程序不会把自然语言解析为权限规则。

**单层派工**。编排会话关闭厂商原生派工路径。成员不接收内置 Paseo 管理工具，插件也会核对 Paseo 记录的父代理，拒绝把新代理挂到成员下。团队会话的工作机 MCP 桥会隐藏并拒绝第三方的已知派工工具，例如 `spawn_agent`、`create_agent` 和 `delegate`。普通会话不受影响。

工具名无法说明任意程序的实际行为。改名的外部工具、Shell 或可访问的 API 仍可能启动其他程序。需要更强隔离时，请只启用可信的 MCP 服务并在主机上限制执行权限。成员共享目录，建议同一时间只让一个代理修改同一文件。并发控制不提供文件锁。

### 工作区控制面板

在工作区的 **Command Center** 搜索 `cli-remote`，打开 **控制面板**。界面跟随 Paseo 的中英文设置。工作区通过 Paseo Daemon 解析为工作机上的项目目录。

- **连接** 显示工作机绑定、实际使用的中心机、两端 ID 和版本。每分钟检查一次 SSH 与中心机守护进程，也可手动检查。**从中心机同步** 显示同步、验证、激活等阶段和下载速度。已知大小时显示进度条、百分比与预计剩余时间，等待响应或总大小未知时显示旋转指示器。按需安装的工作机跳过执行包同步。
- **一键诊断项目** 依次检查启用的后端。核对已安装版本和测试版本、账号状态与执行环境，按照当前设置测试 Codex 的守护模式或 SSH 反向转发。单项失败时保留诊断信息并继续检查其他后端。
- **日志** 可按事件类型和失败结果筛选工作机最近 100 条事件。**清理** 先预览工作机上的候选项，60 秒内确认才会执行。过期、候选项变化或确认已用过时需重新预览。日志与清理的范围是整台工作机上运行 Paseo 的用户。

### 会话连接

选中 Agent 后，从 **Command Center** 打开 **cli-remote · 会话连接**。控制面板汇总本工作区内连接同一中心机的 Paseo 会话。这里显示的是工作机到中心机的实际传输状态。已连接的会话也可能正在等待用户输入。守护模式下，重连时显示尝试次数，恢复后保留成功重连次数。直接 SSH 会话断开后不会自动重连。

运行中的 Remote 对话会在聊天底部显示重试提示，**会话连接** 里也能看到。两端 CLI 和 Paseo 插件都需要支持这项功能。

- **Codex 上游繁忙** 或 **Codex 上游重试** 表示官方 CLI 已安排重试。能匹配到本轮的等待时间时，显示距下次尝试的倒计时和次数，例如「352 秒后重试 (1/5)」。时间未知时只显示已等待多久。收到新的输出或本轮结束后提示消失。
- **SSH 已断开** 表示工作机检测到 SSH 连接失败。四个后端的守护模式都会显示距下次重连的时间。连接中断时优先显示传输状态，回放完成后再按最新进度显示上游状态。
- 倒计时结束表示开始尝试，恢复时间取决于服务和网络。提示不会进入聊天历史，也不会触发额外请求或自动重发提示词。

守护连接会显示最近通信时间、空闲、执行中或等待审批，未确认输入数，以及中心机最近报告的回放缓存大小。缓存包含已收到的记录。断线期间的剩余保留时间从本地检测到断线时估算，实际时间以中心机为准。没有流量时不额外发送心跳。`reload-pending` 表示中心机在等待空闲重载，可在中心机运行 `cli-remote daemon status` 查看阻塞的实例、查询数和正在退出的进程数。

也可在工作机项目目录查询，包括在其他 ACP 客户端中启动的连接。

```sh
cli-remote connections
cli-remote connections --host devbox --json
cli-remote connections --json --watch
```

`--watch` 先输出当前快照，再在变化时每行输出一个完整 JSON 对象。工作机按中心机 ID、工作机 ID、项目真实路径的摘要和可选的主机过滤记录。Paseo 额外核对工作区和 Agent ID。状态记录保存在 `~/.local/state/cli-remote/connections/`，不保存对话、凭据和厂商会话 ID。正常退出时移除记录。失败记录可见约 5 分钟，过期后在下次检查时清除。

v0.1.3 及更早的工作机没有连接状态接口。升级工作机 CLI 后重新打开会话，正在运行的旧进程不会补报状态。旧版诊断按可用能力显示汇总检查或基本结果。

### 会话权限

在 **Settings → Plugins → cli-remote** 里分别设置四个后端的新会话默认权限。设置由同一工作机的客户端共享。新建时显式选择的权限优先，导入历史时不追加默认权限参数。切换当前会话请使用 Paseo 原生权限选择器，Grok 和 DSH 需要等当前轮结束。

Claude 默认遵循上游，启动参数支持 `cli-remote cc --mode auto`，以及 `default`（手动）、`acceptEdits`、`plan` 和 `bypassPermissions`。实际可用模式由官方 ACP、账号和策略决定。Codex 见下表。

从 Paseo 插件 v1.1.8 起，Grok 和 DSH 的新会话默认选择 **Auto**。已保存的权限设置继续生效。直接运行 `cli-remote grok` 或 `cli-remote dsh` 也默认开启 Auto，可用 `--mode manual` 等参数选择新会话的权限。

工作机在会话创建和权限切换时保存模式。导入或恢复 Grok 和 DSH 时优先使用该会话最后保存的权限，包括手动审批和完全访问。旧会话没有记录时使用 Auto。修改新会话默认值不会覆盖历史选择。

| 值 | 工作机工具如何审批 |
| --- | --- |
| `manual` | 每次确认。 |
| `accept-edits` | 自动接受普通项目文件的读写和搜索。命令、项目外路径和外部 MCP 仍需确认。 |
| `auto` | Grok 使用官方 Auto，无法确认该调用处于 Auto 时要求手动审批。DSH 优先使用官方实验性审查。 |
| `full-access` | 工作机文件、Shell 和外部 MCP 免审批。命令拥有工作机当前用户的权限，仅用于可信项目。 |

在 Paseo 选择 **Auto review (Grok)** 或运行 `cli-remote grok`。Grok 负责选择审查模型，可能产生额外的 Token 消耗。工作机仍会转交 Grok 的确认请求。[Grok 审批与回退](grok.md#官方自动审查)

从 CLI v0.2.6 起，DSH 0.3.0-rc.4 和 0.3.0-rc.2 均支持官方审查。审查使用当前账号和模型，可能增加 Token 消耗。审查要求人工确认时交给客户端，技术失败时不执行该调用。未接入官方审查的 DSH 版本使用工作机规则，选择器显示 `Auto (worker rules)`。在项目中运行 `cli-remote dsh doctor` 检查实际通道。所有模式都保留中心机工具限制。工作机规则不提供系统沙箱。

### 导入工作机会话

打开 Paseo 的 **导入会话**，选择相应的 Remote 后端。工作区内默认只列出当前目录，首页或“显示全部目录”可查本机其他已索引项目。Paseo 会排除已在管理的活跃会话。列举读取工作机本地索引，选定记录后由 Paseo 在原项目目录通过 ACP 恢复，需要中心机在线且仍持有原生会话。

```sh
cli-remote sessions
cli-remote sessions --all --json
cli-remote sessions --all --backend dsh --host devbox
```

工作机首次通过 ACP 使用[固定 cac 环境](claude-runtime.md)后，列举 Claude 会话时会在线核对中心机，仅显示当前环境的镜像。无法核对时隐藏对应历史。分叉、删除和自动补传在此模式下不可用。

如果 CLI 能列出会话，Paseo 重启后列表却为空，先刷新对应 Remote 后端的模型列表，再重新打开导入窗口。Paseo 0.21.3 只查询已经协商会话列表能力的 Provider。

已验证的会话索引按中心机 UUID、工作机 UUID、后端和项目真实路径隔离。旧版仅按 SSH 名称记录的历史保留在原目录，不会自动交给新中心机。新版启动项目时记录路径。旧目录只有哈希时，请在原目录运行一次 `cli-remote sessions` 或打开该项目，之后全局列表也能发现。无法认领其他工作机或中心机单独创建的历史。标题优先取首条用户文本的前 100 个字符，无可用文本时显示项目名、时间和短 ID。列表含路径和标题，请注意分享范围。

### 恢复旧版 Codex 会话

从 v0.1.x 升级后，如果在 Paseo 打开已有的 Codex 会话时曾看到 `Internal error`，请在原工作机、原项目和原 SSH 别名下重新打开该会话。两端需运行 v0.2.2 或更高版本。无需更换 Paseo 插件。

工作机只在恢复指定会话且当前索引缺失时查找旧记录。先核对中心机身份、工作机 UUID、SSH 别名、项目真实路径和旧记录首行，再让已连接的 Codex App Server 按 ID 和路径查询未归档会话。两端一致时，工作机为这一条记录建立独立副本，保留旧文件和修改时间。已有索引不会被覆盖。恢复历史不会提交新提示或重放命令。

- 提示会话未登记或本地记录无法验证时，请确认正在使用原工作机及原项目目录。只有旧 SSH 名称、缺少工作机 UUID 的历史无法自动恢复。
- 提示中心机无法确认时，用 `cli-remote status` 核对绑定，并检查原会话是否已归档。不要通过修改 ID、复制其他机器的历史或重新绑定来跳过校验。
- 提示无法写入索引时，检查工作机剩余空间和用户目录权限，再重新打开。恢复前，离线列表不会显示未经核实的旧记录。

### Codex 权限

**只需切换一个会话时**，在 Paseo 中选中已连接的 Codex Agent，打开 **cli-remote · 会话连接**。面板自动检查当前工作区的沙箱和完全访问能力。也可以在控制面板运行 **一键诊断项目**，再找到对应的项目连接。

沙箱失败且完全访问预检通过时，等会话空闲，点击 **切换到完全访问…**，阅读提示并点击 **确认仅切换此会话**。插件通过 Paseo 切换该 Agent 的模式。取消、策略拒绝或切换失败时不会尝试其他方式。之前失败的命令不会重跑。需要恢复限制时，通过 Paseo 自带的模式选择器切回只读或工作区可写。

**需要更改新会话的默认值时**，打开 **Settings → Plugins → cli-remote → Codex 默认权限**。此设置由连接同一工作机的 Paseo 客户端共享。单个会话显式指定的模式优先。v0.1.3 及更早版本的工作机需要升级 CLI 才能使用新增参数和分项诊断。

| 模式 | CLI 参数 | 行为 |
| --- | --- | --- |
| 沿用 Codex 默认值 | 省略 | 使用上游初始权限 |
| 只读 | `--mode read-only` | 写入与联网需审批 |
| 工作区可写 | `--mode workspace-write` | 允许项目内编辑，越界写入和联网需审批 |
| 自动审查 | `--mode agent` | 在工作区沙箱中使用上游自动审查 |
| 完全访问 | `--full-access` 或 `--mode full-access` | 关闭 Codex 沙箱与命令审批，允许访问工作机当前用户可用的文件和网络 |

完全访问仅适合可信项目。工作目录仍由工作机绑定，项目目录外的文件也可能被读写。请同时考虑本机 SSH 密钥、其他项目和服务的访问权限。

```sh
cli-remote codex --daemon --full-access doctor
cli-remote doctor --backend codex --full-access --json
cli-remote codex --daemon --full-access
```

前两条命令只做检查，不保存权限。第三条是 ACP 客户端启动命令。要检查其他模式，汇总诊断使用 `--codex-mode <模式>`。诊断的 `codexMode` 表示本次检查所选的权限，`checks` 中的 `codex sandbox` 和 `codex full access` 分别报告两项能力。当前运行中的 Agent 可以使用不同的权限。

### 插件维护

Paseo 插件和 cli-remote 独立编号、分别更新。插件从 1.1.1 起提供可视化进度条。使用 cli-remote v0.1.6 或更高版本的中心机和工作机可以显示 SSH 传输百分比。Git 安装用 `paseo plugin update cli-remote`，本地目录开发用 `paseo plugin reload cli-remote`。遇到问题时先检查以下命令的输出。

```sh
paseo plugin ls cli-remote
paseo plugin logs cli-remote
paseo provider diagnostic cli-remote-cc
paseo provider diagnostic cli-remote-codex
paseo provider diagnostic cli-remote-grok
paseo provider diagnostic cli-remote-dsh
```

若插件显示 `disabled`，请确认 Paseo 已启用第三方插件。若出现 `ACP connection closed`，请用运行 Paseo Daemon 的用户检查 `cli-remote status`、SSH 和相应后端的 `doctor`。

若更新后 Grok 无法列出模型，请在工作机以运行 Paseo Daemon 的用户执行以下命令。

```sh
cli-remote --version
CLI_REMOTE_PIN=1 cli-remote --version
cli-remote grok doctor
```

第一条查看已激活版本，第二条仅查看入口文件版本。Paseo 配置了自定义路径时，请用该路径执行。若已激活 v0.1.11 或更高版本，但入口仍为 v0.1.10 或更早，旧入口可能在启动 ACP 前拒绝 `--mode`。更新插件后刷新模型列表。若需要直接使用新的命令行参数，请同时[更新启动文件](distribution.md#部署)。

## 订阅额度

在已初始化的中心机或工作机运行。工作机通过 SSH 查询绑定的中心机，可用 `--host` 临时指定另一台。两端都需要支持额度查询的版本，中心机需要运行新版 `cli-remoted`。即使 Codex 会话使用 SSH 直连，额度查询仍走守护进程。

```sh
cli-remote usage
cli-remote usage cc
cli-remote usage grok
cli-remote usage dsh
cli-remote usage codex --host devbox
cli-remote usage --json
cli-remote usage --refresh
```

- Claude、Codex 和 Grok 显示套餐名、读取时间、已用与剩余百分比，以及上游提供的重置时间。终端按本地时区显示重置时间。仅有周额度时只显示周额度，同时有 5 小时和一周两个周期时分别显示。模型或功能单独计量时可能还有额外的行。不同周期、模型和工作机之间的百分比不能相加。
- [DSH 账号余额](dsh.md#账号余额)由官方账号服务返回。在 Paseo 的 **Usage → DeepSeek Harness (Remote)** 中点击 **Total (CNY)** 或 **Total (USD)** 旁的图钉，固定对应币种的合计金额。详情保留分项。金额没有订阅周期或百分比，不参与阈值通知。
- 数据来自中心机登录账号。Claude 使用 Agent SDK 的实验性 `get_usage` 接口并跳过历史扫描，Codex 使用 App Server 的 `account/rateLimits/read`，Grok Build 使用官方 `grok usage --json`。查询不发送提示词，不创建项目任务。API Key、未登录、旧版 CLI 或不返回额度的订阅可能无法提供数据。
- 中心机按后端合并并发请求，成功结果在内存中最多缓存 60 秒，到达重置时间提前失效。切换账号后可用 `--refresh` 立即重查。Paseo 的 **Usage** 面板或 `paseo usage` 只列出插件已启用的远程后端，使用插件配置的主机和 SSH 设置。可在面板刷新或运行 `paseo usage --refresh`。
- Grok 查询遇到临时网络或服务错误时会重试一次。若显示 **Stale**，请在 Usage 详情查看上次成功查询时间和本次失败原因。过期读数不会触发预警。
- 开启 **额度预警** 后，Paseo 会在剩余额度降至阈值时提醒，耗尽时再提醒一次。每个工作机插件进程按后端和额度窗口去重，重载插件会重置记录。
- `--json` 按请求返回 `cc`、`codex`、`grok`、`dsh` 中指定的后端，默认返回全部。当 `status` 为 `available` 时，DSH 的 `totals` 按币种汇总，`balances` 按钱包类型和币种提供金额，`windows` 为空数组。其他后端的 `windows` 中包含 `usedPct`、`remainingPct` 和 `resetsAt`（UTC 或 `null`）。`observedAt` 是中心机读取时间。无法获取额度时返回 `unavailable` 或 `error` 和 `reason`。只要一个后端可用就退出 0，全部不可用时退出 1。连接失败时检查标准错误和 `cli-remote daemon status`。

## 守护进程与断线重连

中心机运行 `cli-remoted`，状态、套接字和回放缓存保存在 `~/.cli-remote/`。默认优先使用 systemd 用户服务。需要后台进程时可运行 `CLI_REMOTE_NO_SYSTEMD=1 cli-remote init center`。请保留安装时的 Lite 路径，守护进程入口会按绝对路径调用它。

| 在中心机运行 | 作用 |
| --- | --- |
| `cli-remote daemon status` | 查看服务状态及实例 ID |
| `cli-remote daemon kill <id>` | 终止一个实例 |
| `cli-remote daemon stop` | 停止服务 |
| `cli-remote daemon uninstall` | 卸载服务并清除中心机角色 |

中心机升级或回滚后，如果 `daemon status` 显示 `reload pending`，说明新版本已选定，服务还在等待连接或查询结束。此时 `running` 表示实例已连接，不能单凭它判断任务是否在执行。

- 工作机收到重载通知后，每秒在本地检查一次，连续两次确认空闲才关闭该连接。平时没有这项轮询，也不增加 SSH 请求。
- 等待模型回复、工具审批或取消结果时，工作机会保留连接。断线重连时先回放缺失的输出，再检查是否空闲。
- 重载会关闭空闲连接并保留会话历史。两端版本一致后，可从原工作机的原项目重新打开会话。旧客户端不支持自动释放时，请在客户端关闭空闲会话。

在工作机的项目目录中，用与 ACP 客户端一致的参数运行检查。守护模式下完整检查应显示 `transport: cli-remoted`。如果 Codex 只提示 `worker runtime: missing`，请在首次启动 Codex 后重新检查。

```sh
cli-remote cc doctor
cli-remote codex doctor
```

- **Claude Code** 默认由守护进程启动 ACP 会话、辅助命令和版本检查。服务不可用时会报错，`auto` 也不会回退到直连。
- **DeepSeek Harness** 使用中心机 `dsh web` 登录的账号和官方 ACP，工作机工具遵循[会话权限](#会话权限)。详见[账号通道和恢复行为](dsh.md)。
- **Grok Build** 始终通过守护模式运行，模型和历史由官方 CLI 管理，文件与命令通过 MCP 在工作机执行。详见 [Grok Build](grok.md)。
- **Codex** 默认使用守护模式，断线时保持 RPC、执行和 MCP 通道。显式 `cli-remote codex --direct doctor` 或 `CLI_REMOTE_DAEMON=off` 使用 SSH 反向转发，需要允许 `-R` 并保留端口分配提示。`--daemon` 可覆盖环境变量，两个显式参数不能并用。

重连要求两端进程仍在运行。中心机默认保留断开的实例 30 分钟，每个实例最多缓存 64 MiB 输出。超过期限、缺失回放数据、进程重启或直连模式中断时，请先检查工作区的实际更改，再加载历史会话。程序不会自动重发整轮提示词。

### Claude 登录与排障

以下命令在工作机运行。`cc --cli` 通过 SSH 直连中心机上的 `claude`，仅用于维护。它不能与 `--daemon` 或显式设置的 `CLI_REMOTE_DAEMON=on` 一起使用。

```sh
cli-remote cc --cli --version
cli-remote cc --cli auth login
```

单独检查 SSH 和 Claude 时，可以对一次命令启用直连。此模式没有守护进程提供的进程隔离和断线重连。

```sh
CLI_REMOTE_DAEMON=off cli-remote cc doctor
```

`--daemon` 优先于 `CLI_REMOTE_DAEMON`，后者优先于 `CC_REMOTE_DAEMON`。守护模式下，SSH 负责传输，守护进程启动子进程时会移除 SSH 登录上下文和 SSH Agent 套接字，无法依赖登录时的 Agent 转发。

进程隔离不会关闭 Claude Code 自身的遥测，也不保证外部服务无法识别远程使用。工作机的项目路径、平台、系统版本、Shell、Git 状态、近期提交和适用的[项目指令](#工作机项目指令)会作为上下文发送给 Claude。详见 [Claude Code 数据使用说明](https://code.claude.com/docs/en/data-usage)。

## 诊断与维护

```sh
cli-remote doctor
cli-remote doctor --host devbox --json
cli-remote doctor --backend cc --json
cli-remote doctor --backend codex --codex-direct --json
cli-remote logs --lines 100
cli-remote cleanup
cli-remote cleanup --apply
```

三个命令都支持 `--json`，便于脚本读取。

- **中心机**的 `doctor` 检查守护进程、官方 CLI 的版本、可用的账号订阅接口和已有的 Codex 包缓存。未缓存属于正常状态，校验失败时会提示使用 `prefetch` 修复。中心机不代替工作机测试沙箱。
- **工作机**的 `doctor` 检查 SSH、中心机身份与守护进程，随后分别运行各后端的守护模式诊断。可以用 `--host` 临时指定中心机。请在项目目录运行。诊断使用本机已激活的程序，版本不一致时提示运行 `cli-remote update`。检查期间不下载或修复程序。Codex 执行包尚未安装时显示警告，执行环境、沙箱和完全访问均未测试。首次启动 Codex 后请重新检查。执行包损坏会报错，可启动 Codex 修复。已安装时实际测试工作机沙箱，Grok 和 DSH 会创建不发送提示词的诊断会话。账号检查会刷新额度，不会请求模型生成回答。
- 工作机使用 `--backend cc|codex|grok|dsh` 可将版本、账号和执行检查限定到一个后端。`--codex-direct` 用于诊断 Codex SSH 反向转发，账号查询仍依赖中心机守护进程。
- 有失败项时退出码为非零，其他可执行的检查仍会继续。订阅接口没有提供额度时显示警告。只安装了部分后端时，使用 `cli-remote cc doctor`、`cli-remote codex doctor`、`cli-remote grok doctor` 或 `cli-remote dsh doctor` 单独排查。
- **日志**只读取当前用户在本机的 `~/.local/state/cli-remote/logs/`。默认显示最近 50 条，`--lines` 可选 1 到 1000。每条记录仅含 UTC 时间、版本、事件、结果和可选的错误类别。约 1 MiB 时轮换，保留上一份。不导入系统日志或厂商原始输出。
- **清理**默认只预览。加 `--apply` 会删除不再使用的托管版本、未预留的 Codex 安装包，以及超过 7 天的废弃下载目录、断点文件、轮换日志和旧版程序。预览和执行均显示估算大小，JSON 字段为 `reclaimableBytes`。详见[磁盘清理](distribution.md#磁盘清理)。保留当前版、上一版、运行中程序、会话、机器配置和凭据。旧清单未声明 Codex 版本时保留相关缓存。中心机有活动实例、等待重连的实例或守护进程状态不明时跳过版本缓存清理。
- 在 Linux 上还会检查本用户创建超过 60 秒的 Codex 执行端点。只有记录、启动时间、程序和端点路径匹配且原父进程已经离开时，才会向残留的 `exec-server` 发送终止信号。进程退出后可再次清理端点目录。不会按进程名批量结束程序。

### 上游兼容性

`cli-remote doctor --json` 的 `upstreams` 按后端给出 `installed`、`tested`、`status` 和 `reason`。无法读取版本时省略 `installed`。判断整机是否可用请查看 `ok` 和 `checks`。例如，Codex 版本匹配的同时，工作机仍可能因系统策略无法运行沙箱。

| 状态 | 含义 |
| --- | --- |
| `verified` | Claude Code 与本次发布的测试版本一致。其他后端也接受中心机已验证的推荐。 |
| `compatible` | 版本不同，当前工作机的必要探测通过。尚未覆盖完整会话流程。 |
| `untested` | 版本未知、Claude Code 偏离实测版本，或其他后端版本不同且尚未完成探测。只警告。 |
| `incompatible` | 缺少 CLI、版本不满足要求，或必要协议能力未通过检查。 |

- 本版仅以 Claude Code `2.1.354` 为验证基线。其他版本标记为未测试，不承诺向下兼容。工作机检查中心机守护进程能否启动 CLI，并通过 SDK 读取订阅。工具替换、审批和恢复由模拟模型回归测试覆盖。
- Codex 的中心机 App Server 与工作机 Exec Server 都使用 `0.178.0`。版本不一致或无法确认时，在发送执行端点之前停止连接。请核对中心机 `cli-remote cli list` 和报告中的 `workerCodex`。升级 cli-remote 不会改动已安装的官方 CLI。
- DSH 检查中心机工具配置、账号模型、HTTP MCP、恢复能力和余额接口。中心机未安装 DSH 时，综合诊断给出警告，指定 DSH 诊断会失败。
- Grok Build 检查 ACP 版本、恢复能力、HTTP MCP、可拒绝的阻塞工具钩子和中心机工作目录。发行渠道与程序内部使用两套版本号，诊断显示运行版本，托管升级按公开版本比较。

中心机的 `upstreams` 还会报告 `source`、`recommended` 和 `updateAvailable`。诊断只读本机的已验签推荐或内嵌基线。要发现新的推荐，执行 `cli-remote cli check`。工作机与中心机的本体版本不一致会导致诊断失败，先执行 `cli-remote update` 同步工作机。[托管安装和单独升级](distribution.md#中心机托管安装)

报告中的 `bundled` 和 `paseo` 来自[兼容性清单](../compatibility.json)。Paseo 字段标明插件要求和测试版本，不要求在中心机安装 Paseo。

## 会话与数据

工作机在 `${XDG_STATE_HOME:-~/.local/state}/cli-remote/` 下保存明文记录。每个后端按 SSH 目标、工作机 UUID 和项目真实路径计算子目录。工作机改名不会改变已使用 UUID 的会话范围。恢复会话时请使用原工作机、原 SSH 目标和原项目。

升级后首次打开项目时，如果新目录不存在，程序会将当前 SSH 目标、当前主机名和项目真实路径完全匹配的旧本地目录改名。不会合并已有目录，也不会从中心机按主机名认领历史。请保留本机的 `~/.config/cli-remote/node-id`，不要复制到其他工作机。Claude 和 Grok 在中心机使用新的工作目录，旧会话能否继续还取决于上游对新目录的恢复支持。

**Claude Code** 在 `cc/<范围哈希>/` 使用独立的 `CLAUDE_CONFIG_DIR`。会话镜像保留原生格式。恢复、分叉和删除需要本地记录。独立目录不会自动读取原有 Claude 用户目录中的会话、用户级 MCP 和审批设置。可通过 ACP 客户端传入 MCP 或使用项目配置。

**Codex** 在 `codex/<范围哈希>/` 保存线程 ID 及已完成的用户和助手文本。继续对话依赖中心机的原生线程。目前仅提供 ACP 入口，暂不支持额外目录、会话分叉或删除。为减少额外请求，cli-remote 预设会话标题并关闭提示建议。自动审批仍可能发起模型请求，具体用量取决于任务和上游行为。

**DeepSeek Harness** 在 `dsh/<范围哈希>/` 记录会话 ID、标题、活动时间和已完成对话的用户与助手可见文本。导入时 `session/load` 只回放本地保存的文本给客户端，不再次发给模型。`session/resume` 只恢复中心机上下文。旧消息、附件、思考过程和工具输出不会补录。

**Grok Build** 在 `grok/<范围哈希>/` 记录会话 ID、标题和活动时间。历史由中心机 Grok 保存并在加载时回放。

## Codex 的 MCP 工具

在 ACP 客户端的 `mcpServers` 中配置 stdio 或 Streamable HTTP 服务。新建和加载会话时都需要传入。下面是 stdio 示例，请替换为项目目录和受信任程序的绝对路径。

```json
{
  "cwd": "/path/to/project",
  "mcpServers": [
    { "name": "project", "command": "/absolute/path/to/mcp-server", "args": [], "env": [] }
  ]
}
```

工作机在项目目录启动命令，也负责发出 HTTP 请求。原服务凭据保留在工作机。中心机通过临时回环地址和临时令牌访问桥接服务。工具定义、参数和结果会经过中心机，请避免在其中包含密钥。

当前支持列出和调用工具，尚未实现 MCP 资源、提示模板、SSE 及 MCP-over-ACP。中心机自身配置的 MCP 和 hooks 可能在中心机执行，建议为远程使用准备可信的独立配置。
