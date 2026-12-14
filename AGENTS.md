# cli-remote 开发约定

## 项目方向

在工作机上通过 ACP 使用中心机已登录的官方编程 Agent。中心机运行厂商 CLI，工作机持有项目并执行项目工具。cli-remote 维护两端的连接、进程生命周期、执行环境绑定、审批传递和会话隔离。模型请求、认证刷新、上下文管理和 Agent 循环交给官方上游。

先读 [README](README.md) 确认用户可见的行为和当前进度。**先实现 Codex CLI**，按 [Codex 接入方案](docs/codex.md) 验证双机执行。Claude Code 以 cc-remote 为兼容基线。Grok Build 先验证执行位置。多个后端出现实际重复后再提取公共接口。

## 上游基线

下表记录选定的项目和可复查的起点。根项目依赖由 `package.json` 和 `bun.lock` 固定，参考仓库依赖和未接入后端的源码快照仅用于比对。

| 范围 | 上游与基线 | 复用约定 |
| --- | --- | --- |
| 架构与传输 | [AkaraChen/cc-remote](https://github.com/AkaraChen/cc-remote) @ [95f5d79](https://github.com/AkaraChen/cc-remote/tree/95f5d792534bdbe20a57794645a95394b81adff2) | 从其 TypeScript / Bun 实现和测试演进。优先移植入口、SSH、消息解析、诊断与清理逻辑，按需适配可选 daemon。 |
| ACP 公共协议 | [agentclientprotocol/agent-client-protocol](https://github.com/agentclientprotocol/agent-client-protocol) · [agentclientprotocol/typescript-sdk](https://github.com/agentclientprotocol/typescript-sdk) | 前者提供协议与版本化 Schema。需要直接处理 ACP 时复用官方 `@agentclientprotocol/sdk`，cc-remote 锁定版本为 `2.14.0`。保留上游能力协商和扩展字段。 |
| Claude Code | [agentclientprotocol/claude-agent-acp](https://github.com/agentclientprotocol/claude-agent-acp) · [Claude Agent SDK](https://platform.claude.com/docs/en/agent-sdk/overview) | 对齐 cc-remote 的 `@agentclientprotocol/claude-agent-acp@0.117.1`、`@anthropic-ai/claude-agent-sdk@0.3.341` 及配套补丁。 |
| Codex CLI | [agentclientprotocol/codex-acp](https://github.com/agentclientprotocol/codex-acp) · [openai/codex](https://github.com/openai/codex) | 原型组合为 `@agentclientprotocol/codex-acp@2.14.1` 与两端 `codex-cli 0.177.4`。复用 [App Server](https://learn.chatgpt.com/docs/app-server) 和实验性的 [Exec Server](https://github.com/openai/codex/tree/rust-v0.177.4/codex-rs/exec-server)。 |
| Grok Build | [xai-org/grok-build](https://github.com/xai-org/grok-build) · [ACP 源码文档快照](https://github.com/xai-org/grok-build/blob/2bdd1d6a6369de0e8c68132ea4539e9abd9e14a8/crates/codegen/xai-grok-pager/docs/user-guide/15-agent-mode.md) | 首选官方 `grok agent stdio`。快照仅作接口参考，尚无双机验证版本。 |
| 客户端集成 | [getpaseo/paseo](https://github.com/getpaseo/paseo) · [cc-remote/paseo-plugin](https://github.com/AkaraChen/cc-remote/tree/95f5d792534bdbe20a57794645a95394b81adff2/paseo-plugin) | 保持标准 ACP 客户端可用。Paseo 插件沿用上游的 Provider 注册、连接设置与 `doctor`，不把 Paseo 设为核心运行依赖。 |

## 修改路径

1. 在本仓库根目录实现功能。`cc-remote/` 是独立的参考检出，保持原样。若本地缺少源码，使用表中固定提交比对。构建和运行不依赖参考目录。移植时记录来源，保留上游版权和许可文本。
2. 先查 `cc-remote/src/main.ts`、`platform.ts`、`ssh.ts`、`wire.ts` 及相关测试。优先使用上游公开的配置、启动钩子和协议接口。需要补丁时，记录适用版本、原因、验证方法和移除条件。
3. Claude 适配沿用 `cc-remote/patches/` 中的补丁。`cc-remote/src/main.ts` 通过 `setQueryOptionsTransform` 注册 `cc-remote/src/options.ts` 导出的 `remote`。保持文件与 Shell 工具替换、路径映射、MCP 桥接、权限提示、会话镜像和恢复语义。对照上游测试核验差异，不把 Claude 专用处理搬进公共 ACP 层。
4. Codex 通过 `CODEX_PATH` 包装启动，在中心机运行 `codex app-server`，工作机运行 `codex exec-server`。区分客户端 ACP、App Server JSON-RPC 和执行通道。`codex exec` 是非交互任务入口。注册并检查执行环境后再开始任务，恢复后也要验证每一轮的目标环境。
5. Grok 先验证新建、审批、取消与恢复，再验证读写、命令和工具的实际执行主机。仅通过 SSH 转发 ACP 标准输入输出不能证明执行已迁至工作机。

## 运行边界

- 只在中心机使用厂商登录状态。不得复制厂商凭据到工作机，不记录令牌、完整环境变量或未经脱敏的协议负载。反向转发使用受认证的回环端点，按连接清理。
- 工作机由实际运行客户端或 Paseo Daemon 的主机确定。显式区分工作机项目工具和中心机服务。执行位置无法确认、隧道断开或审批失败时停止相关操作，不在中心机静默执行项目命令，不自动降低沙箱或审批要求。
- 每个后端按中心机、工作机标识和项目隔离会话。列表、事件、恢复及删除都要校验归属，不能仅按目录名判断。不做跨机器的统一会话管理、迁移和接管。
- 保持 ACP 标准输出只含协议数据，诊断写入标准错误。避免额外调用模型生成标题、重复注入历史和断线后重复执行命令。

## 验证与升级

- 参考 `cc-remote/test/e2e/client.ts` 和 `fakessh`。使用隔离的 HOME、项目目录和模拟模型，检查协议协商、流式事件、工具执行位置、审批允许与拒绝、取消、恢复和子进程清理。
- 双机验证要覆盖真实 SSH、受限 Shell、不同工作机的同名路径、转发失败及断线重连。分别记录历史恢复与执行中续跑的结果，不把同机模拟等同于双机验收。
- 升级时检查上游发布说明、协议和补丁差异。Codex 可用 `codex app-server generate-json-schema --experimental` 比对依赖字段。更新相关锁文件、验证记录和本文基线，说明未验证的能力。
- 在根目录运行 `bun install --frozen-lockfile`、`bun run typecheck` 和 `bun test`。安装 OpenSSH 服务端后可运行 `CLI_REMOTE_TEST_SSH=1 bun test`，用临时密钥和本机回环 sshd 替换模拟 SSH。两种模式都使用模拟模型。不要把回环测试当作真实双机验收。
