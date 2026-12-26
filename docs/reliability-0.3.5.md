# cli-remote 0.3.5 发布后可靠性复核

本轮从 `812d0c069f195bfc24bf43ad01069d947fab13d6` 建立独立分支 `codex/reliability-after-0.3.5`。与 `cli-v0.3.5` 对照，生产代码与依赖锁定相同。时间均为 UTC。另见[验收标准](reliability-plan.md)、[实验记录](reliability-progress.md)、[兼容清单](../compatibility.json)和[前一轮报告](reliability-report.md)。

## 结论与适用范围

本轮验证进行中。原生结果仅覆盖 Linux x64。模型全部由隔离的本地夹具响应，使用临时 HOME、工作目录和密钥。没有访问真实厂商账号或付费模型。OpenSSH 测试使用同机临时 sshd，项目和工作机身份独立。没有物理双机验收。

- 按影响程度先处理写入中断、审批和归属，再检查断开、回放和进程回收。已确认的实例只带原身份与游标重连，回放缺口、过期、归属不符或结果未知时停止原操作。测试把原请求继续、拒绝旧请求、用户下一条新输入触发的历史恢复分开计数。
- Linux x64 采用 Bun 1.4.5，Node.js 22.23.4，DSH 的隔离入口使用 Node.js 24.24.0。原生程序为 Codex CLI 0.178.0、Claude Code 2.1.354、Grok Build 公开版 1.0.116 及 DSH 0.3.0-rc.4。另测 SDK 配套 Claude 2.1.353。Grok 公开版下载核对了上游公开的 SHA-256，未独立验证签名。
- 不调用系统服务管理器接管现有服务。故障仅针对夹具内的指定子进程、套接字或本次创建的代理连接。长测只输出时间、状态分类和数值，不保存模型请求、工具正文、厂商登录内容或完整环境。

## 四后端验证矩阵

“原生”表示运行选定的官方 CLI。“模拟上游”使用测试 ACP 程序，经实际传输、MCP 和工作机工具处理请求。两者都可能使用 OpenSSH。一个单元格包含不同层级的证据时分别标注。

| 后端 | 建连、推理、审批和取消 | 执行和重连 | 历史、隔离与异常退出 |
| --- | --- | --- | --- |
| Codex | 原生 App Server、工作机 exec-server、人工审批断线后允许、拒绝或取消，Guardian 由本地模型响应。覆盖直连转发失败、守护连接轮换和执行器退出 | 原生只读模式由 inotify 计数，校验工作目录与结果。协议层验证丢输入确认、背压下多次换连接、过时连接与主动释放和回放缺口 | 两工作机相同路径，延迟的订阅回复和旧轮审批不能改变新订阅。daemon 崩溃后原操作报错，只读一次，不能静默重建 |
| Claude | 原生直连、daemon 和 Linux 启动路径，推理或手动审批中断、取消后迟到许可、同一项目两个 SDK 查询的规则隔离。acceptEdits 以原生 CLI 配合模拟模型检查普通路径、重定向及取锁后变更 | 工作机执行 Bash 并记录路径，重连只追加一次。历史传输提前 EOF、过长、并发更新和真实 SSH 进程中断均不得覆盖旧文件 | 历史恢复、目录和运行环境检查、实际父进程及辅助连接释放。daemon 异常退出后原操作失败，核对模型请求及副作用各一次 |
| Grok | 原生公开版通过本地流式模型测试 SSH 丢失、人工允许、拒绝、取消。Grok Auto 回调与工具分离、连接建立重试和并发审批使用模拟上游 | 模拟上游通过 MCP 触发工作机 Shell 和 Write，核对副作用、握手回复丢失、加密结果分片、回放缺口与离线取消。原生路径独立核对工具位置 | session/load。模拟上游检验同路径工作机、并发事件、审批时移走状态、daemon 崩溃及保留期内重连 |
| DSH | 原生 CLI 经本地模型测试实验性 Auto 审查。模拟上游覆盖握手、人工审批期间断开、取消、多个会话共享连接 | 模拟上游经工作机 MCP 实际执行，检查写入后断开、覆盖前复查授权、命令中断、结果回放缺口和执行次数 | session/resume。模拟上游检查同名目录隔离、旧连接失效、超期后原轮失败，仅后续新输入恢复 |

可从[连接与回放](../test/e2e/reliability.test.ts)、[回放缺口](../test/e2e/replay-gap.test.ts)、[守护进程崩溃](../test/e2e/daemon-crash.test.ts)、[Codex 并发](../test/e2e/codex-concurrency.test.ts)、[Claude 审批](../test/e2e/claude-approval.test.ts)、[Grok 原生](../test/e2e/grok-native.test.ts)和[DSH 审查](../test/e2e/dsh-review.test.ts)逐项复查。四后端的完整交叉组合仍有空缺，尤其是同一场景同时具备原生 CLI、物理网络故障和真实服务响应。

## 缺陷复现与修复依据

每行给出最短的复现条件、修复方向及可复跑的测试。修复前数值来自对应旧快照，时间、提交、初次失败和后续复测在[实验记录](reliability-progress.md)中分列。

