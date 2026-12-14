# cli-remote

**在中心机登录各家的官方编程 Agent，在项目所在的工作机上读写文件、执行命令。**

cli-remote 基于 [cc-remote](https://github.com/AkaraChen/cc-remote) 扩展，计划让 Codex CLI、Claude Code 和 Grok Build 通过同一套 SSH 连接方式接入 [Agent Client Protocol（ACP）](https://github.com/agentclientprotocol/agent-client-protocol) 客户端。你可以从同一个界面选择不同的 Agent，让各家官方 CLI 负责账号认证、模型请求、工具调度和上下文管理。

> **当前进度**　项目处于设计与原型验证阶段，首个后端为 Codex CLI。仓库根目录还没有可安装的 `cli-remote` 程序。`cc-remote/` 是上游参考代码，其安装脚本和命令只适用于上游项目。

## 工作方式

假设你在 A 上登录了 Codex，在 B 上维护一个项目。你在 B 的项目目录发起任务，A 上的 Codex 决定要运行哪些测试，B 使用自己的代码、依赖和环境执行它们，再把结果返回给 Codex。换到工作机 C 时，仍可连接 A，项目和会话按工作机分开管理。

```text
工作机 B 或 C                                      中心机 A
Paseo Daemon / acpc / Zed
          ↕ ACP
     cli-remote  ──── SSH · 会话、事件和审批 ──────  已登录的官方 CLI
          ↕                                              │
     项目执行工具 ◀────── 工具请求与结果 ────────────────┘
          ↕
     文件、Shell、Git、构建与测试
```

- **中心机**保存厂商登录状态，运行所选官方 Agent，向相应厂商发起模型请求。工作机需要 SSH 访问权限，按后端需要安装执行组件，无需复制厂商的登录凭据。
- **工作机**是项目实际所在的机器。使用 [Paseo](https://github.com/getpaseo/paseo) 时，它是运行 Paseo Daemon 的主机，手机或桌面端可以只负责交互。还计划支持 [acpc](https://github.com/AkaraChen/acpc) 和 Zed 等 ACP 客户端。
- **数据与会话**按工作机和项目保存本地记录，支持从原工作机恢复。中心机仍可能保存原生会话，提示词、读取的代码片段和命令输出会经过中心机，并可能发给模型服务。项目无需整体复制到中心机。

## 后端与上游

| 后端 | 复用的上游 | 接入方式与进度 |
| --- | --- | --- |
| **Codex CLI** | [codex-acp](https://github.com/agentclientprotocol/codex-acp) · [OpenAI Codex](https://github.com/openai/codex) | 工作机运行 ACP 适配器和官方 [Exec Server](https://github.com/openai/codex/tree/rust-v0.177.4/codex-rs/exec-server)，中心机运行 [App Server](https://learn.chatgpt.com/docs/app-server)。已用同机双进程和模拟模型验证部分流程，真实双机 SSH 与受限 Shell 待验收。 |
| **Claude Code** | [cc-remote](https://github.com/AkaraChen/cc-remote) · [claude-agent-acp](https://github.com/agentclientprotocol/claude-agent-acp) · [Claude Agent SDK](https://platform.claude.com/docs/en/agent-sdk/overview) | 以 cc-remote 的行为为兼容基线，沿用其远端启动、工作机工具与 MCP 桥接、审批和会话镜像。待移植。 |
| **Grok Build** | [xai-org/grok-build](https://github.com/xai-org/grok-build) 的[官方 ACP 模式](https://github.com/xai-org/grok-build/blob/2bdd1d6a6369de0e8c68132ea4539e9abd9e14a8/crates/codegen/xai-grok-pager/docs/user-guide/15-agent-mode.md) | 复用 `grok agent stdio`。ACP 解决客户端通信，文件和命令能否在工作机执行仍需单独验证。 |

公共部分沿用 cc-remote 的 TypeScript、Bun、SSH 传输和进程管理。协议以 ACP 官方规范与 Schema 为准，通用收发和类型优先使用 [ACP TypeScript SDK](https://github.com/agentclientprotocol/typescript-sdk)。Paseo 集成从 [cc-remote 的插件](https://github.com/AkaraChen/cc-remote/tree/95f5d792534bdbe20a57794645a95394b81adff2/paseo-plugin) 起步，各后端分别注册为 Provider，界面和任务编排交给客户端。

## 范围

- 优先保留官方 Agent 的行为，尽量减少额外模型请求。具体额度消耗需要实测。
- 各后端独立维护原生会话。项目不做跨机器统一会话列表、迁移或接管，也不承诺在同一原生会话里跨厂商切换模型。
- 项目不提供模型 API 网关、订阅池或跨厂商协议转换，不自建通用 Agent 循环和多端界面。

参阅 [Codex 接入设计与验证记录](docs/codex.md) 和 [开发约定及上游版本基线](AGENTS.md)。
