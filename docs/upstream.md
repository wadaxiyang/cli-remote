# 源码来源与跟进方式

cli-remote 的 Claude Code 适配和公共基础代码来自 [AkaraChen/cc-remote 0.2.1](https://github.com/AkaraChen/cc-remote/tree/95f5d792534bdbe20a57794645a95394b81adff2)，基线提交为 `95f5d792534bdbe20a57794645a95394b81adff2`。原作者的 MIT 版权和许可见 [LICENSE](../LICENSE)。本仓库包含维护和测试所需的移植源码。上游停更或不可访问时，可以继续在此修复、测试和发布。

| 原文件 | 本项目位置和主要差异 |
| --- | --- |
| `src/main.ts`、`platform.ts` | `src/main.ts`、`adapter.ts`、`platform.ts`、`claude/client.ts`、`claude/server.ts`。统一入口、按工作区隔离状态、检查会话归属。 |
| `src/ssh.ts`、`wire.ts` | 公共参数解析和协议在 `src/ssh.ts`、`wire.ts`。Claude 的探测、工作目录与会话上传在 `src/claude/ssh.ts`。Claude ACP 和 `doctor` 默认要求 `cli-remoted`，不自动回退到直连。 |
| `src/options.ts`、`proxy.ts`、`tools.ts`、`names.ts`、`sessions.ts`、`prompt.ts`、`mcp.ts` | `src/claude/`。保留原生工具、会话和审批行为。 |
| `src/bridge.ts`、`oauth.ts` | `src/mcp/`。两个后端共享本地 MCP 客户端和工具桥接。 |
| `src/channel.ts`、`daemon*.ts`、`spool.ts` | 同名公共模块。程序、控制套接字、服务单元、工作目录使用 cli-remote 名称。Codex 另外使用 `src/codex/relay.ts`。 |
| `patches/` | 根目录保留查询转换补丁，Bun 按锁定版本应用。 |
| `test/*.test.ts`、`test/e2e/` | `test/claude/` 和 `test/e2e/`，适配本项目路径和命令，两个后端共享模拟 ACP 客户端和 SSH 回环环境。 |

## 比对上游

以下命令只取回 Git 对象并查看差异，不向工作区检出另一份工程。比对前先确认基线，按需要调整目标分支或提交。

```sh
base=95f5d792534bdbe20a57794645a95394b81adff2
git fetch --no-tags https://github.com/AkaraChen/cc-remote.git main
tip=$(git rev-parse FETCH_HEAD)
git log --oneline "$base..$tip"
git diff "$base" "$tip" -- src patches test package.json bun.lock
```

按表中映射移植相关修复，保留本项目的 CLI 参数、会话隔离、目录约定和 Codex 协议。将采纳的提交号、对应测试和有意保留的差异写进本文件。只有在检查完整段差异后才前移基线。升级 ACP 或 Agent SDK 时核对补丁、更新锁文件，并运行类型检查、全量测试和真实 SSH 回环测试。
