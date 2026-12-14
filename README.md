# cli-remote

**在中心机登录各家的官方编程 Agent，在项目所在的工作机上读写文件、执行命令。**

cli-remote 是一个独立的 CLI，通过 SSH 把 Codex CLI 和 Claude Code 接入 [Agent Client Protocol（ACP）](https://github.com/agentclientprotocol/agent-client-protocol) 客户端。把两个后端分别注册为 Agent，就可以在同一个项目中分别使用它们。各家官方 CLI 负责认证、模型请求、工具调度和上下文管理。

> **当前进度**　Claude Code 和 Codex CLI 支持单文件启动。工作机需要 SSH，无需系统 Bun、Node.js、npm 或管理员安装权限。只发布 Linux x64 和 ARM64 两种 Lite。x64 已验证，ARM64 已交叉编译，尚未上机验证。Grok Build 和 Paseo 插件尚未接入。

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

## 快速开始

### 两端安装同一个 Lite

首次公开发布后，在中心机 A 和工作机 B 分别运行以下命令。安装脚本会按架构选择 Linux x64 或 ARM64，校验 SHA-256 后安装到当前用户的 `~/.local/bin`。离线安装、指定版本和发布步骤见[发行与更新](docs/distribution.md)。

```sh
curl -fsSL https://github.com/wadaxiyang/cli-remote/releases/latest/download/install.sh | sh
export PATH="$HOME/.local/bin:$PATH"
```

### 在 A 初始化中心机

在 A 安装并登录需要的官方 CLI，确保守护进程和非交互 SSH 能找到它。两个后端都会在远端 PATH 开头加入 `~/.local/bin`。

| 后端 | A 上的准备 | 连接要求 |
| --- | --- | --- |
| `codex` | Codex CLI 0.177.4，运行 `codex login` | 默认使用 SSH 反向转发，需保留端口分配提示。守护模式只需要 SSH 标准输入输出 |
| `cc` 或 `claude` | Claude Code ≥ 2.1.248，运行 `claude auth login` | 默认要求中心机安装并运行 `cli-remoted`，通过 SSH 连接 |

```sh
cli-remote init center
cli-remote daemon status
```

中心机下载并校验两种 Linux 架构的官方 Codex 执行包，安装用户级 `cli-remoted`，成功后保存中心机角色。重复执行会复用缓存和正在运行的服务。

### 在 B 绑定中心机

以下示例用 `devbox` 作为 A 的 SSH 别名。B 需要能够非交互式 SSH 登录 A，并有可写、可执行的用户目录和临时目录。自定义 MCP、项目工具链和 Git 由 B 提供。

```sh
cli-remote init worker --host devbox
cli-remote status

# 在项目根目录检查需要的后端
cli-remote cc doctor
cli-remote codex doctor
```

工作机通过 SSH 验证中心机，取回本机架构的 Codex 执行包并保存绑定，无需访问 npm。只用 Claude 时可在 `init worker` 命令末尾加 `--lazy`，将这次下载推迟到首次使用 Codex。`codex doctor` 会实际运行一条沙箱命令。若系统策略拒绝，检查返回非零状态并显示[沙箱诊断](docs/distribution.md#沙箱诊断)。

把以下命令分别注册到 ACP 客户端，工作目录设为 **B 上的项目根目录**。每个进程通过标准输入输出服务一个项目，客户端传入的 `cwd` 须与启动目录一致。

```sh
cli-remote codex
cli-remote cc
```

签名发行版支持在 A 运行 `cli-remote update` 统一更新。B 启动新的 ACP 会话或 `doctor` 时自动跟随 A，也可运行 `cli-remote update` 立即从 A 同步。现有会话结束后守护进程再切换版本。

主机优先级从高到低为 `--host`、`CLI_REMOTE_HOST`、工作机绑定、`~/.config/cli-remote/host`。Claude 还在通用环境变量之后读取 `CC_REMOTE_HOST`，在通用配置文件之后读取 `~/.config/cc-remote/host`。可用 `CLI_REMOTE_SSH="ssh -p 2222"` 自定义命令。Claude 在未设置该变量时沿用 `CC_REMOTE_SSH`。

### Claude Code

`cc` 的实现来自 [cc-remote 0.2.1](https://github.com/AkaraChen/cc-remote/tree/95f5d792534bdbe20a57794645a95394b81adff2)，现由本项目独立维护。后续按 [源码跟进记录](docs/upstream.md) 选择性合并上游改动。

```sh
# --cli 通过 SSH 直连中心机上的 claude，用于登录和维护
cli-remote cc --host devbox --cli --version
cli-remote cc --host devbox --cli auth login
```

常规 ACP 模式支持工作机文件与 Shell 工具、MCP 桥接、审批和会话镜像。

**工作机会话**　ACP 模式使用独立的工作机 `CLAUDE_CONFIG_DIR`，位于 `${XDG_STATE_HOME:-~/.local/state}/cli-remote/cc/<范围哈希>/`。哈希由 SSH 目标、工作机主机名和项目真实路径生成。会话镜像保留原生格式。恢复、分叉和删除要求本地存在对应记录。独立目录不会自动读取原有 Claude 用户目录中的会话、用户级 MCP 和审批设置。可通过 ACP 客户端传入 MCP，或使用上游支持的项目配置。

### Codex CLI

工作机使用版本锁定的官方 Codex 执行器，无需登录。当前只提供 ACP 入口。暂不支持额外目录、会话分叉或删除。中心机已有的 MCP 和 hooks 可能在中心机运行，试用时请使用可信的独立配置。

工作机将线程 ID 和已完成的用户、助手文本保存到 `${XDG_STATE_HOME:-~/.local/state}/cli-remote/codex/`，隔离方式与 Claude 相同。继续对话依赖中心机的原生线程。默认直连模式断开后，请先检查上一轮执行结果，再重新连接并加载会话。

两个后端的本地记录均为明文，可能包含代码和敏感内容。

### Codex 的 MCP 工具

把 stdio 或 Streamable HTTP 服务放进 ACP 客户端的 `mcpServers`，新建和加载会话时都传入。以下是工作机上的 stdio 示例，替换为你信任的程序绝对路径。

```json
{
  "cwd": "/path/to/project",
  "mcpServers": [
    { "name": "project", "command": "/absolute/path/to/mcp-server", "args": [], "env": [] }
  ]
}
```

命令在工作机项目目录启动。HTTP 请求也由工作机发出。中心机只收到临时回环地址和该服务的临时访问令牌。工具定义、调用参数和返回结果会经过中心机，请勿让工具返回密钥。当前桥接工具列表和调用，尚未实现 MCP 资源、提示模板、SSE 及 MCP-over-ACP。

### 守护进程与 SSH 断线重连

两个后端共用 `cli-remoted`。按[快速开始](#快速开始)在中心机 A 安装与工作机 B 同版本的守护进程。请保留 A 上安装时使用的可执行文件，包装脚本会按绝对路径调用它。早期的 `cc-remoted` 与本项目独立。

- **Claude** 的 ACP 会话、辅助命令和 `doctor` 默认要求守护进程。服务不可用时会报错，旧配置 `auto` 也不会回退到直连。
- **Codex** 默认使用 SSH 反向转发。加 `--daemon` 或设置 `CLI_REMOTE_DAEMON=on` 启用守护模式。

在 B 的工作项目中用与 ACP 启动时相同的参数运行 `doctor`，确认输出包含 `transport: cli-remoted`。

```sh
cli-remote cc --host devbox doctor
cli-remote codex --host devbox --daemon doctor
```

**Claude 排障**　可用 `CLI_REMOTE_DAEMON=off` 临时直连，单独检查 SSH 和 Claude CLI。旧变量 `CC_REMOTE_DAEMON=off` 仍然有效，优先级低于通用变量。`--daemon` 优先级最高。直连会话没有守护进程提供的进程隔离和断线重连，建议只对单次命令设置。

```sh
CLI_REMOTE_DAEMON=off cli-remote cc --host devbox doctor
```

**Claude 的进程与数据边界**　守护模式下，SSH 仍负责传输，中心机的守护进程负责启动 Claude 会话、ACP 辅助命令和版本检查。服务启动子进程时会移除 SSH 登录上下文和 SSH Agent 套接字，不能依赖登录时的 Agent 转发。`cc --cli` 单独走 SSH 直连，不能和 `--daemon` 或显式设置的 `CLI_REMOTE_DAEMON=on` 一起使用。

进程隔离不会关闭 Claude Code 自身的遥测，也不保证外部服务无法识别远程使用。工作机的项目路径、平台和系统版本、Shell、Git 状态、近期提交和适用的 `CLAUDE.md` 会作为上下文发送给 Claude。详见 [Claude Code 数据使用说明](https://code.claude.com/docs/en/data-usage)。

Linux 优先使用 systemd 用户服务，也可在安装时设置 `CLI_REMOTE_NO_SYSTEMD=1` 运行后台进程。管理命令在 A 上运行，支持 `daemon status`、`daemon kill <id>`、`daemon stop` 和 `daemon uninstall`。状态、套接字和回放缓存位于 `~/.cli-remote/`。

重连只覆盖工作机进程和中心机进程仍存活时的 SSH 中断。默认保留断开的实例 30 分钟，每个实例的输出缓存上限为 64 MiB。超过期限、所需输出已被清除或守护进程重启时，重新加载历史会话并核实执行结果。程序不会自动重发整轮提示词。

## 后端与上游

| 后端 | 复用的上游 | 接入方式与进度 |
| --- | --- | --- |
| **Codex CLI** | [codex-acp](https://github.com/agentclientprotocol/codex-acp) · [OpenAI Codex](https://github.com/openai/codex) | 工作机运行 ACP 适配器和官方 [Exec Server](https://github.com/openai/codex/tree/rust-v0.177.4/codex-rs/exec-server)，中心机运行 [App Server](https://learn.chatgpt.com/docs/app-server)。源码版已在双机验证真实模型、MCP、Git 写入和 SSH 重连。 |
| **Claude Code** | [cc-remote](https://github.com/AkaraChen/cc-remote) · [claude-agent-acp](https://github.com/agentclientprotocol/claude-agent-acp) · [Claude Agent SDK](https://platform.claude.com/docs/en/agent-sdk/overview) | 在 `src/claude/` 维护移植源码和配套 ACP 补丁。已验证 Shell 使用工作机环境、写入审批、拒绝、镜像与恢复。 |
| **Grok Build** | [xai-org/grok-build](https://github.com/xai-org/grok-build) 的[官方 ACP 模式](https://github.com/xai-org/grok-build/blob/2bdd1d6a6369de0e8c68132ea4539e9abd9e14a8/crates/codegen/xai-grok-pager/docs/user-guide/15-agent-mode.md) | 复用 `grok agent stdio`。ACP 解决客户端通信，文件和命令能否在工作机执行仍需单独验证。 |

公共部分沿用 cc-remote 的 TypeScript、Bun、SSH 传输和进程管理。协议以 ACP 官方规范与 Schema 为准，通用收发和类型优先使用 [ACP TypeScript SDK](https://github.com/agentclientprotocol/typescript-sdk)。Paseo 集成从 [cc-remote 的插件](https://github.com/AkaraChen/cc-remote/tree/95f5d792534bdbe20a57794645a95394b81adff2/paseo-plugin) 起步，各后端分别注册为 Provider，界面和任务编排交给客户端。

## 范围

- Codex 预设会话标题并关闭提示建议，减少额外模型请求。保留上游审批策略，自动审批仍可能发起额外模型请求。具体额度消耗需要实测。
- 各后端独立维护原生会话。项目不做跨机器统一会话列表、迁移或接管，也不承诺在同一原生会话里跨厂商切换模型。
- 项目不提供模型 API 网关、订阅池或跨厂商协议转换，不自建通用 Agent 循环和多端界面。

参阅 [Codex 接入设计与验证记录](docs/codex.md) 和 [开发约定及上游版本基线](AGENTS.md)。