| 影响与触发方式 | 原表现和本轮处理 | 入口与本地提交 |
| --- | --- | --- |
| 文件工具部分写入 | 子进程限制单文件最大 16 KiB，再用 1 MiB 覆盖 8 字节原件，失败时旧文件变成 16384 字节。同目录暂存、验长、刷新、复查版本及授权后发布。相同故障下保留 8 字节 | [短写与断进程](../test/claude/save.test.ts) `b23538b` |
| 恢复标识、历史和归属 | 并发创建、限额短写、迁移错误的目录或记录会留下空标识、残缺首行或可见的其他会话。一次发布完整标识，存储作用域，按实际打开的文件校验。保留残行并让下批从新行开始。8 个进程各 500 轮未出现创建冲突 | [首次创建](../test/state-creation.test.ts)、[历史](../test/transcript.test.ts)、[隔离](../test/session-isolation.test.ts) `c16dca5` `6879f8d` `1288dfb` |
| 读取历史页期间替换文件 | 旧采集器或阅读页可能读到错误项目。校验归属标识、目录、实际打开的文件身份和链接数，仍允许向原文件追加 | [历史页](../history-web/test/archive.test.mjs) `a502e4c` |
| Grok、DSH、Codex 与 MCP 异步等待 | 取锁中撤销权限、替换目录，或在 MCP 初始化后撤销，旧授权仍可到达工具。将授权绑定到当前查询或本轮调用，在执行和提交前复查。已关闭的 MCP 客户端从对应缓存移除，仅后续明确的新请求能重建 | [MCP](../test/mcp.test.ts)、[排队与恢复](../test/e2e/reliability.test.ts) `48a8b30` `4e24c15` |
| 在线会话与 Codex RPC 迟到 | 旧线程退订或旧轮完成回复会污染重开的会话，或把新指令当成已确认。核对项目身份、原订阅、请求和轮次。覆盖先完成后确认、重复完成及切换期间到达的旧事件 | [RPC](../test/bridge.test.ts)、[恢复](../test/codex-recovery.test.ts) `f740852` `043dca6` |
| Claude 目录、审批与取消 | 等待锁时工作目录、权限或链接变化仍执行。同目录不同查询会共享 Bash 授权。现按查询记忆，取消、拒绝或重复答复不再配置授权，待确认模式不能先开放编辑。工具取锁后及发布前均复核目标 | [查询归属](../test/claude/query-ownership.test.ts)、[许可](../test/claude/rewrite.test.ts)、[编辑](../test/claude/edit-approval.test.ts) `295141c` `900e74e` `e6e64d0` |
| Claude 上传中断 | 预期 98331 字节，仅接收 49104 字节，原来返回成功并替换了原件。发送前固定工作机镜像文件描述符，中心机锁内校验字节数和旧文件版本。覆盖首次写入、并发修改、提前 EOF、超量和终止 SSH | [上传](../test/e2e/claude-upload.test.ts) `ecce757` |
| Claude 重用工具 ID 或长会话 | 复用 ID 命中旧输出，拒绝后的候选还能误领下一轮相同参数的结果。按钩子、实时输出和镜像交付情况释放，允许历史跨轮迟到。512 份各 128 KiB 的合成结果，强制回收后仍可达的份数从 512 降至 0，RSS 从 174.6 降至 71.6 MiB。追加到 4096 轮，32 次采样均为 0 | [结果生命周期](../test/claude/result-lifetime.test.ts) `94be1dc` |
| 输入背压和回放 | 子进程停止读入，2 MiB 数据后替换连接，原逻辑提前确认新输入。背压跟随子进程，窗口按行数及字节双限。旧连接待确认队列丢弃，控制帧和关闭独立处理。丢 ACK 后只按已核对游标续传 | [通道](../test/channel.test.ts)、[daemon](../test/daemon-reliability.test.ts) `f8c167f` |
| 输出堵塞、极端分片 | 断开后 drain 监听器未解绑，未换行内容可长期堆积。退出时注销监听，超长帧终止对应实例，逐字节分片合并。相同 1 MiB 极端分片的独立进程峰值从 146960 降至 40936 KiB | [解析和背压](../test/claude/daemon.test.ts)、[通道](../test/channel.test.ts) `6a983bc` `a32b24a` `14c1942` |
| 守护进程并发启动、重载和控制连接 | 暂停专用 daemon 后启动竞争者，旧套接字被替换且回放探针从 1 行降至 0 行。核验监听归属、串行化启动、限制未完成握手的生存时间。关闭时仅删除自己创建的资源 | [进程归属](../test/daemon-ownership.test.ts) `6b8c88f` `07bfef2` |
| relay、进程组与 daemon 崩溃 | 启动器提前退出，助手持有管道或忽略 TERM。按进程组、会话和内核启动时间核验后回收，等待关闭再重载。另在工作机产生副作用后终止专用 daemon，Claude 异常 EOF 后模型请求从 1 增至 5，副作用仍为 1 次。Linux 在取锁前注册父进程退出信号并再次核对 PID，复测请求和副作用均为 1 次 | [relay](../test/relay.test.ts)、[崩溃](../test/e2e/daemon-crash.test.ts)、[父进程](../test/claude/runtime.test.ts) `a12728a` `31da4a3` `c048dda` |
| 测试进程突然退出 | 终止实验室创建者，分别保留原 daemon 或先由 attach 补启。修复前两个进程均超过退出期限。Linux 源码测试入口校验创建者 PID 和内核启动时间，创建者退出后结束专用 daemon 并拒绝迟到的 attach。前台测试 sshd 和共享 SSH 客户端绑定父进程。两种传输各复跑三轮，12/12。正式服务仍可独立运行 | [实验室入口](../test/e2e/lab-entry.ts)、[回收](../test/e2e/lab-owner.test.ts) `3f73bd3` |
| 临时安装的测试服务 | 在另一个隔离 HOME 用 `daemon install` 启动后台服务，强制结束测试进程，旧夹具同样残留服务。复用实验室的归属标记，安装、原始及补启三条路径分别通过模拟及回环测试。修改仅适用于测试，正常用户的安装和更新逻辑保持原状 | [安装夹具](../test/e2e/daemon.ts)、[回归](../test/e2e/lab-owner.test.ts) `77aba1a` |
| 关闭时采集进程信息 | 进程退出时可能先失去对其 fd 目录的访问权限。用临时进程目录复现，旧采集器在等待退出时仍要求读取全部子进程的 FD，重读后仍然报错。等待期间现在检查完整进程树、孤儿、僵尸、daemon 的 RSS 和 FD。活动和最终空闲采样仍需完整读取所有存活进程的资源，并补充关闭后子进程和实例数复核 | [进程采集](../scripts/reliability-proc.ts)、[回归](../test/reliability-report.test.ts) `37fa61d` |

