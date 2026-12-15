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

## 执行与审批

1. 工作机用 `@agentclientprotocol/sdk` 接收 ACP 请求。中心机的 `cli-remoted` 在独立目录中启动 `grok agent --no-leader stdio`，官方 CLI 管理认证、模型和会话。
2. 工作机向 Grok 注册名为 `worker` 的 MCP 服务，提供 Read、Write、Edit、Bash、Glob、Grep 和 NotebookEdit。工具实现与 Claude Code 共用。ACP 客户端传入的 MCP 服务在工作机桥接，服务名加 `worker_` 前缀，下划线转为连字符。只支持字母、数字、下划线和连字符，重名时报错。服务命令、环境变量和原服务认证信息留在工作机。
3. ACP 与 MCP HTTP 共用 Codex 的加密中继。每个 MCP 地址仅监听回环接口，使用独立的随机路径和临时凭据。新建和恢复都要求 Grok 连接新端点并请求工具列表。连接失败时不能开始任务。
4. 中心机在 `PreToolUse` 回调中拒绝内置文件、终端及其他非工作机工具，保留工具发现。这个决定在中心机完成，无需等待工作机回复。工作机将单次审批交给 ACP 客户端。上游省略审批或调用参数不符时，工作机会在实际执行前请求确认。取消会中止本轮工具，不影响其他会话。

工作机工具按运行用户的系统权限访问文件和执行命令。启动目录决定相对路径和会话范围。请检查绝对路径和每个命令，只连接可信中心机。工具门控依赖官方 CLI 的回调行为，不能提供操作系统级隔离。中心机的用户设置、后台服务及本地 hooks 仍由 Grok 管理。

## 会话与升级

工作机仅列出在相同中心机、工作机标识和项目下创建的会话 ID。恢复走 `session/load`，由 Grok 回放历史。请重新提供客户端 MCP 配置。当前不提供跨工作机导入、删除、斜杠命令或自动批准模式。SSH 短暂中断时，共用的守护通道按消息序号恢复。若任一端进程退出，只能尝试历史恢复。

验证基线为 Linux x64 的 Grok Build 2.0.21 和 ACP SDK 2.14.0。[官方源码快照](https://github.com/xai-org/grok-build/tree/2bdd1d6a6369de0e8c68132ea4539e9abd9e14a8) 中的反向 MCP 能力在该安装版本返回关闭，实际采用标准 HTTP MCP。升级时应重新检查 `initialize`、`_x.ai/hooks/run`、工具名、审批与加载行为。

- 真实双机验证覆盖工作机独有文件读取、`pwd`、写入比对、重启后加载和拒绝写入。中心机与工作机之间使用测试专用的 SSH 隧道。
- 本机隔离目录下以真实 Grok 验证取消和中心机内置终端被拒绝。通过 Paseo 0.21.3 Daemon 完成真实对话和额度查询。
- `test/e2e/worker-acp.test.ts` 用模拟 Grok 和真实 MCP 服务验证工具、审批、目录归属、恢复、取消及执行过程中断线重连。独立版测试使用回环 OpenSSH。尚未在真实 Grok 推理期间断网验收。
