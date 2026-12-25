# DeepSeek Harness

cli-remote 通过 [DSH 官方 ACP](https://github.com/deepseek-ai/deepseek-harness/tree/master/packages/acp/acp) 使用中心机已登录的 DeepSeek 账号。工作机只需 cli-remote 和 SSH 客户端。两端的 cli-remote 需 v0.1.9 或更高版本，Paseo 插件需 v1.1.4 或更高版本。

## 开始使用

在中心机安装官方 DSH，确保守护进程能在 PATH 或 `~/.local/bin` 找到 `dsh`。已验证版本为 Linux x64 上的 `@deepseek-ai/dsh@0.3.0-rc.4`。如果中心机已配置相应版本的 Node.js（`^24.22.3` 或 `>=26.13.1`），可运行以下命令。已安装、登录的用户可以跳过。

```sh
npm install -g @deepseek-ai/dsh@0.3.0-rc.4
dsh web
```

在 Web 界面登录后即可关闭界面。在已绑定的工作机进入项目目录，检查连接。

```sh
cli-remote doctor --backend dsh
```

检查会新建一个不发送提示词的会话，确认能取得账号模型、发现工作机工具。综合诊断同时检查账号余额接口的可用性，结果不含金额。需要单独排查连接时可运行 `cli-remote dsh doctor`。

在 Paseo 中选择 **DeepSeek Harness (Remote)**。其他 ACP 客户端使用命令 `cli-remote` 和参数 `["dsh"]`，进程启动目录与会话目录要一致。

## 模型和权限

- 启动时选择 `deepseek-account` 和 `deepseek-flash`。模型列表、显示名和思考强度取自 DSH 的 `configOptions`。插件会标出当前默认值。其他通道的模型会被过滤，账号不可用时不会切换到 API Key。
- 中心机运行 `dsh --profile acp --patch …`。专用配置写入 `~/.cli-remote/dsh/<范围哈希>/cli-remote.patch.yml`，不会改动日常使用的配置。启动前通过 `--dump-config` 验证合并结果，拒绝启用本地文件、Shell、作业、工作流、技能和子代理等项目工具。合并配置中启用官方电脑操作插件时也会拒绝启动。遇到 `DSH profile check failed` 时，检查官方版本和用户 ACP 配置中的额外工具。
- 与 Grok 共用加密守护通道。文件、命令和客户端 MCP 工具通过工作机的 MCP 服务执行，审批方式由[会话权限](usage.md#会话权限)决定。从 CLI v0.1.11 和 Paseo 插件 v1.1.8 起，新会话默认开启 Auto。恢复时沿用最后保存的权限。旧格式会话在没有权限记录和配对标记时沿用 Auto。新建会话或为旧会话保存权限后，若权限记录缺失、损坏或错配，会拒绝恢复。中心机仍可使用 DSH 自带的联网搜索。工具限制依赖受信任的官方 CLI 和中心机插件，工作机命令具有当前用户的系统权限。

## 账号余额

在中心机或工作机运行 `cli-remote usage dsh` 查看充值和赠送余额，使用 `--refresh` 跳过中心机缓存。在 Paseo 中打开 **Usage → DeepSeek Harness (Remote)** 查看明细。从 CLI v0.1.10 和插件 v1.1.5 起支持余额查询。

在 **Usage → DeepSeek Harness (Remote)** 中点击 **Total (CNY)** 右侧的图钉，侧栏就会在 DeepSeek 图标旁显示人民币金额，例如 `128.56`。每台客户端首次使用时需要手动固定一次。美元钱包可以单独固定 **Total (USD)**。Paseo 控制侧栏的舍入和大额缩写，查看小额或精确余款时请以详情和 CLI 的 JSON 为准。

中心机把临时插件加载到官方 DSH 进程中，调用 [Web 使用的账号服务](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/account/deepseek-account/README.zh.md) 的 `getBalance`。查询无需启动 Web 界面、创建对话或配置 API Key。工作机只收到余额数据和查询时间。同一币种的充值和赠送余额先按原始精度相加，再格式化显示。不同币种分别列出。金额不换算为百分比，也不触发订阅额度阈值提醒。

`cli-remote usage dsh --json` 中的 `totals` 按币种汇总，`balances` 保留上游十进制字符串 `balance` 和显示值 `formatted`。正数不足一分时显示 `<¥0.01` 或 `<$0.01`。无余额数据、未登录或查询失败时不会用零代替。

## 实验性自动审查

使用 rc.4 时，先将两端 cli-remote 升到 v0.2.6 或更高版本。旧版只为 rc.2 启用官方审查。未验证的版本使用工作机规则，可通过 `cli-remote dsh doctor` 查看实际审查通道。

`cli-remote dsh --mode auto` 在 0.3.0-rc.2 和 0.3.0-rc.4 的 ACP 配置中通过临时启动补丁挂载[官方 Auto Review](https://github.com/deepseek-ai/deepseek-harness/tree/master/packages/experimental/auto-review)。不修改账号的全局配置。官方预设使用 Full access 沙箱与 ask 审批策略，cli-remote 继续禁用中心机项目工具。每次审查使用同一模型，可能增加用量，结果仍可能误判。

`src/dsh/review.mjs` 将工作机选择同步到官方权限服务，通过加密 MCP 通道的独立鉴权端点传递决定。每个授权只匹配当前会话和轮次的同名、同参数调用一次。无法确认授权时，工作机仍需用户同意。切到其他模式后不再调用审查模型。

## 会话与验证

工作机仅列出当前中心机、工作机标识和项目目录下创建的会话。SSH 短暂中断时，守护进程保留进行中的任务。客户端进程退出后可通过 `session/resume` 或客户端的 `session/load` 入口恢复，二者都调用 DSH 的 `session/resume` 并重新挂载工作机 MCP。模型能继续原上下文，DSH 本身不回放历史。工作机为 `session/load` 回放从本版本起镜像的用户和助手文本，`session/resume` 不回放。恢复时请重新提供客户端 MCP 配置。

- rc.4 通过 Linux x64 回环 OpenSSH 测试。运行 `CLI_REMOTE_TEST_SSH=1 CLI_REMOTE_TEST_DSH=/absolute/path/to/dsh bun test test/e2e/dsh-review.test.ts` 可用真实 DSH 和模拟模型检查自动放行、转人工审批、拒绝、切换模式和重启后的会话恢复。启动器须在隔离 HOME 下可用。
- 此前在本机隔离的中心机与工作机目录中，使用真实账号和模拟 SSH，验证了工作机文件读取、单次审批、进程重启后继续对话及思考强度保留。Paseo SDK 0.21.3 通过回环 OpenSSH 连接真实 DSH，读取两个账号模型及思考选项，并验证新会话选用 DeepSeek-V4-Pro 和 Max。
- `bun test test/dsh.test.ts test/e2e/worker-acp.test.ts` 检查配置拒绝、通道过滤、工具执行位置、额外 MCP、审批、取消、跨目录拒绝和重连。设置 `CLI_REMOTE_TEST_SSH=1` 使用回环 OpenSSH。此组测试使用模拟 Agent，不消耗账号额度。
- 双机验收时，在工作机项目中放置一个随机字符串文件，让 DSH 通过 Read 读取。再要求它执行 `pwd`，检查返回路径和工作机审批。重启客户端后要求复述字符串，确认无需再次读取。真实双机和真实推理期间断网仍待验证。