单进程内存对照使用 `scripts/reliability-results.ts`，每 128 次调用后强制回收并用弱引用计数。RSS 受分配器和运行时影响。测试只把不应再存活的对象作为保留判断，服务树趋势另行计算。在完整回归快照 `d8fc721` 上再次合成 4096 次读取，32 次采样均未保留已交付对象，RSS 在 70.3 到 80.0 MiB 之间，末次 77.9 MiB。同一快照的 8 进程并发创建测试再跑 500 轮，4000 次尝试全部通过。

## 复跑方法

在 Linux 测试机的仓库根目录使用锁定的 Bun 依赖，PATH 中提供 Node.js、OpenSSH 客户端、sshd 和 ssh-keygen。先核对 [AGENTS](../AGENTS.md) 与版本，运行 `bun install --frozen-lockfile`。下列命令每行是单独的试验，可以分开执行。新建专用目录，不复用登录中的 HOME 或 SSH 代理。

```bash
umask 077
run_dir=$(mktemp -d /tmp/cr.XXXXXXXX)
mkdir "$run_dir/home" "$run_dir/tmp"
run_isolated_reliability() {
  env -i PATH="$PATH" HOME="$run_dir/home" TMPDIR="$run_dir/tmp" \
    USER="$(id -un)" SHELL=/bin/bash LANG=C.UTF-8 TZ=UTC "$@"
}

run_isolated_reliability SOAK_WORKERS=8 SOAK_ROUNDS=500 bun --no-env-file scripts/reliability-state.ts
run_isolated_reliability SOAK_ROUNDS=4096 SOAK_RESULT_BYTES=131072 bun --no-env-file scripts/reliability-results.ts
run_isolated_reliability SOAK_SECONDS=120 SOAK_WORKERS=2 SOAK_TURNS=1 SOAK_INTERVAL_MS=100 \
  bun --no-env-file scripts/reliability.ts >"$run_dir/mock.jsonl"
run_isolated_reliability SOAK_SECONDS=7200 SOAK_WORKERS=2 SOAK_TURNS=1000 SOAK_INTERVAL_MS=40 \
  bun --no-env-file scripts/reliability.ts >"$run_dir/dense.jsonl"
run_isolated_reliability CLI_REMOTE_TEST_SSH=1 SOAK_SECONDS=1200 SOAK_WORKERS=2 SOAK_TURNS=1 \
  SOAK_SPOOL_BYTES=32768 SOAK_INTERVAL_MS=100 bun --no-env-file scripts/reliability.ts >"$run_dir/churn.jsonl"
run_isolated_reliability CLI_REMOTE_TEST_SSH=1 SOAK_SECONDS=7200 SOAK_WORKERS=2 SOAK_TURNS=1 \
  SOAK_SPOOL_BYTES=32768 SOAK_INTERVAL_MS=100 bun --no-env-file scripts/reliability.ts >"$run_dir/churn120.jsonl"
run_isolated_reliability CLI_REMOTE_TEST_SSH=1 SOAK_SECONDS=21600 SOAK_WORKERS=2 SOAK_TURNS=30 \
  SOAK_INTERVAL_MS=14000 bun --no-env-file scripts/reliability.ts >"$run_dir/pair.jsonl"
run_isolated_reliability CLI_REMOTE_TEST_SSH=1 SOAK_SECONDS=21600 SOAK_WORKERS=4 SOAK_TURNS=30 \
  SOAK_SPOOL_BYTES=32768 SOAK_INTERVAL_MS=14000 bun --no-env-file scripts/reliability.ts >"$run_dir/quad.jsonl"
run_isolated_reliability CLI_REMOTE_TEST_SSH=1 bun --no-env-file scripts/reliability-outage.ts >"$run_dir/outage.jsonl"
run_isolated_reliability CLI_REMOTE_TEST_SSH=1 SOAK_LINGER_MS=3600000 \
  bun --no-env-file scripts/reliability-outage.ts >"$run_dir/hour.jsonl"
run_isolated_reliability CLI_REMOTE_TEST_SSH=1 CLI_REMOTE_TEST_KEEPALIVE=1 \
  bun test test/e2e/silent-ssh.test.ts -t 'result once$'
```

如需复现本轮原生组合，先在外层设置 `CLI_REMOTE_TEST_CLAUDE_BIN`、`CLI_REMOTE_TEST_GROK` 和 `CLI_REMOTE_TEST_DSH` 为三个已核对版本的测试入口绝对路径。Codex 使用仓库锁定的执行包。原生 Grok 和 DSH 的测试方法分别见 [Grok](grok.md) 和 [DSH](dsh.md)。四 CLI 周期程序在未指定 Grok 或 DSH 时会使用对应模拟上游，汇总中的 `nativeGrok` 和 `dshReview` 应按实际情况解读。

