# cli-remote 的 Codex 接入方案

Codex CLI 实验版已可从源码启动，见 [README](../README.md)。保留 Claude Code 和 Grok Build 的接入位置，等第二个后端落地再提取公共接口。各工作机独立管理会话，不做跨机器列表、迁移和接管。

## 上游与边界

沿用 [cc-remote 95f5d79](https://github.com/AkaraChen/cc-remote/tree/95f5d792534bdbe20a57794645a95394b81adff2) 的 Bun、TypeScript、ACP 入口、可执行文件包装和 SSH 传输。以当前仓库根目录为实现位置，保留 `cc-remote/` 供比较。移植代码时保留 MIT 版权声明和许可文本，记录基线提交。运行和构建不依赖这个参考目录。

| 组件 | 首轮验证版本 | 负责的行为 |
| --- | --- | --- |
| [@agentclientprotocol/codex-acp](https://github.com/agentclientprotocol/codex-acp) | 2.14.1 | ACP 会话、模型选择、事件、流式输出、权限交互、取消与回放 |
| [Codex CLI](https://github.com/openai/codex/tree/rust-v0.177.4) 的 [app-server](https://learn.chatgpt.com/docs/app-server) | 0.177.4 | 在中心机 A 使用现有账号，处理推理、线程存储、工具调度和权限决策 |
| 同版 Codex CLI 的 exec-server | 0.177.4 | 在工作机 B 的项目目录执行命令和文件操作，使用 B 的执行环境 |
| cli-remote | 本仓库 | 启动进程、管理隧道、绑定执行环境、隔离本机会话、保存本地副本 |

首版终端入口沿用 cc-remote 的 ACP 用法。从项目根目录运行 `bun --no-env-file /path/to/cli-remote/src/main.ts codex --host A`，具体客户端兼容性待验证。原生 Codex TUI 直连属于另一种入口，不能把 ACP 的审批和会话验证结论直接套用过去。B 需要可运行的 Codex 二进制，当前直接依赖 `@openai/codex`，无须在 B 登录。打包要验证原生可执行文件的分发，单独编译 Bun 入口不会自动包含它。

## 两条连接

```text
工作机 B                                         中心机 A
acpc / Zed
    ↕ ACP
codex-acp
    ↕ CODEX_PATH 启动 cli-remote 包装程序
包装程序 ─── SSH 标准输入输出 / JSON-RPC ───────► codex app-server
                                                       │
codex exec-server ◄──── SSH 反向转发 / WebSocket ──────┘
    ↕
B 上的 shell、工作区和工具链
```

1. B 通过 `--host`、`CLI_REMOTE_HOST`、配置文件依次解析主机。沿用 SSH 参数解析和保活。每次启动使用独立连接，禁用 ControlMaster 复用。用 `doctor` 查看 A 的版本信息、账号状态和 B 端执行器注册结果。版本一致性需另行确认。
2. 为每个 app-server 进程启动独立的 B 端 `codex exec-server`，只监听随机回环端口，使用 `--ws-auth capability-token` 和仅当前用户可读的临时令牌文件。通过 SSH 反向转发让 A 的回环地址可达 B。转发失败时终止启动。由 sshd 动态分配端口，读取 OpenSSH 的端口分配提示。进程退出时关闭本次连接和转发。
3. 将适配器的 `CODEX_PATH` 指向包装程序。包装程序在 A 运行 `CODEX_EXEC_SERVER_URL=none codex app-server --stdio`，保留受支持的启动参数。该设置在[已验证版本的默认环境提供器](https://github.com/openai/codex/blob/rust-v0.177.4/codex-rs/exec-server/src/environment_provider.rs)中关闭默认执行环境，防止漏绑时使用 A 的 shell。只允许受支持的启动方式，不能把任意参数、B 的凭据或客户端 MCP 配置直接转交给 A。
4. 捕获初始化成功响应后，通过独立请求 ID 调用 `environment/add`，传入转发地址和 `authBearerToken`，再用 `environment/info` 验证环境。成功前阻止工作请求。适配器 2.14.1 实测未单独发出 `initialized`，不能依赖收到该通知才执行注册。重启时重新注册，令牌不写入日志、会话镜像或重放队列。
5. 在 `thread/start`、每次 `turn/start` 绑定当前 B 的执行环境和项目绝对路径。校验路径由 B 完成。恢复时根据本地索引查找路径，不能假定 `thread/resume` 已恢复执行环境。绑定失败时停止该轮。独立 `command/exec`、MCP、hooks、子代理、文件预览等功能需要逐项验证执行位置，未确认的入口先限制使用。
6. 由上游处理模型、工具调用和审批消息。保持原有权限设置，禁止为解决连接或沙箱问题自动提升权限。连接中断后保留线程 ID，重新建立两条连接再恢复，不能盲目重发上一轮指令。已完成会话的恢复和执行中断线续跑需要分别验收。

## 从 cc-remote 移植

| 原文件 | 处理方式 |
| --- | --- |
| `src/main.ts`、`src/platform.ts` | 从已有入口改名并加入后端选择。沿用主机配置、诊断、包装程序和子进程清理。把 `CLAUDE_CODE_EXECUTABLE` 换成 `CODEX_PATH`，启动上游 ACP 进程。 |
| `src/ssh.ts`、`src/wire.ts` | 复用 `splitArgs`、shell 引用和行解析。分离 Claude 工作目录和历史上传逻辑，加入反向转发的建立与清理。 |
| `src/options.ts`、`src/proxy.ts` | 保留启动配置与双向流代理的职责。Codex 分支仅处理注册、路径和环境绑定、会话归属等必要字段，普通事件透传。按固定版本的协议核对所需字段。 |
| `src/sessions.ts` | 保留本地镜像的职责。使用上游 `item/completed` 事件，按中心机、工作机标识和项目保存本机索引及记录，避免直接写入 Codex 私有数据库。 |
| `src/tools.ts`、`src/names.ts`、`src/prompt.ts`、`src/bridge.ts`、`src/mcp.ts`、`src/oauth.ts` | 留作 Claude 接入参考。Codex 优先使用原生执行器，不移植 Claude 工具定义、提示词和权限匹配器。 |
| `src/channel.ts`、`src/daemon*.ts`、`src/spool.ts` | 第二阶段复用。原有协议只恢复标准输入输出，需同时恢复执行通道并验证不会重复执行。 |
| `test/e2e/fakessh`、`test/e2e/client.ts`、探测与协议测试 | 从已有测试改起，隔离两端 HOME 和 CODEX_HOME，改用本地模拟模型。反向转发必须另做真实 SSH 测试。 |

## 会话与额度

A 保存 Codex 原生线程。B 仅索引自身创建的线程，按工作机主机名、中心机 SSH 目标和项目真实路径过滤列表、加载、恢复及推送事件。暂不支持删除。共用状态目录时需使用不同主机名。同路径不同机器必须分别验证。这个索引只提供产品层隔离，拥有同一 SSH 账号的人仍可直接访问中心机历史。B 的 JSONL 记录仅含线程标识、路径和已完成的用户、助手文本，缺失的事件不会自动补齐。在线继续对话依赖 A 的原生线程。项目文件无需整库上传，模型使用的文件片段和命令结果仍会经过 A。

新建会话后、返回线程 ID 前，使用 ACP `session/set_title` 设置由项目名和时间组成的标题，避免模型自动命名。关闭可选的 `CODEX_ACP_PROMPT_SUGGESTIONS`。不重复构造系统提示词或追加完整历史。以模拟请求计数验证额外调用，订阅额度差异需另行测量。

## 验证记录和后续工作

在 Linux x86_64 上运行实际发布的适配器和两个 Codex 进程，隔离 HOME 和 CODEX_HOME，使用本地模拟 Responses 服务。测试不使用真实订阅。

- `bun test` 运行协议与隔离测试、SSH 失败测试以及模拟 SSH 的端到端测试。`CLI_REMOTE_TEST_SSH=1 bun test` 将端到端测试切换为临时 OpenSSH 服务。两种模式都通过了 `doctor`、新建、审批允许与拒绝、主动取消、文本记录、重启后列举和加载会话。握手期间的断线和转发失败由单独的模拟测试覆盖。
- 测试使用 `workspace-write` 模式并通过 `exec_command` 调用 `apply_patch`。观察到 `thread/resume` 的 `environments` 为空，因此在每次 `turn/start` 重新指定工作机。批准补丁后完成回复共调用两次模拟模型，拒绝补丁和中途取消各一次。`doctor` 没有请求模型。上游自动审批可能产生额外请求。
- 回环测试的两端共享同一文件系统，补丁落盘不足以证明异机执行位置。当前环境限制了 bubblewrap 的命名空间操作，受限 Shell 尚未通过。不要通过自动放宽沙箱来解决此问题。

下一步用真实双机验证仅 B 存在的项目路径、受限 Shell 的主机身份、文件读写、审批、同路径不同工作机和执行中断线。暂不自动续跑。后续再验证可选守护进程和发布包。升级时用 `codex app-server generate-json-schema --experimental` 对比依赖的字段并重复上述测试。暂不维护上游 fork。
