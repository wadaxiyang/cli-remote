# DeepSeek Harness

cli-remote 通过 [DSH 官方 ACP](https://github.com/deepseek-ai/deepseek-harness/tree/master/packages/acp/acp) 使用中心机已登录的 DeepSeek 账号。工作机只需 cli-remote 和 SSH 客户端。两端的 cli-remote 需 v0.1.9 或更高版本，Paseo 插件需 v1.1.4 或更高版本。

## 开始使用

在中心机安装官方 DSH，确保守护进程能在 PATH 或 `~/.local/bin` 找到 `dsh`。已验证版本为 Linux x64 上的 `@deepseek-ai/dsh@0.3.0-rc.2`。如果中心机已配置相应版本的 Node.js（`^24.22.3` 或 `>=26.13.1`），可运行以下命令。已安装、登录的用户可以跳过。

```sh
npm install -g @deepseek-ai/dsh@0.3.0-rc.2
dsh web
```

在 Web 界面登录后即可关闭界面。在已绑定的工作机进入项目目录，检查连接。

```sh
cli-remote doctor --backend dsh
```

检查会新建一个不发送提示词的会话，确认能取得账号模型、发现工作机工具。它不验证剩余额度。需要单独排查连接时可运行 `cli-remote dsh doctor`。

在 Paseo 中选择 **DeepSeek Harness (Remote)**。其他 ACP 客户端使用命令 `cli-remote` 和参数 `["dsh"]`，进程启动目录与会话目录要一致。

## 模型和权限

- 启动时选择 `deepseek-account` 和 `deepseek-flash`。模型列表、显示名和思考强度取自 DSH 的 `configOptions`。插件会标出当前默认值。其他通道的模型会被过滤，账号不可用时不会切换到 API Key。
- 中心机运行 `dsh --profile acp --patch …`。专用配置写入 `~/.cli-remote/dsh/<范围哈希>/cli-remote.patch.yml`，不会改动日常使用的配置。启动前通过 `--dump-config` 验证合并结果，拒绝启用本地文件、Shell、作业、工作流、技能和子代理等项目工具。遇到 `DSH profile check failed` 时，检查官方版本和用户 ACP 配置中的额外工具。
- 与 Grok 共用加密守护通道。文件、命令和客户端 MCP 工具通过工作机的 MCP 服务执行，每次调用需要用户批准。中心机仍可使用 DSH 自带的联网搜索。工具限制依赖受信任的官方 CLI 和中心机插件，工作机命令具有当前用户的系统权限。
- `cli-remote usage` 和 Paseo 暂不显示 DSH 额度。当前接入的 ACP 接口没有提供对应的订阅窗口。

## 会话与验证

工作机仅列出当前中心机、工作机标识和项目目录下创建的会话。SSH 短暂中断时，守护进程保留进行中的任务。客户端进程退出后可通过 `session/resume` 或客户端的 `session/load` 入口恢复，二者都调用 DSH 的 `session/resume` 并重新挂载工作机 MCP。模型能继续原上下文，DSH 不向客户端重放先前的消息。恢复时请重新提供客户端 MCP 配置。

- 在本机隔离的中心机与工作机目录中，使用真实账号和模拟 SSH，验证了工作机文件读取、单次审批、进程重启后继续对话及思考强度保留。Paseo SDK 0.21.3 通过回环 OpenSSH 连接真实 DSH，读取两个账号模型及思考选项，并验证新会话选用 DeepSeek-V4-Pro 和 Max。
- `bun test test/dsh.test.ts test/e2e/worker-acp.test.ts` 检查配置拒绝、通道过滤、工具执行位置、额外 MCP、审批、取消、跨目录拒绝和重连。设置 `CLI_REMOTE_TEST_SSH=1` 使用回环 OpenSSH。此组测试使用模拟 Agent，不消耗账号额度。
- 双机验收时，在工作机项目中放置一个随机字符串文件，让 DSH 通过 Read 读取。再要求它执行 `pwd`，检查返回路径和工作机审批。重启客户端后要求复述字符串，确认无需再次读取。真实双机和真实推理期间断网仍待验证。