```bash
run_native_reliability() {
  run_isolated_reliability CLI_REMOTE_TEST_SSH=1 \
    CLI_REMOTE_TEST_CLAUDE_BIN="${CLI_REMOTE_TEST_CLAUDE_BIN:?}" CLI_REMOTE_TEST_CLAUDE_VERSION=2.1.354 \
    CLI_REMOTE_TEST_GROK="${CLI_REMOTE_TEST_GROK:?}" CLI_REMOTE_TEST_DSH="${CLI_REMOTE_TEST_DSH:?}" "$@"
}
run_native_reliability SOAK_NATIVE=1 SOAK_SECONDS=21600 SOAK_WORKERS=2 SOAK_TURNS=60 \
  SOAK_INTERVAL_MS=50000 bun --no-env-file scripts/reliability.ts >"$run_dir/native.jsonl"
run_native_reliability SOAK_NATIVE=1 SOAK_APPROVAL_MS=1000 SOAK_WATCH_AUTH=1 \
  SOAK_SECONDS=7200 SOAK_WORKERS=2 SOAK_TURNS=1000 SOAK_INTERVAL_MS=5000 SOAK_SPOOL_BYTES=2097152 \
  bun --no-env-file scripts/reliability.ts >"$run_dir/frequent.jsonl"
run_native_reliability SOAK_NATIVE=1 SOAK_APPROVAL_MS=1000 SOAK_WATCH_AUTH=1 \
  SOAK_SECONDS=21600 SOAK_WORKERS=2 SOAK_TURNS=1000 SOAK_INTERVAL_MS=18000 \
  bun --no-env-file scripts/reliability.ts >"$run_dir/wait6h.jsonl"
run_native_reliability SOAK_NATIVE=1 SOAK_APPROVAL_MS=1000 SOAK_WATCH_AUTH=1 \
  SOAK_SECONDS=72000 SOAK_WORKERS=2 SOAK_TURNS=1000 SOAK_INTERVAL_MS=60000 \
  bun --no-env-file scripts/reliability.ts >"$run_dir/wait.jsonl"
run_native_reliability SOAK_ROUNDS=37 SOAK_PERIOD_SECONDS=600 \
  bun --no-env-file scripts/reliability-adapters.ts >"$run_dir/periodic.jsonl"
run_isolated_reliability bun --no-env-file scripts/reliability-report.ts "$run_dir/pair.jsonl"
```

- 连续、过期和周期组需同时核对采集程序退出码及末尾 `done`，逐份用 [report](../scripts/reliability-report.ts) 检查。截断、统计冲突或缺少结束标记时返回失败。状态创建与结果留存使用各自的输出和退出码。
- 外层命令通道关闭时，先核对采集进程、输出文件更新时间和实际退出码。通道状态可能早于采集结束。强制终止后进程可能来不及删除私有测试目录，目录内可能仍有临时 SSH 密钥。请只在确认专用目录归属、相关测试进程退出且没有打开文件后清理该目录。不要对用户目录或其他实验批量操作。
- 模拟上游组在会话关闭后交换 Grok 与 DSH。每次工作机先写下工作目录，再切断本轮的 SSH。原生组使用 Codex 只读工具和 Claude Bash，核对工作机读取或实际追加次数、审批数、模型轮次、唯一标记和实例身份。等待组额外核对 Claude 状态助手的启动与释放，保留默认组的断言。状态助手只记计数，不读取其登录内容。
- 重连耗时从测试触发断开到工作机状态重新连接。整轮结束耗时从同一起点到原提示词收到最终回复。两者均含故障注入及观测开销，均不含之前的审批等待。断开期间已有的工具可能已经产生副作用。每次运行都检查工作机路径和次数，不能由单独的成功回复推断位置。
- 连续组 RSS 来自 Linux /proc，单位 KiB，进程树合计可能重复计算共享页。格式 5 将采样程序单列。采样按 PID 和内核启动时间识别已观察到的后代，僵尸单列。SSH 数是客户端进程数，没有对全机做连接清点。短命进程可能落在采样间隔内。文件、临时文件、数据库与回放字节分别计数。SQLite 已分配页面和历史文件可能保留。
- 斜率单位 MiB/小时。区分全程、后半程、活动和会话释放后的样本。短跑斜率易受运行时预热影响。周期组的峰值字段单位为字节，其余时间默认毫秒。默认保留期组为 30 分钟，显式 60 分钟组只改临时 daemon 的配置。

## 回归与运行环境

基线取 `812d0c0`，修复后的完整回归取 `d8fc721`。在 `77aba1a` 追加测试进程异常退出的回归，在 `37fa61d` 追加清理采样回归，各从新副本重跑全套。三次修复快照的生产源码和补丁相同，四目录清单分别为 `34e3023c`、`0f724c5c`、`d1ee0f60`。四个版本使用相同锁文件。下表时间和峰值 RSS 由 GNU time 记录，峰值不代表并发进程树合计。不同入口会覆盖部分相同用例，不累加为独立样本。

