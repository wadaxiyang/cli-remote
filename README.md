# cli-remote

简体中文 | [English](README.en.md)

**在一台机器上登录，在多台服务器上使用 Codex、Claude Code、Grok Build 和 DeepSeek Harness。**

cli-remote 通过 SSH 连接两台机器。**中心机**运行已登录的官方 CLI，负责模型请求和会话。**工作机**保存项目，用自己的依赖和工具链改代码、跑测试、查看 Git 差异。

多台工作机可以共用一台中心机，登录凭据始终留在中心机。你可以在支持 [Agent Client Protocol（ACP）](https://agentclientprotocol.com/) 的编辑器或终端客户端里分别添加 Codex、Claude Code、Grok Build 和 DeepSeek Harness。

```text
  Workstation                               Center
  ┌──────────────────────────┐              ┌──────────────────────────┐
  │ ACP client               │              │ Codex, Claude, Grok, DSH │
  │          ↕               │     SSH      │          ↕               │
  │ cli-remote               │ ◀──────────▶ │ cli-remote               │
  │          ↕               │              │          ↕               │
  │ Files · Bash · Git · MCP │              │ Login · Models · Threads │
  └──────────────────────────┘              └──────────────────────────┘
```

[快速开始](#快速开始) · [Wiki 命令速查](https://github.com/wadaxiyang/cli-remote/wiki/Commands-ZH) · [Paseo 插件](#paseo-插件) · [接入编辑器](#接入编辑器) · [使用指南](docs/usage.md) · [安装与更新](docs/distribution.md)

## 快速开始

两端都使用 Linux Lite，支持基于 glibc 的 x64 和 ARM64 系统。工作机需要能通过 SSH 非交互登录中心机，无需 root、Bun、Node.js 或厂商账号登录。

> [v0.3.5 升级说明](docs/releases/v0.3.5.md) · 修复断线重连与多工作机会话隔离问题。可在原工作机或 Paseo 中释放已断开的 Codex 实例。

> 从 v0.2.5 升级时，使用 Codex 的中心机还需将官方 CLI 更新到 `0.178.0`。工作机随 Lite 同步执行包。[升级步骤](docs/releases/v0.2.6.md#从旧版升级)

### 1. 两端安装

在中心机和工作机分别运行。脚本会选择对应架构，验证 SHA-256，并用 `gzip` 解压到 `~/.local/bin`。

```sh
curl -fsSL https://github.com/wadaxiyang/cli-remote/releases/latest/download/install.sh | sh
export PATH="$HOME/.local/bin:$PATH"
```

> 工作机无法访问 GitHub 时，可[离线安装](docs/distribution.md#部署)。开发者也可以[从源码构建](#从源码构建)。

安装后在终端运行 `cli-remote` 打开[管理首页](docs/usage.md#管理首页)。按 ↑ ↓ 选择，回车打开，Esc 返回，q 退出。首页只读本地配置，不自动连接 SSH。

首次使用可选择 **初始化与绑定**，或直接运行 `cli-remote init`。工作机先检查 SSH、中心机 ID、守护进程和厂商版本，确认后才绑定。向导默认按需安装 Codex 执行包。脚本请用下方显式命令。

### 2. 在中心机登录并初始化

只需安装和登录要使用的官方 CLI。确保中心机的用户服务和非交互 SSH 都能找到它。

| 后端 | 中心机版本 | 登录命令 |
| --- | --- | --- |
| Codex CLI | `0.178.0` | `codex login` |
| Claude Code | `2.1.354`（实测） | `claude auth login` |
| Grok Build | `1.0.116`（公开托管版）或 `2.0.21`（统一版，已验证） | `grok login` |
| DeepSeek Harness | `0.3.0-rc.4` | `dsh web` |

```sh
cli-remote init center
cli-remote daemon status
```

初始化会启动用户级守护进程 `cli-remoted`。中心机更新只安装本机架构的 Lite。其他架构的 Lite 和工作机 Codex 执行包在首次 SSH 回退时按需缓存，也可以[提前准备离线缓存](docs/distribution.md#离线预下载)。

可选的[托管安装](docs/distribution.md#中心机托管安装)会把指定 CLI 安装在中心机用户目录，复用现有登录状态。运行 `cli-remote cli install cc` 即可单独托管 Claude Code。日常终端中的原程序保持原样。

Claude ACP 在中心机通过 `/usr/bin/flock` 防止同一会话被并发写入。可在中心机启用[实验性 Linux 隔离](docs/claude-linux.md)，使用官方系统安装或托管安装。默认关闭。Lite 已内置启动器，中心机运行 `cli-remote runtime --help` 查看启用、检查、隐私策略和恢复命令。

### 3. 在工作机绑定中心机

将 `devbox` 换成中心机的 SSH 别名或 `user@host`。端口、密钥和跳板机可写入 [SSH 配置](docs/usage.md#连接中心机)。

```sh
ssh -o BatchMode=yes devbox true
cli-remote init worker --host devbox
```

工作机通过 SSH 绑定中心机，按中心机指定的版本安装本机架构的 Codex 执行包。缺少文件时优先从官方源下载（Lite 走 GitHub Releases，Codex 走 npm），失败后通过 SSH 从中心机获取。已校验的缓存可直接复用。

在中心机运行 `cli-remote update` 选择版本，工作机可运行同一命令立即同步，也可等下次启动 ACP 时同步。两端的[默认启动器](docs/distribution.md#启动器与生效版本)随生效版本一起切换。

终端会显示下载进度条、速度和已传输大小。已知文件大小时还会显示百分比和预计剩余时间。连续两秒没有收到数据时，进度条会显示等待时长。运行 `cli-remote update` 时，即使命中缓存也会显示更新步骤。设置 `CLI_REMOTE_PROGRESS=0` 可关闭进度条。

只用 Claude Code、Grok Build 或 DSH 时，在第二条命令末尾加 `--lazy`，首次启动 Codex 时再安装。工作机禁止访问公网时，设置 `CLI_REMOTE_DOWNLOAD=ssh`。

### 4. 在项目目录检查连接

进入工作机上的项目根目录，选择要使用的后端运行检查。

| 后端 | 检查连接 | ACP 客户端启动命令 |
| --- | --- | --- |
| Codex，默认守护模式，支持断线重连 | `cli-remote codex doctor` | `cli-remote codex` |
| Claude Code，默认支持重连 | `cli-remote cc doctor` | `cli-remote cc` |
| [Grok Build](docs/grok.md)，使用守护进程 | `cli-remote grok doctor` | `cli-remote grok` |
| [DeepSeek Harness](docs/dsh.md)，使用账号登录 | `cli-remote dsh doctor` | `cli-remote dsh` |
| Codex，使用 SSH 反向转发 | `cli-remote codex --direct doctor` | `cli-remote codex --direct` |

使用 `--lazy` 且尚未安装 Codex 时，检查会提示 `worker runtime: missing`。首次启动 Codex 后请重新检查。

守护模式下，完整检查结果应包含 `transport: cli-remoted`。Codex 还会在工作机实际运行沙箱命令。若系统拒绝执行，请查看[沙箱诊断](docs/distribution.md#沙箱诊断)。受信任项目可显式使用 `cli-remote codex --daemon --full-access`。这会关闭该会话的 Codex 沙箱和命令审批。[权限模式与会话切换](docs/usage.md#codex-权限)

### 项目指令

在工作机的项目根目录写一份 `AGENTS.md`，四个 ACP 后端都能使用。Claude Code 还会读取 `CLAUDE.md`，只需在里面补充 Claude 专属规则。运行 `cli-remote doctor` 可查看当前目录匹配的文件和加载方式。[目录范围、去重与会话恢复](docs/usage.md#工作机项目指令)

### 查看机器与绑定

在任一端运行 `cli-remote status`。工作机会显示绑定的 SSH 地址、中心机名称、版本和守护进程状态。中心机会列出已登记的工作机、活跃连接数、等待重连的实例数和最近联系时间。

| 位置 | 命令 | 用途 |
| --- | --- | --- |
| 中心机 | `cli-remote workers` | 查看名册及完整工作机 ID，支持 `--json` |
| 中心机 | `cli-remote workers remove <id>` | 移除一条登记，保留 SSH 权限 |
| 工作机 | `cli-remote unbind` | 解除本地绑定，并尝试从中心机移除登记 |

工作机无需常驻进程。未连接的工作机仍会保留在名册中，最近联系时间不能证明它当前在线。[名册与解绑说明](docs/distribution.md#工作机名册)

## 中心机会话历史

可选的 [cli-remote Web](history-web/README.md) 在中心机单独运行，按工作机、项目和 Paseo 工作区只读浏览已匹配的会话。仅监听本机回环地址，可通过 SSH 本地转发访问。Web 独立打包。中心机已安装标准用户服务时，`cli-remote update` 会一并更新 Web。工作机不下载 Web 包。两端从 v0.2.4 起可通过已有守护连接自动登记会话元数据。旧版和历史记录支持手动补录。

在中心机终端运行 `cli-remote web passwd` 设置或重置 [Web 账号](history-web/README.md#web-账号)。登录后 12 小时内刷新页面无需重新登录。

在 Web 侧栏的 **[夜间任务](history-web/README.md#夜间任务)** 中，可给中心机 Claude Code 添加一次性或周期任务，安排单轮和连续对话，并查看报告。默认使用独立目录，也可填写中心机已有目录并按任务开启联网检索。无需工作机在线。设置按上海时间调度，同步预览洛杉矶和多伦多时间。自动调度默认关闭。

## Paseo 插件

在**工作机**运行 [Paseo](https://github.com/getpaseo/paseo) 0.21.5 或更高版本的 Daemon，完成上面的绑定后安装插件。插件 v1.2.8 已通过 SDK 0.22.0 测试。插件以当前用户权限运行，请只启用可信来源。可以从工作机管理首页进入 **Paseo 插件**，分别检查插件、启用第三方插件、安装或更新。也可直接运行以下命令。

```sh
paseo daemon config set pluginsEnabled true
paseo plugin install github:wadaxiyang/cli-remote:paseo-plugin
paseo plugin ls cli-remote
```

CLI 使用 `0.x.x`，Paseo 插件使用 `1.x.x`，两者独立更新。通过 GitHub 安装的插件可在工作机运行 `paseo plugin update cli-remote` 单独更新。

本地开发时，将第二条命令换成在仓库根目录运行的 `paseo plugin install "$PWD/paseo-plugin"`。在桌面、网页或手机上连接工作机，打开项目，选择 **Claude Code (Remote)**、**Codex (Remote)**、**Grok Build (Remote)** 或 **DeepSeek Harness (Remote)**。四个后端默认使用守护模式。

新建会话时，打开模型选择器即可查看各远程后端的模型和可用的思考强度。可以先选模型，再选工作机项目。首次读取需要连接中心机，后续由 Paseo 缓存。[模型选择与排查](docs/usage.md#模型与思考强度)

在插件设置中为四个后端分别选择[新会话默认权限](docs/usage.md#会话权限)，也可以在 Paseo 的权限选择器里单独切换。从 CLI v0.1.11 和插件 v1.1.8 起，Grok 和 DSH 的新会话默认开启 Auto，恢复会话时沿用上次选择的权限。官方审查可能消耗额外额度。使用原生[导入会话](docs/usage.md#导入工作机会话)可以找回本工作机的 Remote 历史。

点击侧栏顶部的 **cli-remote**，不用打开项目就能查看中心机状态和活跃连接。进入 **工作机管理** 可以诊断、同步和维护工作机。新建工作区时选中 Remote 模型，输入框旁会显示中心机连接状态。[状态灯与预检](docs/usage.md#侧栏与工作机管理)

在工作区的 **Command Center** 搜索 `cli-remote`，打开 **控制面板** 查看两端版本和项目连接、诊断已启用的后端、同步更新或查看工作机日志。选中 Agent 后打开 **会话连接**，可以看到该会话的传输方式、重连状态和成功重连次数。

在 **Settings → Plugins → cli-remote** 中可以分别启停后端、开启额度预警和 Claude Code 登录提醒。主机留空即可沿用工作机绑定。[插件设置与排障](docs/usage.md#paseo-插件)

打开 Paseo 的 **Usage** 面板，或运行 `paseo usage`，可查看 Claude、Codex 和 Grok 的中心机订阅额度。在 **Usage → DeepSeek Harness (Remote)** 点按 **Total (CNY)** 旁的图钉，可把人民币余额固定到侧栏。详情保留充值和赠送余额，也可运行 `cli-remote usage dsh` 查看。[额度查询与刷新](docs/usage.md#订阅额度)

在工作区的 **Command Center → cli-remote · 工作区编排** 选择主代理和成员，保存后点击 **新建主代理**。同一工作区可以使用不同平台，也可以让同一模型分别负责实现和审查。只有主代理可以通过编排工具派工。[配置与边界](docs/usage.md#工作区编排)

## 接入编辑器

在工作机上用 ACP 客户端打开项目。客户端负责启动上表中的命令，并通过标准输入输出交换 ACP 消息。直接在终端运行这些命令会等待协议输入。

以 [Zed 自定义 Agent](https://zed.dev/docs/ai/external-agents) 为例，将以下配置合并到 `settings.json`。如果编辑器找不到 `cli-remote`，请将 `command` 改为可执行文件的绝对路径。

```json
{
  "agent_servers": {
    "Codex (remote)": {
      "type": "custom",
      "command": "cli-remote",
      "args": ["codex"]
    },
    "Claude Code (remote)": {
      "type": "custom",
      "command": "cli-remote",
      "args": ["cc"]
    },
    "Grok Build (remote)": {
      "command": "cli-remote",
      "args": ["grok"]
    },
    "DeepSeek Harness (remote)": {
      "command": "cli-remote",
      "args": ["dsh"]
    }
  }
}
```

在 Agent 面板选择 **Codex (remote)**、**Claude Code (remote)**、**Grok Build (remote)** 或 **DeepSeek Harness (remote)** 新建会话。每个进程服务一个项目，客户端传入的 `cwd` 必须与进程启动目录一致。

## 日常使用

[命令与参数速查](https://github.com/wadaxiyang/cli-remote/wiki/Commands-ZH) · [常见问题与排障](https://github.com/wadaxiyang/cli-remote/wiki/Troubleshooting-ZH)

| 你想做什么 | 在哪里运行 | 命令 |
| --- | --- | --- |
| 诊断各后端与当前机器环境 | 任一端 | `cli-remote doctor` |
| 列出当前项目或全部本机项目的会话 | 工作机 | `cli-remote sessions` 或 `cli-remote sessions --all` |
| 持续查看当前项目的连接变化 | 工作机 | `cli-remote connections --json --watch` |
| 查看最近 50 条本机事件 | 任一端 | `cli-remote logs` |
| 预览可清理的缓存和残留进程 | 任一端 | `cli-remote cleanup` |
| 执行清理 | 任一端 | `cli-remote cleanup --apply` |
| 查看 Claude 模型与思考强度 | 工作机项目目录 | `cli-remote models cc`，加 `--global` 查看不含项目偏好的列表 |
| 查看 Grok 模型与思考强度 | 任一端 | `cli-remote models grok` 或 `cli-remote models grok --refresh` |
| 查看订阅额度和重置时间 | 任一端 | `cli-remote usage` |
| 查询 DeepSeek 账号余额 | 任一端 | `cli-remote usage dsh` |
| 单独刷新一个后端 | 任一端 | `cli-remote usage grok --refresh` |
| 查看角色和绑定 | 任一端 | `cli-remote status` |
| 临时使用另一台中心机 | 工作机 | `cli-remote cc --host otherbox` |
| 查看正在运行的实例 | 中心机 | `cli-remote daemon status` |
| 更新 cli-remote 和已启用的托管组件 | 中心机 | `cli-remote update` |
| 查看各家 CLI 的来源与推荐版本 | 中心机 | `cli-remote cli list` |
| 刷新签名推荐清单 | 中心机 | `cli-remote cli check` |
| 托管安装指定 CLI | 中心机 | `cli-remote cli install grok` |
| 单独更新指定 CLI | 中心机 | `cli-remote cli update grok` |
| 批量更新已安装的 CLI | 中心机 | `cli-remote cli update --all` |
| 回滚指定 CLI | 中心机 | `cli-remote cli rollback grok` |
| 立即同步中心机的版本 | 工作机 | `cli-remote update` |

诊断、事件和清理命令均支持 `--json`。[诊断与维护](docs/usage.md#诊断与维护)

运行 `cli-remote doctor --json` 可以查看各后端的已安装版本、[测试基线](compatibility.json)和[兼容性判断](docs/usage.md#上游兼容性)。版本、账号和沙箱分别检查。仓库每天通过 [GitHub Actions](.github/workflows/upstreams.yml) 跟踪上游变化，工作机无需访问软件仓库。

工作机启动 ACP 时自动同步版本。`doctor` 只诊断当前安装，缺少 Codex 执行包时会提示尚未测试执行环境，检查期间不下载程序。升级或回滚时，工作机会自动断开空闲连接。正在执行或等待审批的任务结束后，守护进程再切换版本。详见[版本管理与回滚](docs/distribution.md#更新)。

### 执行位置与数据

- **项目工具**在工作机读写文件、执行 Shell 命令、调用 Git 和客户端提供的 MCP 工具。中心机已有的 MCP 和 hooks 仍可能在中心机执行。
- **模型请求**由中心机上的官方 CLI 发出。提示词、读取的代码片段和工具输出会经过中心机，并可能发送给模型服务。
- **会话**按后端、中心机、工作机和项目隔离。请在原工作机恢复会话。本地记录为明文，中心机也可能保存原生会话。
- **断线重连**时，接回执行中的任务需要两端进程仍在运行且回放数据完整。守护进程默认保留断开连接的实例 30 分钟。中心机重启后，工作机 ACP 进程仍在且原会话历史可用时，Paseo 的四个 Remote 后端可在下次发送时自动恢复历史。已提交的消息不会重发。详见[重连条件](docs/usage.md#守护进程与断线重连)和[会话存储](docs/usage.md#会话与数据)。
- **Codex 会话被占用**时，在原工作机的项目目录运行 `cli-remote codex recovery <session-id>`，或在 Paseo 的 **会话连接** 里选择 **检查 Codex 会话**。只有能核实归属且已断开的独占实例才允许[确认结束并恢复历史](docs/usage.md#codex-会话被占用)。

## 从源码构建

在装有 [Bun](https://bun.sh/)、GCC 和静态 libc 的 Linux 机器上执行。交叉编译需要[目标工具链](docs/distribution.md#构建)。构建产物可以复制到同架构的其他机器，开发构建不支持签名更新。

```sh
git clone https://github.com/wadaxiyang/cli-remote.git
cd cli-remote
bun install --frozen-lockfile
bun run build
install -Dm755 dist/cli-remote "$HOME/.local/bin/cli-remote"
export PATH="$HOME/.local/bin:$PATH"
```

Linux x64 已通过运行测试，ARM64 已交叉编译，尚待原生验证。开发和测试步骤见 [AGENTS.md](AGENTS.md)。断线注入、长时间测试与四后端验证范围见[可靠性报告](docs/reliability-report.md)。

## 架构与上游

cli-remote 基于 [cc-remote](https://github.com/AkaraChen/cc-remote) 的 SSH 传输、进程管理和 Claude Code 实现独立维护。项目复用 [ACP TypeScript SDK](https://github.com/agentclientprotocol/typescript-sdk)，由各家官方 CLI 管理登录、模型调用和上下文。

| 后端 | 上游与实现 |
| --- | --- |
| Codex CLI | [codex-acp](https://github.com/agentclientprotocol/codex-acp) 对接 [OpenAI Codex](https://github.com/openai/codex)。中心机运行 App Server，工作机运行 Exec Server。详见[接入设计](docs/codex.md)。 |
| Claude Code | [claude-agent-acp](https://github.com/agentclientprotocol/claude-agent-acp) 与 [Claude Agent SDK](https://platform.claude.com/docs/en/agent-sdk/overview) 负责会话和工具调度。详见[源码跟进记录](docs/upstream.md)。 |
| Grok Build | [Grok Build](https://github.com/xai-org/grok-build) 通过 `grok agent --no-leader stdio` 运行，复用工作机 MCP 工具和加密通道。详见[接入与验证](docs/grok.md)。 |
| DeepSeek Harness | [官方 ACP](https://github.com/deepseek-ai/deepseek-harness) 使用中心机的 DeepSeek 账号，复用 Grok 的工作机工具桥接。详见[接入与验证](docs/dsh.md)。 |

[MIT License](LICENSE)
