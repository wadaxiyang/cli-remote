# cli-remote 开发约定

## 项目方向

在工作机上通过 ACP 使用中心机已登录的官方编程 Agent。中心机运行厂商 CLI，工作机持有项目并执行项目工具。cli-remote 维护两端的连接、进程生命周期、执行环境绑定、审批传递和会话隔离。模型请求、认证刷新、上下文管理和 Agent 循环交给官方上游。

先读 [README](README.md) 确认用户可见的行为和当前进度。Codex CLI、Claude Code、Grok Build 和 DeepSeek Harness 已接入，按 [Codex 接入方案](docs/codex.md) 验证双机执行。Claude Code 和公共传输层在本仓库独立维护。Grok Build 见[接入与验证](docs/grok.md)。多个后端出现实际重复后再提取公共接口。

## 上游基线

下表记录选定的项目和可复查的起点。根项目依赖由 `package.json` 和 `bun.lock` 固定，cc-remote 的提交号记录源码移植起点。安装、运行、测试和发布均不依赖它的仓库、包或可执行文件。

| 范围 | 上游与基线 | 复用约定 |
| --- | --- | --- |
| 架构与传输 | [AkaraChen/cc-remote](https://github.com/AkaraChen/cc-remote) @ [95f5d79](https://github.com/AkaraChen/cc-remote/tree/95f5d792534bdbe20a57794645a95394b81adff2) | 按 [源码跟进记录](docs/upstream.md) 比对差异，选择性移植。共享工作机进程、SSH、协议解析、MCP 和守护进程。 |
| ACP 公共协议 | [agentclientprotocol/agent-client-protocol](https://github.com/agentclientprotocol/agent-client-protocol) · [agentclientprotocol/typescript-sdk](https://github.com/agentclientprotocol/typescript-sdk) | 前者提供协议与版本化 Schema。需要直接处理 ACP 时复用官方 `@agentclientprotocol/sdk`，本项目锁定版本为 `2.15.0`。保留上游能力协商和扩展字段。 |
| Claude Code | [agentclientprotocol/claude-agent-acp](https://github.com/agentclientprotocol/claude-agent-acp) · [Claude Agent SDK](https://platform.claude.com/docs/en/agent-sdk/overview) | Claude Code 测试基线为 `2.1.354`。本项目使用 `@agentclientprotocol/claude-agent-acp@0.119.0`、`@anthropic-ai/claude-agent-sdk@0.3.353` 及配套补丁。 |
| Codex CLI | [agentclientprotocol/codex-acp](https://github.com/agentclientprotocol/codex-acp) · [openai/codex](https://github.com/openai/codex) | 当前组合为 `@agentclientprotocol/codex-acp@2.16.1` 与两端 `codex-cli 0.178.0`。复用 [App Server](https://learn.chatgpt.com/docs/app-server) 和实验性的 [Exec Server](https://github.com/openai/codex/tree/rust-v0.178.0/codex-rs/exec-server)。 |
| Grok Build | [xai-org/grok-build](https://github.com/xai-org/grok-build) · [ACP 源码文档快照](https://github.com/xai-org/grok-build/blob/2bdd1d6a6369de0e8c68132ea4539e9abd9e14a8/crates/codegen/xai-grok-pager/docs/user-guide/15-agent-mode.md) | 官方 `grok agent --no-leader stdio`，公开托管版为 1.0.116，统一版 2.0.21 已通过 Linux x64 双机验证。以实际 ACP 能力协商为准。 |
| DeepSeek Harness | [deepseek-ai/deepseek-harness](https://github.com/deepseek-ai/deepseek-harness) | 官方 `dsh --profile acp`，基线 `0.3.0-rc.4`。使用中心机账号，复用 Grok 的工作机 MCP 和会话隔离。 |
| 客户端集成 | [getpaseo/paseo](https://github.com/getpaseo/paseo) · [cc-remote/paseo-plugin](https://github.com/AkaraChen/cc-remote/tree/95f5d792534bdbe20a57794645a95394b81adff2/paseo-plugin) | 保持标准 ACP 客户端可用。`paseo-plugin/` 独立维护，基于 `@getpaseo/plugin@0.22.0` 使用命令式 ACP Provider，保留项目目录隔离，不把 Paseo 设为核心运行依赖。 |

## 修改路径

1. 只维护本项目源码。保留 MIT 版权声明。按 `docs/upstream.md` 比较新旧上游提交，记录采纳的改动和测试。不要将 cc-remote 恢复为依赖、子模块、嵌套检出或外部程序。
2. 入口在 `src/main.ts`。共享代码在 `src/adapter.ts`、`platform.ts`、`wire.ts`、`ssh.ts`、`mcp/`、`channel.ts`、`daemon*.ts` 和 `spool.ts`。修改重连逻辑时同时验证四个后端。不得在重连时重新创建已确认的实例、跳过消息序号或重发已确认的输入。
3. Claude 由 `src/claude/server.ts` 通过 `setQueryOptionsTransform` 注册 `options.ts` 的 `remote`。保留文件与 Shell 工具替换、路径映射、权限、MCP 和会话镜像行为。根目录 `patches/` 中对 `claude-agent-acp@0.119.0` 的补丁由 Bun 应用。待上游提供等价的查询转换和权限语义后再移除。升级时核对 `test/claude/probe.test.ts` 和端到端审批。
4. Codex 通过 `CODEX_PATH` 包装启动，在中心机运行 `codex app-server`，工作机运行 `codex exec-server`。区分客户端 ACP、App Server JSON-RPC 和执行通道。`codex exec` 是非交互任务入口。注册并检查执行环境后再开始任务，恢复后也要验证每一轮的目标环境。MCP 命令、环境变量和原服务凭据留在工作机。Codex 默认使用守护模式。仅显式 `--direct` 或 `CLI_REMOTE_DAEMON=off` 使用 SSH 反向转发。守护模式通过 `src/relay.ts` 同时保持 RPC、执行和 MCP 连接。
5. Grok 由 `src/worker-acp/server.ts` 使用官方 ACP SDK 和工作机 MCP，`src/grok/policy.ts` 在中心机处理 PreToolUse。先验证新建、审批、取消与恢复，再验证读写、命令和工具的实际执行主机。仅通过 SSH 转发 ACP 标准输入输出不能证明执行已迁至工作机。
6. DSH 复用 `src/worker-acp/server.ts`。中心机通过 `src/dsh/profile.ts` 检查合并配置，工作机只接受账号通道的模型。不得回退 API Key 或中心机项目工具。恢复使用 `session/resume`，验证方法见 [DSH 接入](docs/dsh.md)。

## 构建与分发

- 只发布 Linux x64 与 ARM64。两端共用同一套 Lite，`init center` 不预取执行包，中心机更新只安装本机架构的 Lite。其他架构的 Lite 与工作机 Codex 包在 SSH 回退或显式 `prefetch` 时按需校验和缓存。`init worker --host` 和 `update` 通过 SSH 取得中心机选定的签名清单。初始化成功后才写入角色与绑定。只有中心机决定版本和回滚。修改安装或发布时同步验证 `install.sh`、`scripts/build.ts` 与 `.github/workflows/release.yml` 的资产名和校验文件。
- 按 [发行与更新](docs/distribution.md) 验证独立版。工作机仅需可执行的用户目录和已有 SSH 客户端，不能隐式依赖全局 Bun、Node.js、npm、apt 或工作机外网。工作机先复用缓存，缺失时按签名清单和内嵌锁文件从 GitHub Releases、npm 取指定文件，失败回退 SSH。`CLI_REMOTE_DOWNLOAD=ssh` 跳过公网。禁止在工作机查询最新版本。Claude 启动不触发 Codex 安装。
- 发布时保留 Ed25519 签名、双端校验、版本隔离、原子切换和空闲重载。私钥只放在发布环境，不能进入仓库、程序或发行目录。跨平台构建成功与原生运行通过要分别记录。
- 修改打包、更新、daemon 或执行器时，另跑 `bun run test:standalone`。`doctor` 不下载或切换程序，执行包未安装时警告并标明未测试，损坏时报错。Linux 上已安装 Codex 的 `doctor` 必须验证真实沙箱。失败时保留诊断并返回非零状态，仅在明确选择完全访问且其预检通过时，将沙箱失败降为警告。切换当前会话的权限须用户确认，不重放命令，不改其他会话或工作机默认值。

## 运行边界

- 只在中心机使用厂商登录状态。不得复制厂商凭据到工作机，不记录令牌、完整环境变量或未经脱敏的协议负载。反向转发使用受认证的回环端点，按连接清理。
- 工作机由实际运行客户端或 Paseo Daemon 的主机确定。显式区分工作机项目工具和中心机服务。执行位置无法确认、隧道断开或审批失败时停止相关操作，不在中心机静默执行项目命令，不自动降低沙箱或审批要求。
- 每个后端按中心机、工作机标识和项目隔离会话。列表、事件、恢复及删除都要校验归属，不能仅按目录名判断。不做跨机器的统一会话管理、迁移和接管。
- Claude 会话、ACP 辅助调用和版本检查默认必须由中心机 `cli-remoted` 启动，服务不可用时直接报错。仅显式设置 `CLI_REMOTE_DAEMON=off` 或兼容变量 `CC_REMOTE_DAEMON=off` 时允许直连排障。`--daemon` 优先于环境变量。`cc --cli` 保留独立的 SSH 登录维护入口。保持 SSH 登录环境和转发的 Agent 套接字与守护进程的任务隔离。回归测试要校验实际父进程和服务不可用时的行为。
- 保持 ACP 标准输出只含协议数据，诊断写入标准错误。避免额外调用模型生成标题、重复注入历史和断线后重复执行命令。

## 验证与升级

- [GitHub Wiki](https://github.com/wadaxiyang/cli-remote/wiki) 的独立仓库为 `git@github.com:wadaxiyang/cli-remote.wiki.git`。公开命令或参数变化时，对照 `cli-remote --help` 核对 `Commands-ZH.md` 和 `Commands-EN.md`，同时检查快速开始与排障示例。发布文档时保留双语导航和现有页面地址。

- CLI 使用 `0.x.x`，Paseo 插件使用 `1.x.x`，两者独立编号。插件版本与其 `package-lock.json` 保持一致，CLI 的发布标签与根目录 `package.json` 保持一致。修改 Paseo 插件时在 `paseo-plugin/` 中运行 `npm ci`、`npm run typecheck` 和 `npm test`。按 [跟进记录](docs/upstream.md#paseo-插件) 检查真实 SDK 的工作目录与配置变更。
- 参考 `test/e2e/client.ts` 和 `test/e2e/fakessh`。使用隔离的 HOME、项目目录和模拟模型，检查协议协商、流式事件、工具执行位置、审批允许与拒绝、取消、恢复和子进程清理。
- 双机验证要覆盖真实 SSH、受限 Shell、不同工作机的同名路径、转发失败及断线重连。分别记录历史恢复与执行中续跑的结果，不把同机模拟等同于双机验收。
- [compatibility.json](compatibility.json) 记录官方 CLI、内置依赖、Paseo 和源码基线。升级时同步更新清单和验证记录。安装后运行 `bun run check:deps`，确保两个适配器与项目根目录使用同一份公共 ACP SDK，Claude Agent SDK 和 Codex CLI 均满足适配器的依赖范围。运行 `bun scripts/check-protocols.ts` 检查 Codex 接口。候选升级只在一次性环境试装，不能让工作机联网查询上游版本。
- 升级时检查上游发布说明、协议和补丁差异。Codex 可用 `codex app-server generate-json-schema --experimental` 比对依赖字段。更新相关锁文件、验证记录和本文基线，说明未验证的能力。
- 在根目录运行 `bun install --frozen-lockfile`、`bun run typecheck` 和 `bun test`。安装 OpenSSH 服务端后可运行 `CLI_REMOTE_TEST_SSH=1 bun test`，用临时密钥和本机回环 sshd 替换模拟 SSH。两种模式都使用模拟模型。运行 `bun run test:cc` 执行移植后持续维护的回归测试。不要把回环测试当作真实双机验收。