| 快照与入口 | 通过 | 断言 | 用时 | 测试进程最大 RSS |
| --- | ---: | ---: | ---: | ---: |
| 基线 `bun test`，模拟 SSH | 349 | 3682 | 335.74 s | 174796 KiB |
| 基线 `CLI_REMOTE_TEST_SSH=1 bun test`，OpenSSH 回环 | 353 | 3716 | 410.26 s | 164908 KiB |
| 修复后 `bun test`，模拟 SSH | 470 | 4415 | 348.94 s | 243676 KiB |
| 修复后 `CLI_REMOTE_TEST_SSH=1 bun test`，OpenSSH 回环 | 477 | 4488 | 447.52 s | 223972 KiB |
| 修复后 `bun run test:cc` | 166 | 1024 | 12.93 s | 150004 KiB |
| 修复后 `bun run test:standalone`，Linux x64 独立版 | 30 | 1185 | 442.04 s | 422328 KiB |
| `77aba1a` 模拟 SSH 全量 | 473 | 4428 | 365.43 s | 242836 KiB |
| `77aba1a` OpenSSH 回环全量 | 480 | 4505 | 462.85 s | 242400 KiB |
| `77aba1a` Claude 专项 | 166 | 1024 | 14.50 s | 148136 KiB |
| `77aba1a` Linux x64 独立版 | 30 | 1185 | 450.79 s | 414416 KiB |
| `37fa61d` 模拟 SSH 全量 | 474 | 4434 | 406.21 s | 241892 KiB |
| `37fa61d` OpenSSH 回环全量 | 481 | 4512 | 465.33 s | 241284 KiB |
| `37fa61d` Claude 专项 | 166 | 1024 | 16.31 s | 148628 KiB |
| `37fa61d` Linux x64 独立版 | 30 | 1185 | 489.33 s | 412328 KiB |

- 四个快照的 `bun install --frozen-lockfile`、`bun run check:deps`、`bun scripts/check-protocols.ts` 和 `bun run typecheck` 通过。修复后全新安装 140 包，锁文件未变化。两适配器共用 ACP SDK 2.15.0。Codex 位于临时目录时出现 PATH 别名提示，工作机原生沙箱命令通过。Grok 和 DSH 的 `check-worker-acp` 均通过。`history-web` 在 Node.js 22 和 24 上分别通过 24/24。
- 最终代码快照 `37fa61d` 四个入口分别覆盖 73、73、16 和 10 个文件。四套逐项通过记录都与汇总一致，0 失败、0 跳过，脚本退出码均为 0。外层命令通道仅 OpenSSH 组返回 143，其余返回 0。复核文件清单与提交一致。
- `77aba1a` 的模拟 SSH 和回环全量各有 73 个文件，独立版 10 个文件，Claude 专项 16 个文件。四次逐项通过数与总数一致，无失败或跳过，开启 pipefail 的测试脚本实际退出码均为 0。外层命令通道在 Claude 专项返回 0，另三次均返回 143。之前 `3f73bd3` 首次回环只收到 222 项通过记录，未取得结束状态，算中断。同快照复跑 479 项、4500 条断言完整通过。
- 单独用 SDK 默认的 Claude 2.1.353 执行新增审批、崩溃和上传回归，模拟 SSH 与回环各 7 项通过，分别为 101 和 102 条断言。默认保活的双向静默断流用例在修复分支运行约 43.53 秒，12 条断言通过，检查原工作机只执行一次。
- `e6e64d0` 和 `d8fc721` 的生产源码及补丁清单一致。在前者运行 `bun --no-env-file scripts/build.ts --all`。未签名 Linux x64 Lite（SHA-256 前缀 `32ccf2f1`）原生执行，版本 0.3.5，命令帮助与基线逐字节一致。ARM64（`99030d96`）只做交叉编译和 ELF 架构检查。后者的独立版回归在隔离环境用临时测试密钥校验安装、切换、拒绝损坏及回退。
- 系统已有的 Linux Claude 启动器 `77104752` 通过专用脚本及隔离环境的 OpenSSH 回环集成检查（111 条断言）。本地重新编译的静态启动器 `82d88b76` 启动失败，写映射时返回 EPERM。未修改用户命名空间策略。该构建的运行验证仍受阻。

## 离线和过期

两台模拟工作机同时通过 OpenSSH 回环断开。模拟 Grok 在保留期过半时取消，接回原实例。模拟 DSH 已产生一次工作机写入，等待实例过期后旧请求必须失败。只有发出下一条新输入才进行历史恢复。单位为毫秒。DSH 尝试次数记录连接尝试，不计为工具调用。

| 组与快照 | 保留期 | 实跑 | Grok 离线 | 接回并确认取消 | DSH 尝试 | 新输入恢复 | 原工具执行 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| expiry30 · `f8c167f` | 1800000 | 1804041 | 900031 | 2486 | 605 | 400 | 1 |
| expiry60 · `c048dda` | 3600000 | 3603178 | 1800029 | 801 | 1199 | 445 | 1 |
| finaloutage · `d8fc721` | 1800000 | 1804736 | 900030 | 3473 | 604 | 359 | 1 |

## 原生双工作机高频审批

两次均为原生 Codex 和 Claude 配合本地模型及 OpenSSH 回环。每会话最多 1000 轮，每轮间隔 5 秒，单实例回放上限 2 MiB。每组两台工作机各执行 1051 次，均经过一次整对会话切换和一次收尾关闭。测试审批等待 1000–1002 ms，观察到 1052 次辅助状态查询。每次断线仅需一次重连尝试。

| 组与快照 | 实跑秒数 | 恢复 / 断线 | 恢复中位数 / P95 / P99 / 最大 ms | 单实例回放峰值 B | 窗口前移采样 |
| --- | ---: | ---: | ---: | ---: | ---: |
| watch2h · `9c9c7fb` | 7203.9 | 2102 / 2102 | 748 / 868 / 888 / 996 | 2095510 | 46 |
| watch2c · `d8fc721` | 7203.0 | 2102 / 2102 | 748 / 868 / 871 / 953 | 2094136 | 45 |

两组活动时 daemon 文件描述符为 21–22，工作机 SSH 客户端为 2。每次关闭后 daemon 文件描述符从活动值回到 11，服务树子进程数回到 2，均与各自基线相符。回放、SSH、测试临时文件和待回收实例为零。修复快照最后仍有 80.49 MiB 文件，其中历史 21.65 MiB、Codex SQLite 24.90 MiB、daemon SQLite 11.80 MiB、Bun 缓存 20.71 MiB。

