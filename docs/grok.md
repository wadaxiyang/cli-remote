# Grok Build

[返回快速开始](../README.md#快速开始) · [Paseo 设置](usage.md#paseo-插件) · [订阅额度](usage.md#订阅额度)

## 使用

中心机安装 Grok Build，运行 `grok login`。确认用户服务能在 PATH 或 `~/.local/bin` 找到 `grok`。两端都需要包含 Grok 支持的 cli-remote，中心机的守护进程也要升级。工作机无需安装 Grok。

在已经绑定的工作机项目目录运行以下命令。

```sh
cli-remote grok doctor
cli-remote usage grok
```

`doctor` 创建一个不发送提示词的 ACP 会话，检查中心机目录、HTTP MCP、工具拦截能力和工作机工具发现。成功时显示 `transport: cli-remoted` 和 `worker MCP: connected`。额度查询单独运行中心机的 `grok usage --json`。

在 Paseo 中选择 **Grok Build (Remote)**。其他 ACP 客户端将命令设为 `cli-remote`，参数设为 `["grok"]`。临时指定中心机可追加 `--host devbox`。Grok 始终使用守护进程。项目目录由启动 cli-remote 的进程决定。

## 模型列表和额度查询

在中心机或工作机运行以下命令。工作机默认使用绑定的中心机，可追加 `--host <host>` 指定其他中心机。

```sh
cli-remote models grok
cli-remote models grok --json --refresh
cli-remote usage grok --refresh
```

模型列表中的 `*` 标出启动模型，方括号标出上游返回的当前思考强度。切换模型可能沿用前一项的强度，因此只有启动模型的强度用于 Paseo 的 Default 标签。模型列表不代表每个模型都可用当前订阅发起请求。

中心机守护进程在临时目录里启动一次 Grok ACP，不加载工作机项目、工具或历史，不发送提示词。它在本机逐个查询模型选项，把结果一次返回工作机。多个工作机同时查询时共用一次探测。模型列表在内存中缓存 5 分钟，额度缓存最多 60 秒。切换账号或更改模型配置后，可先运行 `cli-remote models grok --refresh`，再刷新 Paseo 的提供商列表。

遇到网络错误、超时或服务暂时不可用时，中心机会重试一次。模型探测每次最多 20 秒，额度查询每次最多 18 秒。两次都失败时，最多保留 10 分钟内的上次成功结果，额度不会跨重置时间复用。文本输出标记 `STALE`，JSON 保留原 `observedAt` 并附上 `staleReason`。登录失效、缺少 CLI 或返回格式错误时直接报错。SSH 连接中断时无法读取中心机缓存。

## 执行与审批

1. 工作机用 `@agentclientprotocol/sdk` 接收 ACP 请求。中心机的 `cli-remoted` 在独立目录中启动 `grok agent --no-leader stdio`，官方 CLI 管理认证、模型和会话。
2. 工作机向 Grok 注册名为 `worker` 的 MCP 服务，提供 Read、Write、Edit、Bash、Glob、Grep 和 NotebookEdit。工具实现与 Claude Code 共用。ACP 客户端传入的 MCP 服务在工作机桥接，服务名加 `worker_` 前缀，下划线转为连字符。只支持字母、数字、下划线和连字符，重名时报错。服务命令、环境变量和原服务认证信息留在工作机。
3. ACP 与 MCP HTTP 共用 Codex 的加密中继。每个 MCP 地址仅监听回环接口，使用独立的随机路径和临时凭据。新建和恢复都要求 Grok 连接新端点并请求工具列表。连接失败时不能开始任务。
4. 中心机在 `PreToolUse` 回调中拒绝内置文件、终端及其他非工作机工具，保留工具发现。这个决定在中心机完成，无需等待工作机回复。审批方式由[会话权限](usage.md#会话权限)决定。实际执行前，工作机会核对单次授权的工具和参数，未匹配时重新应用当前会话的规则。取消会中止本轮工具，不影响其他会话。

工作机工具按运行用户的系统权限访问文件和执行命令。启动目录决定相对路径和会话范围。请检查绝对路径和每个命令，只连接可信中心机。工具门控依赖官方 CLI 的回调行为，不能提供操作系统级隔离。中心机的用户设置、后台服务及本地 hooks 仍由 Grok 管理。

### 官方自动审查

用 `cli-remote grok --mode auto` 开启，或在 Paseo 权限选择器中选择 **Auto review (Grok)**。从 CLI v0.1.11 和 Paseo 插件 v1.1.8 起，新会话默认开启 Auto。恢复时沿用最后保存的权限。旧格式会话在没有权限记录和配对标记时沿用 Auto。新建会话或为旧会话保存权限后，若权限记录缺失、损坏或错配，会拒绝恢复。可以在两轮对话之间切换权限。

- Grok Build 负责审查，包括决定哪些调用需要模型判断。已有授权或简单操作可能直接通过。cli-remote 不指定审查模型，也不额外请求其他模型。官方审查可能消耗额外额度。
- 工作机核对当前轮的 `PreToolUse` 模式、工具名和完整参数。只有 Grok 随后实际发出的匹配 MCP 调用才能免去二次确认，每次只匹配一次。遇到上游确认请求、缺失回调、参数截断或不匹配时，交给客户端审批。Grok 直接拦截的操作不会在工作机重试。
- `cli-remote grok doctor` 检查中心机转发支持，不调用审查模型。若提示更新中心机，需先让新版守护进程生效。

## 会话与升级

工作机仅列出在相同中心机、工作机标识和项目下创建的会话 ID、标题和活动时间。恢复走 `session/load`，由 Grok 回放历史。请重新提供客户端 MCP 配置。当前不提供跨工作机导入、删除或斜杠命令。SSH 短暂中断时，共用的守护通道按消息序号恢复。若任一端进程退出，只能尝试历史恢复。

v0.2.6 使用 ACP SDK 2.15.0，托管安装选用[公开稳定渠道](https://x.ai/cli/stable)的 1.0.116。该公开版已在 Linux x64 上通过 ACP 初始化、工作目录、恢复能力、HTTP MCP 与阻断式工具钩子检查，登录后的实际调用尚待验收。统一版的 `grok --version` 会另列 `public` 版本，托管升级按该值比较。

下列真实会话和双机验证使用 Grok Build 统一版 2.0.21。[官方源码快照](https://github.com/xai-org/grok-build/tree/2bdd1d6a6369de0e8c68132ea4539e9abd9e14a8) 中的反向 MCP 能力在该安装版本返回关闭，实际采用标准 HTTP MCP。升级时应重新检查 `initialize`、`_x.ai/hooks/run`、工具名、审批与加载行为。

- 官方 Auto 在本机使用真实 Grok 2.0.21、模拟 SSH 和隔离工作目录验证。读取工作机随机标记无需二次确认，切换到手动后拒绝读取会取消该轮。未验证真实双机上的模型审查用量。
- 真实双机验证覆盖工作机独有文件读取、`pwd`、写入比对、重启后加载和拒绝写入。中心机与工作机之间使用测试专用的 SSH 隧道。
- 本机隔离目录下以真实 Grok 验证取消和中心机内置终端被拒绝。通过 Paseo 0.21.3 Daemon 完成真实对话和额度查询。
- `test/e2e/worker-acp.test.ts` 用模拟 Grok 和真实 MCP 服务验证工具、审批、目录归属、恢复、取消及执行过程中断线重连。独立版测试使用回环 OpenSSH。尚未在真实云端推理期间断网验收。
- 公开版 1.0.116 增加了[本地模型试验](../test/e2e/grok-native.test.ts)。设置 `CLI_REMOTE_TEST_GROK` 为该版本可执行文件的绝对路径，运行 `CLI_REMOTE_TEST_SSH=1 bun test test/e2e/grok-native.test.ts`。夹具仅在隔离 HOME 中为本次进程设置无效的测试密钥，把模型端点指向临时回环服务。验证原生工具发现、工作机 Bash、人工允许与拒绝、取消后迟到的许可、Auto 收到无效决定时阻止调用，以及加载历史。断线点按实际请求或文件写入触发。未使用真实模型。
