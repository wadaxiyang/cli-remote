# cli-remote 的 Codex 接入方案

Codex CLI 实验版已可从源码启动，见 [README](../README.md)。Claude Code 和 Codex 共用本项目的 SSH、进程管理、MCP 工具桥接和守护进程。源码来源与维护方法见 [源码跟进记录](upstream.md)。

## 上游与边界

| 组件 | 当前测试版本 | 负责的行为 |
| --- | --- | --- |
| [@agentclientprotocol/codex-acp](https://github.com/agentclientprotocol/codex-acp) | 2.16.1 | ACP 会话、模型选择、事件、流式输出、权限交互、取消与回放 |
| [Codex CLI](https://github.com/openai/codex/tree/rust-v0.178.0) 的 [app-server](https://learn.chatgpt.com/docs/app-server) | 0.178.0 | 在中心机 A 使用现有账号，处理推理、线程存储、工具调度和权限决策 |
| 同版 Codex CLI 的 exec-server | 0.178.0 | 在工作机 B 的项目目录执行命令和文件操作，使用 B 的执行环境 |
| cli-remote | 本仓库 | 启动进程、管理隧道、绑定执行环境、隔离本机会话、保存本地副本 |

从项目根目录运行 `cli-remote codex --host A`。这是 ACP 入口，原生 Codex TUI 的审批和会话行为需要单独验证。B 不需要登录。独立版启动 ACP 前验证本机执行包，缺失或损坏时按 A 选定的版本从 npm 下载，失败后由 A 通过 SSH 提供，源码版直接定位 `node_modules` 中的原生执行器。两种方式都用当前程序启动内置的 `codex-acp`，通过 `CODEX_PATH` 连接本项目包装程序。详见[发行与更新](distribution.md)。

## 显式直连模式

v0.2.0 默认采用[守护模式](#守护模式)。以下反向转发仅用于 `cli-remote codex --direct` 或 `CLI_REMOTE_DAEMON=off`。

```text
工作机 B                                         中心机 A
acpc / Zed
    ↕ ACP
codex-acp
    ↕ CODEX_PATH 启动 cli-remote 包装程序
包装程序 ─── SSH 标准输入输出 / JSON-RPC ───────► codex app-server
                                                       │
codex exec-server ◄──── SSH 反向转发 / WebSocket ──────┤
MCP 工具桥接      ◄──── SSH 反向转发 / HTTP ──────────┘
    ↕
B 上的 shell、工作区和工具链
```

1. B 通过 `--host`、`CLI_REMOTE_HOST`、配置文件依次解析主机。沿用 SSH 参数解析和保活。每次启动使用独立连接，禁用 ControlMaster 复用。用 `doctor` 查看 A 的版本信息、账号状态和 B 端执行器注册结果。无法确认中心机版本或两端版本不一致时，在共享执行端点前停止连接。
2. 为每个 app-server 进程启动独立的 B 端 `codex exec-server`，只监听随机回环端口，使用 `--ws-auth capability-token` 和仅当前用户可读的临时令牌文件。通过 SSH 反向转发让 A 的回环地址可达 B。转发失败时终止启动。由 sshd 动态分配端口，读取 OpenSSH 的端口分配提示。进程退出时关闭本次连接和转发。
3. 将适配器的 `CODEX_PATH` 指向包装程序。包装程序在 A 运行 `CODEX_EXEC_SERVER_URL=none codex app-server --stdio`，保留受支持的启动参数。该设置在[已验证版本的默认环境提供器](https://github.com/openai/codex/blob/rust-v0.178.0/codex-rs/exec-server/src/environment_provider.rs)中关闭默认执行环境，防止漏绑时使用 A 的 shell。只允许受支持的启动方式，不能把任意参数、B 的凭据或客户端 MCP 配置直接转交给 A。
4. 捕获初始化成功响应后，通过独立请求 ID 调用 `environment/add`，传入转发地址和 `authBearerToken`，再用 `environment/info` 验证环境。成功前阻止工作请求。适配器 2.14.1 实测未单独发出 `initialized`，不能依赖收到该通知才执行注册。重启时重新注册，令牌不写入日志或会话镜像。
5. 在 `thread/start`、每次 `turn/start` 绑定当前 B 的执行环境和项目绝对路径。校验路径由 B 完成。恢复时根据本地索引查找路径，不能假定 `thread/resume` 已恢复执行环境。绑定失败时停止该轮。独立 `command/exec`、中心机预设的 MCP、hooks、子代理、文件预览等功能需要逐项验证执行位置，未确认的入口先限制使用。
6. 由上游处理模型、工具调用和审批消息。保持原有权限设置，禁止为解决连接或沙箱问题自动提升权限。连接中断后保留线程 ID，重新建立两条连接再恢复，不能盲目重发上一轮指令。已完成会话的恢复和执行中断线续跑需要分别验收。

## 权限与诊断

复用 [codex-acp 的初始模式](https://github.com/agentclientprotocol/codex-acp/blob/v2.16.1/README.md)。工作机清除外部传入的 `INITIAL_AGENT_MODE`，只从显式参数设置它。完全访问映射到 `agent-full-access`。新建和恢复时验证返回的模式。上游负责随后的模式切换和每轮的审批、沙箱参数。升级时核对 `AgentMode.isAllowedBy`、`configRequirements/read` 和会话的 `configOptions`。

工作机在 `thread/start` 和 `thread/resume` 的 `config.auto_review.timeout_ms` 中传入[单次自动审批时限](usage.md#codex-权限)，默认 600000 毫秒。该值覆盖中心机的[上游默认值](https://github.com/openai/codex/blob/rust-v0.178.0/codex-rs/core/config.schema.json#L457-L462)，保留其余策略。工作机仅跟踪当前已加载线程和运行中轮次的 `item/autoApprovalReview/started` 与 `completed`，按 `reviewId` 配对。连接记录只包含等待时间、数量、时限、过载提示和最近一次结果，不保存命令、审批理由或原始标识。Guardian 的重试使用独立的轮次 ID，不能把连接上的过载提示当成某条命令的重试倒计时。

`doctor` 不调用中心机的 `command/exec`，该接口没有工作机环境参数。完整执行另以模拟模型和真实 Codex 验证，覆盖 SSH 直连与守护模式下的 Shell 写入、只读恢复及切换权限不重放输入。回环测试共享文件系统，仍需独立双机验证完全访问模式。

## MCP 工具桥接

`src/codex/client.ts` 只接受 ACP 的 stdio 和 HTTP MCP 声明。适配器将声明转换为 `config.mcp_servers`，`src/codex/bridge.ts` 在转发 `thread/start` 和 `thread/resume` 前替换这些配置。原命令、环境变量和 HTTP 请求头保留在 B，A 只得到指向临时网关的回环 URL 和随机请求头。工具定义、输入和结果会传给 A。网关令牌仅在该进程存活期间有效。

`src/mcp/gateway.ts` 用 MCP SDK 的 Streamable HTTP 服务端处理握手，将每个会话绑定到一个服务。实际工具发现与调用由 `src/mcp/bridge.ts` 完成。stdio 在 B 的项目目录启动，HTTP 从 B 发出。仅桥接工具，不搬运 A 的用户设置、资源和提示模板。建议两个主机上的服务使用不同名称，避免配置冲突。

## 守护模式

`cli-remote init center` 在 A 安装 `cli-remoted` 包装脚本。A 首次收到工作机的 SSH 请求时按需缓存对应架构的执行包，也可[离线预下载](distribution.md#离线预下载)。B 默认使用 `cli-remote codex`。显式 `--daemon` 优先于环境变量，不能与 `--direct` 同时使用。守护模式无需 `ssh -R`。不能连接到守护进程时会报告失败，不会改在 A 执行项目命令。

1. `src/channel.ts` 经 SSH 连接 `cli-remoted attach`。A 的守护进程通过用户专用 Unix 套接字接入，按实例启动 Codex 中继及其 App Server。B 继续持有执行器和 MCP 网关。
2. `src/relay.ts` 在 A 维持两个回环监听端口。App Server 的标准输入输出、执行器 WebSocket 和 MCP HTTP 连接分开编号，通过同一条通道发送。B 只允许连接到本实例的两个工作机端口。
3. 每个实例用独立的随机密钥，在进入序号队列前对 Codex 数据使用 AES-256-GCM。密钥随初始启动请求经 SSH 传递，SQLite 中仅缓存加密后的 Codex 输出。守护进程按实例限制缓存大小。Claude 仍使用其原生逐行回放协议。
4. SSH 断开后，两端的中继和已有工具连接继续存活。重连时使用原实例 ID 和已收到的输出序号，按 A 确认的输入序号补发缺失数据，不另发模型请求。实例消失、发生序号缺口或所需输出已被清除时停止。主动关闭 ACP 会结束对应实例。

守护模式只能处理 SSH 暂时中断。工具、模型请求和上游连接有各自的超时。工作机进程退出、守护进程重启、长时间离线时不能保证继续当前轮次，应先在原项目加载历史、核对副作用。

## 会话与额度

A 保存 Codex 原生线程。B 仅索引自身创建的线程，按工作机 UUID、中心机 UUID 和项目真实路径过滤列表、加载、恢复及推送事件。暂不支持删除。同路径不同机器必须分别验证。这个索引只提供产品层隔离，拥有同一 SSH 账号的人仍可直接访问中心机历史。B 的 JSONL 记录仅含线程标识、路径和已完成的用户、助手文本，缺失的事件不会自动补齐。在线继续对话依赖 A 的原生线程。项目文件无需整库上传，模型使用的文件片段和命令结果仍会经过 A。

从 v0.2.2 开始，恢复指定的旧版 Codex 线程时，B 按原 SSH 名称、工作机 UUID 和项目真实路径定位旧索引。B 核对本地记录后，通过已验证执行环境的 App Server 连接发起内部 `thread/list`，限定单个 `includedThreadIds`、原 `cwd` 和 `archived: false`。只有返回的唯一线程同时匹配 ID 和路径时才发布索引副本，再按正常流程发送一次 `thread/resume`。检查结果不会作为会话列表返回给客户端。离线列举和新建会话不触发迁移。详见[旧会话恢复](usage.md#恢复旧版-codex-会话)。

新建会话后、返回线程 ID 前，使用 ACP `session/set_title` 设置由项目名和时间组成的标题，避免模型自动命名。关闭可选的 `CODEX_ACP_PROMPT_SUGGESTIONS`。不重复构造系统提示词或追加完整历史。以模拟请求计数验证额外调用，订阅额度差异需另行测量。

## 验证记录和后续工作

在 Linux x86_64 上运行实际发布的适配器和两个 Codex 进程，隔离 HOME 和 CODEX_HOME，使用本地模拟 Responses 服务。测试不使用真实订阅。

- `bun test` 运行协议与隔离测试、SSH 失败测试以及模拟 SSH 的端到端测试。`CLI_REMOTE_TEST_SSH=1 bun test` 将端到端测试切换为临时 OpenSSH 服务。两种模式都验证了 `doctor` 的握手和沙箱检查结果、新建、审批允许与拒绝、主动取消、文本记录、重启后列举和加载会话。握手期间的断线和转发失败由单独的模拟测试覆盖。
- 自动审批回归在中心机临时配置中设置 50 毫秒时限，模拟审批服务延迟 350 毫秒。验证新建远程会话采用 600000 毫秒，恢复同一会话时改用工作机指定的 12000 毫秒。两次均检查等待状态、批准结果和工作机实际写入次数。另用隔离的 Codex 0.178.0 App Server 将模拟审批延迟到 95 秒，确认超过上游默认的 90 秒后仍能收到批准且只执行一次。未模拟真实服务的容量恢复时间。
- 审批测试使用 `read-only` 模式并通过 `exec_command` 调用 `apply_patch`，确保项目内写入需要审批。`workspace-write` 允许这类写入，沙箱正常时可能直接执行。批准补丁、调用一次 MCP 并完成回复共请求模拟模型三次，拒绝补丁和中途取消各一次。模拟模型收到首个请求时中断 SSH，恢复后确认补丁和 MCP 工具完成，工具写入只有一次。`doctor` 没有请求模型。上游自动审批可能产生额外请求。
- 观察到 `thread/resume` 的 `environments` 为空，因此在每次 `turn/start` 重新指定工作机。Linux 沙箱预检通过时，恢复会话后切换到 `workspace-write`，验证 Shell 无需提权即可写入项目，且网络命名空间与测试进程不同。Ubuntu 24.04 按[沙箱诊断](distribution.md#沙箱诊断)配置后通过。回环测试两端共享文件系统，仍需独立双机验证执行位置。

源码版另在真实 Linux 双机环境验证了 MCP、项目隔离、恢复和 Git 写入后断线续跑。Ubuntu 24.04 工作机在管理员为测试路径临时授权后通过受限 Shell 验证，测后已撤销。后续仍需验证长时间断线和多台工作机使用同名目录。升级时用 `codex app-server generate-json-schema --experimental` 对比依赖的字段并重复上述测试。暂不维护上游 fork。