运行中 daemon RSS 分别为 65.7–86.6 和 67.8–87.3 MiB，后半程斜率为 +0.807 和 +1.875 MiB/小时。服务树合计分别为 1106.7–1279.9 和 1106.8–1265.0 MiB。两次运行都在后段轮换会话，不能将此时的进程树回落单独归因于某一修复。两组是中间版本与完整修复版的对照。

## 连续六小时对照

基线组均使用 `812d0c0` 的生产源码和补丁，清单 SHA-256 前缀 `0260dae4`。为修正采集器读取短命进程时的竞争，基线副本单独更新了测试脚本。双工作机组的总清单为 `7a5a0a62`，四工作机和原生组为 `fc87b844`。修复组以 final 开头，均使用 `d8fc721`，生产清单 `a966569b`，总清单 `34e3023c`。所有组使用 OpenSSH 回环。下表统计每个完整运行的全程，最初中断的组单列在下文。

- 双工作机和四工作机使用模拟 Grok、DSH 及工作机实际 Bash，每个会话 30 轮，每轮间隔 14 秒。四工作机每实例只留 32 KiB 回放，双工作机使用默认 64 MiB。
- 原生组为 Codex 和 Claude 接本地模型。每会话 60 轮，每轮间隔 50 秒，默认 64 MiB，审批夹具即时响应。每次断开都检查新增加的重连计数恰为一。
- 表中 attach 为从切断到收到最终回复期间观测到的 `cli-remoted attach` 启动次数，可能包含 Claude 辅助请求。它与已核实的工作机重连和工具执行分开统计。两组原生 Codex 均为 425 次 attach，Claude 分别为 850、847 次。每组两个后端各完成 425 次故障恢复。没有为每个短命辅助连接独立归因。

| 组 | 实跑秒数 | 会话 | 恢复 / 断开 | 实际执行 | attach | 恢复中位数 / P95 / P99 / 最大 ms | 最终回复 P95 ms |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| base6b | 21601.0 | 98 | 2910 / 2910 | 2910 | 2910 | 748 / 869 / 921 / 2279 | 869 |
| final6h | 21600.9 | 98 | 2912 / 2912 | 2912 | 2912 | 748 / 869 / 873 / 952 | 869 |
| quad6b | 21600.9 | 196 | 5800 / 5800 | 5800 | 5800 | 751 / 871 / 939 / 3040 | 871 |
| finalquad6h | 21601.0 | 196 | 5804 / 5804 | 5804 | 5804 | 751 / 870 / 876 / 937 | 870 |
| nativebase6b | 21603.0 | 16 | 850 / 850 | 850 | 1275 | 749 / 868 / 1011 / 2563 | 881 |
| finalnative6h | 21603.0 | 16 | 850 / 850 | 850 | 1272 | 749 / 867 / 872 / 940 | 874 |

修复组三项共 310 个会话、9566 次切断和核实的恢复。模拟 Grok 与 DSH 在工作机各执行 4358 次，原生 Codex 读取和 Claude Bash 各执行 425 次。三组 P95 与对应基线相差最多 1 ms。修复组的最长恢复为 952 ms。基线同时运行了更多构建和回归任务，峰值差异不足以单独证明修复提升了响应速度。

### 运行和关闭时的资源

RSS 为活动样本的最小值到最大值，单位 MiB。两列斜率均为按采样时间线性拟合的全程 / 后半程 MiB 每小时。FD 为 daemon 文件描述符数量，区分活动时与关闭后。服务树包括 daemon 和测试期间观察到的服务进程，排除采样程序。

| 组 | daemon RSS | daemon 斜率 | 服务树 RSS | 服务树斜率 | daemon FD 活动 / 关闭后 | 活动子进程 / SSH | 最终目录 MiB |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| base6b | 62.6–74.6 | +1.052 / −0.501 | 689.4–713.9 | +0.826 / −0.830 | 19–20 / 9 | 18 / 2 | 16.68 |
| final6h | 65.0–75.9 | +0.722 / −0.397 | 694.8–716.2 | +0.535 / −0.470 | 21–22 / 11 | 18 / 2 | 16.75 |
| quad6b | 65.2–75.9 | +0.736 / −0.136 | 1307.9–1350.7 | +0.722 / +0.266 | 29–30 / 9–10 | 34 / 4 | 27.12 |
| finalquad6h | 66.1–79.0 | +0.769 / +1.018 | 1316.1–1362.2 | +0.498 / +1.229 | 31–32 / 11 | 34 / 4 | 27.26 |
| nativebase6b | 67.4–82.8 | +1.097 / +0.492 | 1101.3–1156.3 | +1.196 / +1.123 | 19–20 / 9 | 21 / 2 | 75.82 |
| finalnative6h | 68.1–83.7 | +1.185 / +0.162 | 1106.1–1155.3 | +0.879 / −1.939 | 21–22 / 11 | 21 / 2 | 77.64 |

基线三组共 106 次关闭采样。子进程数均回到 2，SSH、孤儿、僵尸、待回收实例、回放和测试暂存文件均为 0。四工作机组第 35 次关闭的 daemon FD 为 10，其余 48 次均为 9，未记录该额外描述符的类型。四工作机组 144 个采样间隔观察到窗口前移，单实例回放峰值 32442 字节。首尾保留的历史和 SQLite 文件计入最终目录大小。

