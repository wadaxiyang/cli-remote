# 连接、会话与工具

[返回快速开始](../README.md#快速开始) · [安装与更新](distribution.md) · [Codex 接入设计](codex.md)

## 连接中心机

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

两条命令均应成功退出。只想临时连接另一台中心机时，使用 `cli-remote cc --host otherbox doctor`。要更换默认绑定，重新运行 `init worker`。变更 SSH 别名也会改变本地会话的查找范围。

主机按以下顺序选取，前面的设置优先。

1. `--host`
2. `CLI_REMOTE_HOST`，Claude 还会检查 `CC_REMOTE_HOST`
3. `init worker` 保存的绑定
4. `~/.config/cli-remote/host`，Claude 还会检查 `~/.config/cc-remote/host`

使用 `CLI_REMOTE_SSH="ssh -p 2222"` 可自定义 SSH 命令。Claude 在该变量未设置时读取 `CC_REMOTE_SSH`。

## Paseo 插件

按 [README](../README.md#paseo-插件) 在工作机安装插件。每台工作机各安装一次，连接到同一台 Paseo Daemon 的设备共享插件配置。中心机只需要 cli-remote 和所用的官方 CLI。

在 **Settings → Plugins → cli-remote** 保存配置，或通过 Command Center 搜索 `cli-remote`。新会话会读取刚保存的设置，已打开的会话继续使用原来的进程。

| 设置 | 作用 |
| --- | --- |
| Center host | 临时指定本插件使用的中心机。留空时沿用工作机配置。 |
| SSH command | 可选，设置 `CLI_REMOTE_SSH`。端口和密钥建议放进 SSH 配置文件。 |
| Worker executable | 默认从 PATH、`~/.local/bin` 和 `~/.bun/bin` 寻找 `cli-remote`，也可指定绝对路径。 |
| Providers | 分别控制 Claude Code、Codex 和 [Grok Build](grok.md) 的新会话及额度展示。 |
| Codex daemon mode | 默认开启。关闭后 Codex 改用 SSH 反向转发。Claude 和 Grok 始终通过守护进程运行。 |
| Check | 中心机检查核对角色、协议和版本。各后端的检查在工作机用户主目录运行 `doctor`，项目目录仍需在实际会话中验证。 |
| Sync | 仅已绑定的工作机可用。按插件指定的主机通过 SSH 同步 cli-remote，保留原绑定。启动文件版本与会话实际使用的签名版本可能不同。 |

插件更新与 cli-remote 更新分开进行。Git 安装用 `paseo plugin update cli-remote`，本地目录开发用 `paseo plugin reload cli-remote`。遇到问题时先检查以下命令的输出。

```sh
paseo plugin ls cli-remote
paseo plugin logs cli-remote
paseo provider diagnostic cli-remote-cc
paseo provider diagnostic cli-remote-codex
paseo provider diagnostic cli-remote-grok
```

若插件显示 `disabled`，请确认 Paseo 已启用第三方插件。若出现 `ACP connection closed`，请用运行 Paseo Daemon 的用户检查 `cli-remote status`、SSH 和相应后端的 `doctor`。诊断与同步需要本次插件配套的 cli-remote 版本。

## 订阅额度

在已初始化的中心机或工作机运行。工作机通过 SSH 查询绑定的中心机，可用 `--host` 临时指定另一台。两端都需要支持额度查询的版本，中心机需要运行新版 `cli-remoted`。即使 Codex 会话使用 SSH 直连，额度查询仍走守护进程。

```sh
cli-remote usage
cli-remote usage cc
cli-remote usage grok
cli-remote usage codex --host devbox
cli-remote usage --json
cli-remote usage --refresh
```

- 每个后端显示套餐名、读取时间、已用与剩余百分比，以及上游提供的重置时间。终端按本地时区显示重置时间。仅有周额度时只显示周额度，同时有 5 小时和一周两个周期时分别显示。模型或功能单独计量时可能还有额外的行。不同周期、模型和工作机之间的百分比不能相加。
- 数据来自中心机登录账号。Claude 使用 Agent SDK 的实验性 `get_usage` 接口并跳过历史扫描，Codex 使用 App Server 的 `account/rateLimits/read`，Grok Build 使用官方 `grok usage --json`。查询不发送提示词，不创建项目任务。API Key、未登录、旧版 CLI 或不返回额度的订阅可能无法提供数据。
- 中心机按后端合并并发请求，成功结果在内存中最多缓存 60 秒，到达重置时间提前失效。切换账号后可用 `--refresh` 立即重查。Paseo 的 **Usage** 面板或 `paseo usage` 只列出插件已启用的远程后端，使用插件配置的主机和 SSH 设置。可在面板刷新或运行 `paseo usage --refresh`。
- `--json` 按请求返回 `cc`、`codex`、`grok` 中指定的后端，默认返回全部。当 `status` 为 `available` 时，`windows` 中包含 `usedPct`、`remainingPct` 和 `resetsAt`（UTC 或 `null`）。`observedAt` 是中心机读取时间。无法获取额度时返回 `unavailable` 或 `error` 和 `reason`。只要一个后端可用就退出 0，全部不可用时退出 1。连接失败时检查标准错误和 `cli-remote daemon status`。

## 守护进程与断线重连

中心机运行 `cli-remoted`，状态、套接字和回放缓存保存在 `~/.cli-remote/`。默认优先使用 systemd 用户服务。需要后台进程时可运行 `CLI_REMOTE_NO_SYSTEMD=1 cli-remote init center`。请保留安装时的 Lite 路径，守护进程入口会按绝对路径调用它。

| 在中心机运行 | 作用 |
| --- | --- |
| `cli-remote daemon status` | 查看服务状态及实例 ID |
| `cli-remote daemon kill <id>` | 终止一个实例 |
| `cli-remote daemon stop` | 停止服务 |
| `cli-remote daemon uninstall` | 卸载服务并清除中心机角色 |

在工作机的项目目录中，用与 ACP 客户端一致的参数运行检查。守护模式下应显示 `transport: cli-remoted`。

```sh
cli-remote cc doctor
cli-remote codex --daemon doctor
```

- **Claude Code** 默认由守护进程启动 ACP 会话、辅助命令和版本检查。服务不可用时会报错，`auto` 也不会回退到直连。
- **Grok Build** 始终通过守护模式运行，模型和历史由官方 CLI 管理，文件与命令通过 MCP 在工作机执行。详见 [Grok Build](grok.md)。
- **Codex** 默认使用 SSH 反向转发，SSH 需要允许 `-R` 并保留端口分配提示。加 `--daemon` 或设置 `CLI_REMOTE_DAEMON=on` 即可启用守护模式，仅需 SSH 标准输入输出。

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

进程隔离不会关闭 Claude Code 自身的遥测，也不保证外部服务无法识别远程使用。工作机的项目路径、平台、系统版本、Shell、Git 状态、近期提交和适用的 `CLAUDE.md` 会作为上下文发送给 Claude。详见 [Claude Code 数据使用说明](https://code.claude.com/docs/en/data-usage)。

## 诊断与维护

```sh
cli-remote doctor
cli-remote doctor --host devbox --json
cli-remote logs --lines 100
cli-remote cleanup
cli-remote cleanup --apply
```

三个命令都支持 `--json`，便于脚本读取。

- **中心机**的 `doctor` 检查守护进程、三个官方 CLI 的版本、账号订阅接口和两种架构的 Codex 包校验。中心机不代替工作机测试沙箱。
- **工作机**的 `doctor` 检查 SSH、中心机身份与守护进程，随后分别运行三家后端的守护模式诊断。可以用 `--host` 临时指定中心机。请在项目目录运行。首次检查可能从中心机同步程序和 Codex 执行包。Codex 实际测试工作机沙箱，Grok 会创建不发送提示词的诊断会话。账号检查会刷新额度，不会请求模型生成回答。
- 有失败项时退出码为非零，其他可执行的检查仍会继续。订阅接口没有提供额度时显示警告。只安装了部分后端时，使用 `cli-remote cc doctor`、`cli-remote codex --daemon doctor` 或 `cli-remote grok doctor` 单独排查。
- **日志**只读取当前用户在本机的 `~/.local/state/cli-remote/logs/`。默认显示最近 50 条，`--lines` 可选 1 到 1000。每条记录仅含 UTC 时间、版本、事件、结果和可选的错误类别。约 1 MiB 时轮换，保留上一份。不导入系统日志或厂商原始输出。
- **清理**默认只预览。加 `--apply` 才会删除超过 7 天的废弃下载目录、轮换日志和可确认不再使用的签名版本及 Codex 缓存。保留当前版、上一版、运行中程序、会话、机器配置和凭据。旧清单未声明 Codex 版本时保留相关缓存。中心机有活动实例、等待重连的实例或守护进程状态不明时跳过版本缓存清理。
- 在 Linux 上还会检查本用户创建超过 60 秒的 Codex 执行端点。只有记录、启动时间、程序和端点路径匹配且原父进程已经离开时，才会向残留的 `exec-server` 发送终止信号。进程退出后可再次清理端点目录。不会按进程名批量结束程序。

### 上游兼容性

`cli-remote doctor --json` 的 `upstreams` 按后端给出 `installed`、`tested`、`status` 和 `reason`。无法读取版本时省略 `installed`。判断整机是否可用请查看 `ok` 和 `checks`。例如，Codex 版本匹配的同时，工作机仍可能因系统策略无法运行沙箱。

| 状态 | 含义 |
| --- | --- |
| `verified` | 版本与本次发布的测试基线一致。 |
| `compatible` | 版本不同，当前工作机的必要探测通过。尚未覆盖完整会话流程。 |
| `untested` | 版本未知，或版本不同且尚未完成探测。只警告。 |
| `incompatible` | 缺少 CLI、版本不满足要求，或必要协议能力未通过检查。 |

- Claude Code 要求至少 `2.1.248`。工作机检查中心机守护进程能否启动 CLI，并通过 SDK 读取订阅。工具替换、审批和恢复由模拟模型回归测试覆盖。
- Codex 的中心机 App Server 与工作机 Exec Server 使用同一版本。已识别的版本不一致时，在发送执行端点之前停止连接。请核对中心机 `codex --version` 和报告中的 `workerCodex`。升级 cli-remote 不会改动已安装的官方 CLI。
- Grok Build 检查 ACP 版本、恢复能力、HTTP MCP、可拒绝的阻塞工具钩子和中心机工作目录。发行渠道与程序内部使用两套版本号，诊断按内部版本比较。

报告中的 `bundled` 和 `paseo` 来自[兼容性清单](../compatibility.json)。Paseo 字段标明插件要求和测试版本，不要求在中心机安装 Paseo。

## 会话与数据

工作机在 `${XDG_STATE_HOME:-~/.local/state}/cli-remote/` 下保存明文记录。每个后端按 SSH 目标、工作机 UUID 和项目真实路径计算子目录。工作机改名不会改变已使用 UUID 的会话范围。恢复会话时请使用原工作机、原 SSH 目标和原项目。

升级后首次打开项目时，如果新目录不存在，程序会将当前 SSH 目标、当前主机名和项目真实路径完全匹配的旧本地目录改名。不会合并已有目录，也不会从中心机按主机名认领历史。请保留本机的 `~/.config/cli-remote/node-id`，不要复制到其他工作机。Claude 和 Grok 在中心机使用新的工作目录，旧会话能否继续还取决于上游对新目录的恢复支持。

**Claude Code** 在 `cc/<范围哈希>/` 使用独立的 `CLAUDE_CONFIG_DIR`。会话镜像保留原生格式。恢复、分叉和删除需要本地记录。独立目录不会自动读取原有 Claude 用户目录中的会话、用户级 MCP 和审批设置。可通过 ACP 客户端传入 MCP 或使用项目配置。

**Codex** 在 `codex/<范围哈希>/` 保存线程 ID 及已完成的用户和助手文本。继续对话依赖中心机的原生线程。目前仅提供 ACP 入口，暂不支持额外目录、会话分叉或删除。为减少额外请求，cli-remote 预设会话标题并关闭提示建议。自动审批仍可能发起模型请求，具体用量取决于任务和上游行为。

**Grok Build** 在 `grok/<范围哈希>/` 记录会话 ID 和创建时间。历史由中心机 Grok 保存并在加载时回放。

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
