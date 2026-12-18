# Claude Code 在 Linux 中心机上的隔离与升级

2026-12-17 · cli-remote `90a1e70` · 可行性研究。本文保存选型时的实验和备选方案。当前接入范围及部署步骤见 [Linux 运行环境](claude-linux.md)。实验没有使用 Claude 账号，也没有调整现有服务、路由器或安装。

**建议保留官方原生程序，复用现有版本管理，把隔离作为 Claude 子进程的可选策略。** 优先保护中心机其他文件、凭据和会话。沿用路由器的固定出口。后续已决定移除实验性 cac 入口。

适用范围是同一个人管理的多台可信工作机，共用中心机的一个 Claude 登录。中心机管理员、SSH 登录用户和 daemon 属于信任范围。若工作机之间互不信任，或担心整个中心机账号失陷，应使用独立系统用户或独立虚拟机，并分开授权。能使用某份 Claude 凭据的程序仍有机会读取该凭据。

## 哪些能力值得替代

对照 [cac 1.5.7](https://github.com/nmhjklnm/cac/tree/b1c8f42b5b861d1edf443ac763dca0d1b195db28) 和[之前的验证](claude-runtime-validation.md#6-安全配置专项验证)。成本按需要跟随 Claude 版本、发行版和网络变化调整规则的频率估计。

| 目标 | 可实现的效果和边界 | 维护成本与建议 |
| --- | --- | --- |
| 配置、历史、记忆隔离 | 固定专用 HOME、配置根和临时目录，按中心、工作机、项目、环境绑定项目目录。用文件权限或 Landlock 限制实际打开路径。共享账号的全局状态仍可能共用 | 低至中。复用现有绑定、归属和单写锁。只设置 HOME 或 0700 无法挡住同 UID 的其他进程 |
| 限制中心机文件访问 | Landlock 只开放程序、运行库、必要系统文件和授权数据。可拒绝其他后端凭据、SSH 私钥、机器 ID 文件和程序目录写入 | 中。需要适配内核、架构和 Claude 新增的存储路径。不要逐版修补 CLI |
| 降低主机信息暴露 | 最小环境、限制文件读取。条件允许时用挂载、UTS、PID 和网络命名空间减少宿主可见信息 | 部分可行。内核版本、CPU、时间、账号及公网出口等仍可能可见。不能保证匿名或完整复现指纹 Hook，不维护伪装脚本 |
| DNS 过滤与固定出口 | 继续由路由器按域名分流。独立域名可在受控解析器或网关限制。Landlock ABI 4 只能按 TCP 端口限制连接，无法识别域名、目的 IP 或 HTTPS 路径 | 沿用路由成本低。DNS 过滤不能约束所有连接。按 CDN IP 维护白名单成本高，会影响认证、模型和升级 |
| 遥测和错误上报 | 采用官方开关，审核专用配置里的 OpenTelemetry 和插件。模型、功能开关和部分事件日志共用 `api.anthropic.com` | 低至中。单靠域名规则无法只封日志。此前显式配置 OTLP 仍产生导出，不能承诺零外联 |
| 代理认证、CA、mTLS | Linux 可以保护私钥、限制网络访问。客户端证书认证仍需要对端支持 | 当前透明路由不需要额外 CA 或本地代理。自行维护 HTTPS 解密、证书轮换和请求路径规则成本高，建议略过 |
| 启动检查、权限和资源 | 验证隔离是否实际生效，使用 no_new_privs 抑制通过执行程序提权。可按需用 cgroup 限制资源 | 低至中。中心机限制无法约束工作机上的文件和 Shell，保留 ACP 审批、MCP 和执行位置检查。不要沿用 cac 的默认绕过审批配置 |

依据见 [Linux Landlock](https://docs.kernel.org/userspace-api/landlock.html)、[命名空间](https://man7.org/linux/man-pages/man7/namespaces.7.html)、[no_new_privs](https://docs.kernel.org/userspace-api/no_new_privs.html)、[资源控制](https://man7.org/linux/man-pages/man5/systemd.resource-control.5.html)、[Claude 网络要求](https://code.claude.com/docs/en/network-config)、[数据与遥测](https://code.claude.com/docs/en/data-usage)和[项目目录变量](https://code.claude.com/docs/en/env-vars)。

### 机器 ID 的替代值与拒绝访问

[cac 的 JavaScript Hook](https://github.com/nmhjklnm/cac/blob/b1c8f42b5b861d1edf443ac763dca0d1b195db28/src/fingerprint-hook.js#L50-L100)在已加载、有环境值、读法和路径匹配时向调用者返回该环境的替代值。[Shell 的 cat 包装](https://github.com/nmhjklnm/cac/blob/b1c8f42b5b861d1edf443ac763dca0d1b195db28/cac#L1628-L1644)也只覆盖经过它的调用。它们不改写宿主文件。此前在 2.1.348 上记录到 18 次实际打开宿主文件，没有观察到加载 JS Hook。

Landlock 实验中直接打开文件返回 `EACCES`，没有交给 Claude 替代值。程序可能改用其他信息源。后续[离线虚拟机验证](#离线虚拟机验证)中，原生 CLI 成功读到独立视图里的测试文件。两个实验使用了不同的访问策略。挂载视图不依赖 JavaScript Hook。

## 升级如何保留

[2.1.339 发布说明](https://github.com/anthropics/claude-code/releases/tag/v2.1.339)记录了提前编译以及忽略大部分 Bun 启动参数的改动。[跨版本对照](claude-runtime-validation.md#7-预加载失效的定位)也发现预加载行为改变。内核检查实际文件和网络操作，消除了对这套加载机制的依赖。以后仍要测试 Claude 的路径、网络、认证、会话格式及 ACP 兼容性。

| 使用方式 | 谁更新程序 | 代价和适用情况 |
| --- | --- | --- |
| B · 官方原生安装，会话内程序只读 | 中心机在隔离会话之外运行 `claude install <已验证的版本号>`，核对启动器解析路径和实际版本 | `claude update` 仍可手动使用，但渠道可能在测试后出现新版本。需要复现测试结果时指定版本 |
| C · cli-remote 托管，会话内程序只读 | 复用[签名清单、版本目录和原子切换](distribution.md#中心机托管安装)。中心机执行 `cli-remote cli check cc`、`cli-remote cli update cc`，必要时 `cli-remote cli rollback cc` | 对照已验证的版本与清单后再激活。清单可独立发布，无需每次重发 Lite。首次托管用 `cli-remote cli install cc` |
| 历史实验性 cac | 由外部安装管理，版本和环境在服务启动时固定 | [当时的实现](https://github.com/wadaxiyang/cli-remote/blob/90a1e70/src/managed/manage.ts)拒绝托管变更，批量更新跳过。换版须核对配置并重启服务。切换来源也不能自动继承 cac 历史 |

**设计选择**　B、C 都关闭后台自更新，保留手动维护入口。同一安装只有一个升级来源。候选版先在临时环境验证，确认版本和摘要后再激活，发现未经验证的版本变动时停止新启动并报告。上述额外校验尚未实现。

[官方更新说明](https://code.claude.com/docs/en/setup)中，`DISABLE_AUTOUPDATER=1` 允许手动更新，`DISABLE_UPDATES=1` 连手动更新也会禁用。[版本选择](https://code.claude.com/docs/en/cli-reference)由维护入口负责。当时的 [cac 环境](https://github.com/wadaxiyang/cli-remote/blob/90a1e70/src/claude/runtime.ts)和[托管环境](../src/managed/paths.ts)均禁用了后台更新。普通系统安装仍需覆盖会话及所有能更新同一安装的启动入口，包括中心机终端。可在该安装使用的用户设置中禁用后台更新并用 `claude doctor` 核实。只给 daemon 子进程传变量不能约束独立终端。研究未修改本机 Claude 设置。

程序版本与环境身份分开。只升级二进制时保持原配置根、工作机和项目绑定，启动时记录实际版本，已存在的实例和断线重连保持原进程。涉及共享状态迁移时先排空相关实例。切回旧程序不会撤销新版对凭据、数据库或历史格式的写入。升级前在中心机保护好可恢复的数据，不能默认旧版一定能读。

## 本机无账号验证

Ubuntu 24.04.5，Linux x64 6.8.0-155-generic，systemd 255，Landlock ABI 4。一次性目录内运行官方 Linux x64 2.1.348 和 2.1.351。使用独立 HOME、空工作目录、无效测试值及仅监听回环地址的模拟 Messages 服务。临时启动器先设置内核限制再执行原生程序。没有运行 cac、真实更新器或生产 daemon。测试脚本只用于本次调研，未加入自动回归。

### 1. 系统策略要验证效果

- 当前用户尝试创建并映射用户、挂载、PID、UTS 和网络命名空间，在写入 UID 映射时得到 `EPERM`。本机启用了 Ubuntu 非特权用户命名空间限制。未修改 AppArmor 或全局内核参数。
- 临时 `systemd-run --user` 单元启用 `ProtectHome=yes`、`PrivateTmp=yes`、`ProtectSystem=strict` 后仍能读取 HOME 内的仓库 README 和宿主临时文件，后者也能以追加方式打开。用户命名空间变化，挂载命名空间与原进程相同。另测 `NoNewPrivileges=yes` 确实生效，`RestrictAddressFamilies=AF_UNIX` 拒绝创建 IPv4 套接字。以上仅适用于这台机器和用户级单元。
- Landlock 拒绝打开模拟私钥、控制目录文件和两条机器 ID 路径，拒绝以写方式打开程序目录内的测试文件，允许写入临时状态。仍可查询被拒文件的元数据。只允许模拟服务的 TCP 端口后，另一回环端口被拒绝。另加 seccomp 拒绝创建 UDP 套接字，这条实验规则会影响普通 DNS，不应直接部署。
- 同一控制目录的 Unix 套接字仍可连接。另加 seccomp 拒绝新建 AF_UNIX 套接字后，该测试连接被拒，模拟会话仍通过。此举可能破坏本地认证、解析器和 IPC，不能撤销已继承的描述符。Landlock 对路径型 Unix 套接字的专门限制要求 ABI 9。本机需要另行保护 SSH Agent、用户总线和 daemon 套接字。

参见 [Ubuntu AppArmor](https://documentation.ubuntu.com/security/security-features/privilege-restriction/apparmor/)、[systemd 执行环境](https://man7.org/linux/man-pages/man5/systemd.exec.5.html)、[Landlock ABI 差异](https://docs.kernel.org/userspace-api/landlock.html)和 [seccomp](https://docs.kernel.org/userspace-api/seccomp_filter.html)。

#### Ubuntu 上临时验证命名空间授权

本机审计日志记录普通进程在创建用户命名空间后进入 `unprivileged_userns` 配置，读取新进程的安全标签也确认了这一点。随后写入自己的 UID 映射失败。临时检测可用[一次性探针](../scripts/probe-claude-userns.sh)。要求 Ubuntu 24.04、AppArmor 4、GCC 和静态 libc。先读脚本，在中心机仓库根目录以普通用户运行。

```sh
bash scripts/probe-claude-userns.sh
```

默认仅检查规则语法并运行无授权基线。需要对照时，管理员以普通用户执行下面一条命令，在本机终端完成 sudo 认证。不要以 root 运行整个脚本。

```sh
bash scripts/probe-claude-userns.sh --temporary-profile
```

脚本在 `/usr/local/sbin` 下创建随机的 root 持有目录，安装静态测试程序，向内核加载只匹配该路径的临时 AppArmor 规则。探针以原 UID 执行，不接收外部命令，仅映射本用户和组、创建挂载与 UTS 命名空间并测试私有挂载传播。配置中的 `flags=(unconfined)` 本身不提供沙箱。这里用它给固定探针授予 userns 例外。正常退出或出错时尝试卸载规则并删除临时文件。规则不写入开机配置。强制杀进程或清理失败时，根据输出的目录名核对同名规则和残留文件，由管理员移除。

看到 `PASS` 只证明这项临时授权有效。它不向 Codex、终端或 daemon 留下权限。后续部署需要单独审查固定路径、管理员持有、不可被普通用户替换的专用启动器及其权限。不要对通用 Shell、解释器、unshare 或整个 daemon 放行，也不要关闭全局 AppArmor 限制。更多信息见 [Ubuntu 的 AppArmor 管理说明](https://ubuntu.com/server/docs/how-to/security/apparmor/)。

### 2. 程序只读时跨版本恢复

从限制外原子切换临时程序链接。每一步都重新启动 CLI，核对 `--version`、未登录的 `auth status` 配置目录、会话 UUID 和原生历史位置。关闭工具，用 `--session-id` 新建和 `--resume` 续聊。模拟服务检查请求中的随机用户标记和此前的回复标记。

| 版本和动作 | 模拟服务收到的历史 | 跟踪 Claude 打开 `/etc/machine-id` |
| --- | --- | --- |
| 2.1.348 新建 | 当前消息 | 1 次，被拒 |
| 2.1.351 恢复 | 两条用户消息和第一条回复 | 1 次，被拒 |
| 2.1.348 再恢复 | 三条用户消息和前两条回复 | 1 次，被拒 |

三步都正常返回，使用同一 UUID 和项目目录。额外禁止创建 AF_UNIX 套接字后再跑一轮，结果相同。只能证明这两个版本在上述路径上能继续工作，无法证明未读取其他设备信息，也未验证真实更新下载、登录刷新、模型权限或大版本数据迁移。

### 3. 两个进程共享配置根时的陷阱

同 UID 的两路进程分别使用独立 HOME、临时目录、UUID 和 64 位十六进制项目目录名。共享 `CLAUDE_CONFIG_DIR`。先给整个配置根读权限，两边都能打开对方项目目录下的测试文件。Landlock 的父目录授权会覆盖子树，给自己目录增加写权限不能取消对其他项目的读权限。

移除父目录的通用读权限，只给各自预建的项目子目录读写，两个方向的读取均被拒。让两路使用同一个只读工作目录，每轮模拟服务等到双方请求到达再回复。分别跑完 2.1.348 → 2.1.351 → 2.1.348，共 6 次请求，历史标记正确，未出现对方标记。

这个实验只验证项目历史。配置根上层没有开放真实登录文件，模拟 Key 不需要刷新。生产版若放开整个配置根，交叉读取问题会重新出现。若按文件放行，需要验证凭据临时文件、原子替换、锁、并发刷新和全局配置读写。不同项目目录也无法隔离同一项目下的多个会话。以上均为同机 CLI 测试，未覆盖 ARM64、双机 SSH、ACP、MCP、审批和断线续跑。

## 离线虚拟机验证

2026-12-17 · 真实 Claude Code 2.1.351，Linux x64，模拟 Messages 服务，无真实登录。

中心机管理员反馈基础探针 `--temporary-profile` 通过。授权退出即清理，当前终端重测未授权基线仍在 UID 映射处失败。下列增强实验运行在 QEMU TCG 虚拟机内，使用与中心机相同版本的 Ubuntu 内核 `6.8.0-155-generic` 和临时 initramfs，禁用虚拟网卡，只有回环网络。使用 Ubuntu 软件包索引的 SHA-256 核对下载的内核和虚拟机组件。虚拟机内的主机名、机器 ID、HOME 和请求标记均为测试数据。

### 结果与证据

| 检查 | 结果 |
| --- | --- |
| AppArmor 对照 | 虚拟机开启 Ubuntu 的非特权用户命名空间限制。相同基础程序在未授权路径映射 UID 失败，专用路径通过。增强探针也通过 |
| 主机名 | 两路同时运行。各自的 `gethostname`、`uname`、`/proc/sys/kernel/hostname`、子进程的 `hostname` 和单独挂载的 `/etc/hostname` 一致。虚拟机基础主机名保持不变 |
| 机器 ID | 两路使用相同路径读取各自的合成数据。Python 和子进程 `cat` 都验证了 `/etc/machine-id` 及指向它的 D-Bus 符号链接。写方式打开被拒。若 D-Bus 使用独立文件，还需单独验证 |
| 原生 CLI 实际读取 | 两路新建，各关闭进程、重建命名空间，再分别恢复。跟踪 CLI 进程树对目标路径的系统调用，4 次启动各有一次返回数据的读取，均为本环境的 32 个十六进制字符和换行，共 33 字节。未观察到同一路径返回另一环境或基础视图的值。读取成功无法证明 Claude 如何使用该值 |
| 历史和目录 | 两路故意复用同一 UUID、工作目录、HOME 路径、配置路径和项目目录名，背后使用不同持久目录。两台模拟服务每轮等待双方请求到齐才回复。4 次请求均包含预期历史、无对方标记，落盘路径正确 |
| 临时目录与套接字 | 每个视图有独立的 `/tmp`。同一 UID 在外面能连接测试套接字，里面通过同一路径得到文件不存在。未验证抽象套接字、已继承描述符或其他仍可见的套接字 |
| 权限和清理 | 只映射原 UID、GID。探测进程在自己的 PID 命名空间中运行，执行后有效能力为零。两轮结束后检查虚拟机父环境的主机名、机器 ID 和 HOME，未发生串写 |

这里用[挂载命名空间](https://man7.org/linux/man-pages/man7/mount_namespaces.7.html)提供文件视图，用 [UTS 命名空间](https://man7.org/linux/man-pages/man7/uts_namespaces.7.html)隔离内核主机名。两者独立。只改 UTS 不会同步修改 `/etc/hostname`。挂载命名空间也不会自动隐藏所有其他路径。实验还遮蔽了原始测试数据目录，重新挂载私有 `/proc`，在执行程序前启用了 no_new_privs。没有给不同进程配置独立网络。

### 中心机可选复测

在中心机仓库根目录以普通用户执行下面的命令即可复测内核行为。与前面的基础探针使用同样的临时授权方式。

```sh
bash scripts/probe-claude-userns.sh --temporary-views
```

新增模式只运行固定的静态测试程序。两个子进程同时验证独立主机名和只读测试文件，父进程检查自身主机名及原文件的设备号和 inode 不变。测试文件创建在新命名空间的内存文件系统中，探针不会写入宿主的机器 ID 文件，不启动 Claude。检测器要求原路径为普通文件。增强探针的 C 程序已经在上述虚拟机通过，未在中心机执行新版 sudo 流程。完整的 CLI 模拟请求和跟踪使用了独立的一次性虚拟机夹具。

### 接入边界

- 生产环境建议保持一个逻辑中心对应稳定的运行环境。按工作机和项目授权持久目录，不随每次启动生成新的环境身份。命名空间在退出后销毁，恢复所需的关联由 daemon 维护。上面的重复 UUID 仅用于检验文件视图，生产路径继续执行全局单写锁和归属校验。
- 两份独立 HOME 都未登录。不能据此推断共享账号凭据的刷新、文件锁、临时文件和原子替换可用。单文件绑定还可能在源文件被原子替换后继续指向旧 inode。不要将凭据分发给工作机，也不要依赖固绑某份登录文件解决并发刷新。
- 主机名由系统探针核对，未确认 Claude 是否使用它。没有验证服务器侧识别、其他硬件信息、MAC、外网出口、真实 SSH、ACP、ARM64 或断线续跑。此轮没有跨版本升级，前面的跨版本试验仅适用于 Landlock 对照组。

## 建议的实施顺序

1. **低成本基础设置。** 让官方系统安装和托管安装可复用[运行环境绑定及归属校验](../src/claude/runtime.ts)，保留[单写锁](../src/claude/writer.ts)。最小化环境变量、继承描述符和临时目录，保留工作机审批。先明确仅提供应用层会话隔离。当前普通模式没有自动继承 cac 专用归属检查。
2. **按需增加文件访问限制。** 在[中心机启动流程](../src/daemon.ts)完成绑定和加锁后，由单独的启动器对 Claude 子进程应用策略并执行程序。保留标准流和锁描述符，清除其他无关描述符。不要限制共用的 daemon 或更新器。登录维护、状态、版本、模型列表和额度查询要使用同一绑定，并按用途明确授权。隔离必需时，能力不足或探测失败就停止，禁止 SSH 直连绕过。工作机无需新增依赖。
3. **先解决凭据刷新再承诺跨项目强隔离。** 在临时环境模拟凭据原子更新，检查全局设置、套接字和已打开描述符。再验证实际登录和并发刷新。若必须频繁跟踪 Claude 内部文件布局，优先采用独立系统用户或虚拟机分隔信任域。不要自行实现 OAuth 刷新或把凭据复制到工作机。
4. **把验证成本固定下来。** 每个候选版在 Linux x64 和 ARM64 复跑禁止读取、允许写入、并发同名项目、升级和回退测试。再用真实 daemon 验证 ACP 审批、取消、断线重连、辅助调用和进程退出。按内核能力提供诊断，独立验证路由选择与认证。上述条件通过前，不把隔离模式设为默认。