修复组三项的 106 次关闭采样均回到空闲时的 daemon FD 11、服务树 FD 15、子进程 2，其余上述清理项均为 0。四工作机组同样观察到 144 次窗口前移，最大 32442 字节。活动 RSS 全程拟合均为正，四工作机组后半程仍上升。未见描述符或子进程持续累积，无法据此判定内存长期无增长。

另用全新的 HOME 对两个快照的 `daemon serve` 各启动三次，只统计自己启动的空闲进程的描述符类型。基线三次均为 9，修复后三次均为 11。新增两个描述符分别属于 `.daemon-start.lock` 和该 SQLite 锁库的回滚日志。锁随守护进程持有，每组应对照自己的空闲值。这个差异不能解释旧版第 35 次关闭的短时波动。

## 单轮会话的反复创建与关闭

两组使用相同生产代码、两台模拟工作机、OpenSSH 回环和单实例 32 KiB 缓存。每批新建两个会话，确认工具产生副作用后切断连接，恢复并收到结果后立即关闭，间隔 100 ms。与六小时组分开运行，保留 5 秒回放检查。斜率来自关闭后的 daemon RSS 采样。20 分钟组使用 `d8fc721`，两小时组使用修复采集器后的 `37fa61d`。

| 组 | 实跑秒数 | 会话与重连成功数 | 成对关闭次数 | 恢复 P95 / 最大 ms | RSS 范围 MiB | 全程 / 后半程 MiB 每小时 | 最终文件数 / MiB |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| churn20c | 1200.1 | 1358 | 679 | 852 / 920 | 66.0–84.5 | +13.658 / +6.889 | 3249 / 16.61 |
| churn120d | 7201.4 | 7256 | 3628 | 890 / 2649 | 64.0–82.4 | +0.893 / −4.279 | 15047 / 20.30 |

`churn20c` 每次关闭后 daemon FD 为 11，服务树 FD 为 15，子进程数为 2，与基线相同。采集器在进程退出时重读 /proc 共 38 次，没有重试原工具。20 分钟的增长趋势容易受冷启动影响。较低负载下通过没有排除之前高负载时出现的超时。

`churn120d` 模拟 Grok 和 DSH 经工作机各执行 3628 次。每次只观察到一次 attach。第 3450 批前后，两次活动采样间隔达到 13211 ms，包括换会话、启动和工作机执行。该批重连分别耗时 2649 和 2445 ms。单实例回放峰值 8117 字节。采集器未重读 /proc，脚本返回 0，外层命令通道返回 143。结束标记、清单和独立汇总均已核对。

两小时组每次关闭后子进程数回到 2，SSH、孤儿、僵尸、实例、关闭中计数、回放和测试暂存均为 0。3592 次 daemon FD 为 11，另 36 次为 12，连续出现最多 3 次。32 段升高都在后续采样中回到 11，最长观测间隔 13039 ms。服务树 FD 为 15–16。上次中断组 `churn120c` 的独立 24 秒抽查中，418 个样本为 11，1 个为 12，多出的一个为 socket。不能据此推断其他每次短时升高都来自相同连接。

## 模拟 SSH 密集断线

`dense120` 使用 `d8fc721`、模拟 SSH、模拟 Grok 和 DSH，工作机 Bash 实际执行。每会话最多 1000 轮，间隔 40 ms。7200.451 秒内共 22 个会话，20368 次断开、恢复和工作机执行，每个后端 10184 次。重连中位数 / P95 / P99 / 最大值为 607 / 710 / 730 / 836 ms。daemon 活动 RSS 为 64.8–93.6 MiB，全程 / 后半程斜率 +4.316 / +1.227 MiB 每小时。11 次成对关闭后，daemon FD 均为 11，子进程回到 1，回放和暂存文件为零。该组没有实际 SSH 客户端，单独报告。

## 四个原生 CLI 周期复测

每隔 600 秒启动一轮，每轮分别运行 Codex daemon 续接、Claude ACP 守护模式、Grok 断线允许和 DSH Auto 审查用例。每项使用独立 HOME 和 TMPDIR。检查真实进程、OpenSSH 回环和本地模拟模型。第一组 `periodic6h` 取中间快照 `f8c167f`，运行 21669.741 秒。37 轮共 148 项、9065 条断言通过，每次结束时 TMPDIR 均为空。表中 P95 是整项测试耗时，峰值来自测试子进程。

| 组 | Codex | Claude | Grok | DSH |
| --- | ---: | ---: | ---: | ---: |
| periodic6h · 断言 / P95 ms / 峰值 MiB | 5106 / 52139 / 109.9 | 2590 / 14256 / 128.9 | 592 / 6014 / 127.3 | 777 / 10563 / 127.9 |
| finalperiodic6h · 断言 / P95 ms / 峰值 MiB | 5106 / 44726 / 109.0 | 2590 / 12902 / 129.1 | 592 / 4792 / 136.0 | 777 / 7942 / 127.1 |

`finalperiodic6h` 在 `d8fc721` 复测 21668.709 秒，37 轮 148 项、9065 条断言均通过。每次结束时 TMPDIR 均为空。两次运行覆盖相同用例，分别记数。

## 中断、异常和测量局限

| 组 | 观测 | 判定 |
| --- | --- | --- |
| base6h、quad6h、churn20b | 分别完成 623、1238、1260 次工具与结果验证后，1、2、2 路回放超过 5 秒。三组约在 16:27:51 同时失败 | 均中断。16:28:17 主机 1 分钟负载 7.88，CPU some、IO full 10 秒均值 38.49%、5.56%。时间相近不足以证明原因 |
| lines4 | 同期第一项 Codex 运行 75379 ms 未通过，仍有一个临时目录条目。相同快照 lines4b 四项通过 | 保留首轮失败，单独标注复跑 |
| nativebase6h、long18h | 182、92 次经核对后出现第三个 SSH 客户端。早期夹具缺少 SSH 角色记录 | 均中断，无法确认多出的连接用途 |
| nativecap2h、manual18h | 分别核对 534 和 12 次，之后实例数不符。第二次有项目 SSH 2、状态助手 SSH 1 的快照 | 均中断。状态助手可能与工作负载重叠，不能将未核实的额外连接归为正常 |
| probe5、churn20 | 分别完成 10、2 次后读取退出进程的 /proc 目录得到 EACCES | 采集器失败。现在区分僵尸和短暂退出，仅重新采集进程信息，不重试原工具。probe5b 后续 126/126 |
| authslow、authhold | 人为延迟临时状态查询或其握手 2500 ms，均在 2 次核验后触发附加实例或 SSH 总数断言 | 定向负例，验证观测口径。标准即时审批组继续执行原断言。等待组另行计时并核对助手完成 |
| watch20h | 中间版 `31da4a3` 计划 20 小时，最后一次采样在第 50480891 ms。已核对 1634 次断连和执行，外层命令返回 143。没有采集脚本退出码、结束标记或错误事件 | 中断。信号来源未知。汇总拒绝不完整记录。确认本组进程已退出后，手工清理了 128252 KiB 测试目录，未将此组计为自动清理通过 |
| watch20c | 修复版 `d8fc721` 约 14 小时后第 817 轮异常。前 816 个完整轮次确认 1632 次，随后仅 Codex 返回第 1633 次核验，Claude 在断开前等待工作机追加超时。关闭时又报超时、SIGKILL | 中断。采集器返回 1，外层命令返回 143。夹具目录已经移除。Claude 该轮是否写入未确认，没有重放 |
| churn120 | 计划 2 小时，第 1987851 ms 的第 993 次成对关闭后中断。共 1986 次完整核验。外层命令返回 143，没有脚本结束标记、退出码或错误事件 | 中断。信号来源未知。核实进程退出和目录归属后手工清理 34624 KiB 测试目录 |
| watch20d、churn120b | 分别运行到 2546185 和 2506430 ms，确认 84 和 2470 次，外层命令都返回 143，采集器均未留下结束标记或退出码 | 均中断。第二组的临时后台 daemon 仍存活。核对归属、内核启动时间、会话及子进程后，只对它的 pidfd 发送 TERM。核实两组目录无打开文件后手工清理。此后追加了实验室退出回归 |
| churn120c | `77aba1a` 第 3680937 ms，已核对 3944 次工具和恢复、1971 次成对关闭。等待子进程退出时读 /proc 得到 EACCES，失败现场有 1 个僵尸进程，SSH 和孤儿均为 0 | 采集脚本返回 1，外层通道返回 143。没有计为完成，按上述进程目录回归修复，保留全部清理期限和工具次数检查 |

12 月 26 日 07:37，`watch20c` 失败时 CPU some、IO some、IO full 的 10 秒均值分别为 46.64%、17.73%、4.02%。同一时段 `churn120` 两次活动采样间隔达 13997 ms，该轮 Grok 和 DSH 重连各用 3015 和 3373 ms。两个独立的临时环境都放慢，主机压力可能参与了此次异常。没有充分证据确定超时或外层终止信号的来源。

用于定位的短暂插桩另记录在进度文档。包括主动中止采集器、只观察退出时序和假设每轮必有一次新状态请求的探索。后一个假设不成立，初始化与首轮请求可能合并。等待组仍须核对初始化和首轮合计一至两次、后续每轮一次。没有把负例和探索性运行合入成功率。

## 未验证与下一版本建议

1. **跨主机隔离与真实故障。** 当前只能证明隔离身份及同机 OpenSSH 下的行为。下一轮优先安排两台实体工作机与独立中心机，交错审批、同名目录和受限 Shell，覆盖路由断流、系统重启和网络恢复。桥接的项目所有权检查无法代替按操作系统用户划分安全边界。
2. **真实上游与平台。** 本轮未验证实际计费、云端长时间思考、OAuth 刷新及真实厂商限流，未重验 Grok 统一版 2.0.21。ARM64 尚需原生主机。已安装的 Linux Claude 启动器与本次重编译文件 SHA-256 不同。前者可运行，后者在本机写命名空间映射时报 EPERM，应在目标发行环境以相同二进制验收。
3. **数据完整性。** 旧版缺少作用域或归属字段的历史仍有兼容读取路径，首次绑定前错误搬移的完整旧备份可能无法识别。下一版可提供只读检查与显式迁移。历史上传的长度检查不证明发送前内容完整，也无法识别等长但不同的两个版本。文件工具验证进程终止和限额短写，未做真实掉电或网络文件系统一致性测试。具名暂存路径遇到不可捕获的退出信号时可能残留文件。
4. **退出与资源趋势。** 重放窗口和离线保留有界。进程组回收只覆盖核实的成员。单独创建会话、脱离组的第三方程序及不可中断内核等待仍需独立跟踪。长会话的 SDK 历史和文件索引可随使用增长。建议增加按后端、按组件的长期采样，观察服务升级后是否回落。后续仍需保留采样器自身的资源口径。
5. **重连与审批。** 优先把项目实例和短时状态查询的角色统计纳入正常诊断。保留独立的总计、项目及辅助检查，同时记录重连尝试和等待确认阶段的时间。对高负载时的 5 秒失败继续做单机与低负载对照，不据当前样本延长产品超时或放宽授权。
