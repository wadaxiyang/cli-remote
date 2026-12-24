# Claude Code 的 Linux 隔离运行环境

实验功能，默认关闭。仅中心机需要安装本项目的[静态启动器](../native/claude-linux.c)。工作机沿用 Lite 和 SSH。模型、登录、令牌刷新、会话格式和工具审批仍由官方 CLI 与现有 ACP 适配器处理。没有 cac 依赖，也不使用 JavaScript 预加载。

适用于一个人控制的多台可信工作机。中心机用户和管理员能直接操作这些文件，拥有该账号完整 SSH 权限的人也能这样做。不能用于隔离互不信任的租户。

## 运行边界

- 中心机选择一个独立登录目录。同一环境中的所有进程共用一个稳定的 Linux 主机名和机器 ID。每次新启动会创建用户、挂载、UTS、IPC 和 PID 命名空间。隔离视图提供独立的 `/etc/passwd`、`/etc/group`、主机名和两处 `machine-id`。`/etc/hosts` 保留自定义解析，去除注释和与原主机名完全匹配的别名，加入私有主机名的回环地址。宿主机文件保持原样。没有对网络、MAC、CPU、内核或账号身份做隔离，出口沿用中心机的现有路由。
- 程序通过只读挂载执行。新根目录包含运行库和工具目录、必要的系统配置、设备和专用 Claude 状态。保留系统 CA 目录和已有的 `/etc/claude-code`。依赖其他系统路径、外部凭据助手、私有插件、设备、桌面总线或额外证书的部署需要另测。没有安装新的信任根。不会转发 SSH Agent。
- 每个进程使用临时 HOME 和临时文件系统。工作机 ACP 会话使用临时工作目录。专用 `.claude` 挂到 `/home/claude/.claude`，其中 `projects` 只挂载当前获准的项目，`sessions` 与 `backups` 是临时目录。模型列表探测只带入筛选后的临时项目设置。账号文件、插件、用户设置和其他全局文件在环境内共享。不要在其中放工作机私有内容、绕过审批设置或非必要钩子。整个项目下的会话仍对该项目进程可见。
- [Web 夜间任务](../history-web/README.md#夜间任务)独立于工作机。新版启动器将守护进程核验过的中心机任务目录挂到该进程的工作目录，允许读写文件，挂载禁用程序执行。每个任务有单独的历史范围和写锁。自定义目录可以位于挂载盘，启动器会在切换挂载视图前打开目录。多个任务选用同一目录时文件共享，会话各自独立。旧版启动器无法提供这个挂载，请在中心机运行 `cli-remote update`，待服务重载后用 `cli-remote runtime check cc` 验证。
- 中心机、工作机标识、项目真实路径和运行环境共同决定工作机项目目录。会话 UUID 的归属记录、单写锁和工作机镜像继续生效。同一 UUID 同时只能有一个持久写入者。正常关闭后恢复会重建命名空间并挂回原项目。执行中断线重连仍使用原实例。暂不提供跨环境迁移、分叉或删除。
- 隔离模式下 `cc doctor`、会话、版本和辅助探测需要服务。登录维护走独立 SSH，先确认服务已验证同一环境。仅允许 `auth login` 和 `auth status`。隔离失败会拒绝 Claude 调用，不会自动转为系统直连。其他后端不进入此环境。

## 在中心机启用

先使用普通账号完成 `cli-remote init center`。需要用户命名空间、pidfd、close_range、标准的 `/mnt` 目录和 `/usr/bin/flock`。启动器在自己的挂载命名空间中临时使用 `/mnt`，程序和状态应位于其他路径。修改配置前排空任务，服务忙时管理命令会拒绝切换。请勿同时运行登录维护。

### 1. 准备启动器

Lite 已内嵌本架构的静态程序，签名发行版使用原有 Ed25519 发布清单校验整个 Lite。首次初始化优先使用系统路径 `/usr/local/libexec/cli-remote-claude`。没有系统启动器时自动提取到 `~/.cli-remote/launchers/<sha256>/claude`，核对架构与内容。允许普通用户创建命名空间的系统可直接跳到第 2 步。仅提取可用 `cli-remote runtime install cc`，不会开启隔离。

Ubuntu 24.04 等限制非特权命名空间的系统，请管理员先审查[启动器](../native/claude-linux.c)及[配套授权](../native/cli-remote-claude.apparmor)。确认当前账号的主组成员均受信任，且上述系统路径和 `/etc/apparmor.d/cli-remote-claude` 可以由本项目管理，再运行以下命令。

```sh
cli-remote runtime install cc --system --apparmor
```

仅显式指定 `--system` 才调用 sudo，安装 root 所有、主组可执行、0750 的静态程序。只有附加 `--apparmor` 才会安装和加载指定路径的 userns 授权。规则本身不负责文件隔离。不要给用户可写路径、Shell 或整个守护进程放行，不需要 setuid、文件 capabilities 或全局修改内核参数。系统安装失败须检查路径权限及管理员策略。

源码开发时可以自行编译，以下示例针对允许普通用户创建命名空间的系统。用 `--launcher` 指定生成文件的绝对路径。对已安装程序也可单独运行测试脚本。

```sh
gcc -static -Os -s -Wall -Wextra -Werror native/claude-linux.c -o "$PWD/launcher"
chmod 0700 "$PWD/launcher"
sh scripts/test-claude-linux.sh "$PWD/launcher"
```

### 2. 选定 Claude Code 并初始化

两种来源共用同一个环境，同一时刻托管版本优先。以下两组命令任选一组。

**B · 官方系统安装** 使用 `~/.local/bin/claude` 最终指向的官方原生程序。用批准的实际版本替换示例。不要指向二次封装脚本。

```sh
cli-remote runtime init cc --system-version 2.1.354
```

**C · 中心机托管** 通过签名推荐安装。已托管时只需第二条。

```sh
cli-remote cli install cc
cli-remote runtime init cc
```

首次初始化创建专用目录 `~/.cli-remote/claude-linux` 和权限为 0700 的状态目录。命名空间检查通过后写入 `~/.config/cli-remote/claude-runtime.json`，不会导入现有登录。已配置 Linux 的环境保留原登录、会话标识和策略。对旧的 Linux 配置，在原目录完好时先运行一次 `runtime init cc` 以固定原身份。启用后无需每次启动都重复初始化。

### 3. 检查与登录

有运行中的服务时，管理命令会请求空闲重载。服务未安装时执行 `cli-remote daemon install`。服务启动时调用官方程序检查实际版本和配置路径。初始化成功后仍需检查此步骤，版本不符时不会自动切换到默认登录。

```sh
cli-remote runtime status cc
cli-remote runtime check cc --json
```

`status` 静态检查配置、目录绑定和敏感设置，显示守护进程状态。`check` 还会实际启动命名空间自检，核对 UTS、用户、挂载、PID、IPC、文件视图、只读程序、临时目录、项目可见性和 no_new_privs，并通过已绑定的 daemon 核对版本。没有启用隔离、服务未就绪、审计阻断或验证失败时 `check` 返回非零。两者都支持 `--json`。刚重载时请等待服务就绪。服务启动验证失败时，`startupFailure` 区分命名空间、版本、认证目录和配置故障，不回显登录结果。服务离线时 `status` 只能检查静态配置，验收请使用 `check`。工作机上的 `cc doctor` 会经守护进程重新执行自检。

工作机在项目目录中执行以下命令。只在确实要授权时运行登录，未登录时状态命令可能返回 1。

```sh
cli-remote cc doctor
cli-remote cc --cli auth status
cli-remote cc --cli auth login
cli-remote cc --cli auth status
cli-remote cc
```

## 隐私策略和设置审计

用 `cli-remote runtime init cc --privacy selective` 切换。策略只影响隔离环境。三种模式都关闭自动更新和官方插件市场自动安装，使用固定的启动环境，不从 SSH 或 daemon 继承代理、API Key、遥测导出器或增强遥测变量。

| 策略 | 用途 | 官方功能影响 |
| --- | --- | --- |
| `selective` | 新建环境默认。参考 [cac 1.5.7 的选择](https://github.com/nmhjklnm/cac/blob/b1c8f42b5b861d1edf443ac763dca0d1b195db28/cac#L1287-L1330)，设置 `DISABLE_TELEMETRY=1`，保留错误报告的官方默认值 | 根据[官方变量说明](https://code.claude.com/docs/en/env-vars#features-that-need-feature-flag-fetching)，同时停止拉取功能开关，可能影响 Remote Control 等功能 |
| `standard` | 显式允许沿用官方使用统计和错误报告默认行为 | 可保留功能开关拉取，可能发送更多诊断数据 |
| `strict` | 旧配置未指定策略时沿用。设置 `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1` | 还会禁用错误报告等非必要流量，详见[官方数据说明](https://code.claude.com/docs/en/data-usage) |

不会伪造遥测、注入 JS、接管 TLS 或拦截系统 DNS。登录、模型请求和账号级识别仍存在。当前审计检查专用目录的 `settings.json`、`settings.local.json`、系统 `/etc/claude-code/managed-settings.json` 和 `managed-settings.d` 内的 JSON。只输出来源类别、严重度和问题类别。

- `block` 阻止新启动，包括已知的凭据或 API 替换、代理、额外证书、遥测导出、覆盖运行目录或策略、默认绕过权限，以及无法安全读取的配置。需在对应来源排查，管理命令不会修改用户或企业设置。
- `review` 提醒检查可执行钩子、插件、MCP 和额外关闭的功能。静态审计不能验证插件代码、远端下发策略或运行中设置热加载。修改设置时应先排空任务并重新检查。

## 路由器分流与固定出口

默认不发公网检测请求。显式选择 `--network` 后，从中心机匿名发送 HTTPS HEAD 到 `api.anthropic.com` 和 `platform.claude.com`。收到 HTTP 响应只说明 TLS 可达。可选用可信回显站，替换下面的示例地址和预期 IP。回显站需返回纯 IP 或含 `ip` 字段的 JSON，不带重定向、查询参数或认证。

```sh
cli-remote runtime check cc --network
cli-remote runtime check cc --network --ip-url https://echo.example/ip --expect-ip 192.0.2.10 --json
```

只输出匹配状态。回显站不可用、地址不符或任一目标不可达会使检查失败。按域名分流时，即使 `echo=match`，Claude 的真实出口仍标记为 `vendorEgress=unverified`。请通过路由器的域名规则与连接日志核对实际出口。此诊断不参与会话启动，也不会改变路由。

## 数据恢复、升级与停用

- 备份时停止写入，保留中心机和工作机的原标识、完整专用目录（包括外层 `.runtime-id`）、运行配置、`~/.cli-remote/cc-external`、`~/.cli-remote/cc-owners` 和工作机镜像。凭据保留在受控中心机。环境 ID 不随系统或托管程序升级而变化。
- 目录被替换后默认拒绝。确认同一中心机、同一账号、完整备份和原文件权限后，执行 `cli-remote runtime init cc --rebind`，再运行 `runtime check cc`。该操作只更新磁盘目录绑定，不能替换或重新生成丢失的身份。身份校验不能证明备份内容可信，不能用来跨机器接管会话。
- 升级前先测候选版本。B 重新执行带新版本的初始化命令。C 使用 `cli-remote cli check cc`、`cli-remote cli update cc` 或 `cli-remote cli rollback cc`。变更后重载 daemon 并复查。程序回退不能撤销数据格式迁移。
- 从 v0.2.11 起，`cli-remote update` 和 `cli-remote update --rollback` 会同步已启用的默认系统启动器或按摘要安装的用户启动器。系统文件变更需要 sudo。自定义路径和 AppArmor 规则继续由管理员维护。首次从旧版升级时，新守护进程会尝试自动补齐，详见[发行与更新](distribution.md)。
- `cli-remote runtime status cc --json` 的 `launcher` 字段中，`current` 表示与当前 Lite 一致，`custom` 表示自定义路径，`unchecked` 表示没有内嵌摘要可供比对。出现 `missing`、`outdated` 或 `launcher-update` 启动错误时，请等服务空闲，在中心机终端重新执行 `cli-remote update`，随后执行 `cli-remote runtime check cc`。出现 `unsafe` 时先核对所有者、权限和符号链接。
- 退出隔离须明确执行 `cli-remote runtime disable cc --yes`。配置移至同目录的 `claude-runtime.json.disabled`，移除隔离标记，恢复默认 Claude 登录环境。专用数据和历史继续保留，重新初始化会复用归档。单独移走配置会触发拒绝。卸载管理员授权时先运行 `sudo apparmor_parser -R /etc/apparmor.d/cli-remote-claude`，再移除对应规则和启动器。
- 旧 `provider: external` 配置不自动迁移。原 cac 用户应先停服务，归档原配置、隔离标记、专用 HOME、归属记录和工作机镜像。新环境使用独立空目录并重新登录。需要旧历史时使用原版本和原绑定。

## 验证记录

- Linux x64，Ubuntu 内核 6.8.0-155，离线 QEMU。使用仓库 C 源码静态编译的启动器、受限用户和精确路径的临时 AppArmor 授权。未授权的同一程序退出 126。授权路径通过命名空间检查、独立测试脚本、目录可见性、主机名、机器 ID、能力丢弃、目录内只读设置与临时文件检查。
- 官方原生 Claude Code 2.1.351 使用同一专用配置根、两份项目目录、两个不同 UUID 和回环模拟模型。版本和未登录状态检查通过。两路并发各新建和恢复一次，4 次请求的历史标记正确，目录和回复匹配。实验没有调用真实账号。
- 常规 ACP 回归使用模拟启动器。真实 Linux 启动器与 ACP 的联合验证见下节。尚未验收真实账号、真实双机 SSH 或 ARM64 原生运行。前期研究见[隔离与升级实验](claude-linux-isolation.md)。

### 中心机上的原生 ACP 验证

2026-12-18 在 Linux x64 中心机使用内核 6.8.0-155、官方原生 Claude Code 2.1.351、当前工作树构建的 Lite、安装在系统路径的启动器和 AppArmor 规则。中心机既有服务保持运行。用同一份 Lite 启动独立的测试服务，经临时回环 sshd 连接两个工作机身份。使用相同项目路径，两个不同标记的模型请求必须同时到达模拟端，才向各自返回独立的回复。验证了原生项目目录归属、同会话并发写入拒绝、工具执行位置、审批允许与拒绝、取消、执行期间断线重连、关闭后恢复和服务重载。过期的模拟凭据触发一次刷新，后续模型请求均使用轮换后的测试凭据。

从仓库根目录复测需要 Bun、OpenSSL、OpenSSH 服务端、iproute2、util-linux 和已授权的系统启动器。以下命令使用当前用户已安装的 Claude，版本从程序最终路径的文件名取得。自定义程序路径可作为第二个参数传入，若文件名不含版本，请同时设置 `CLI_REMOTE_TEST_CLAUDE_VERSION`。

```sh
bun run build
scripts/test-claude-native.sh "$PWD/dist/cli-remote"
```

脚本以普通用户启动，通过 sudo 创建临时网络、挂载和 PID 命名空间。检测到网络或挂载命名空间未变化时直接终止。只有回环接口可用，域名映射、测试 CA 和本地 443 端口权限只在测试环境中生效。降权后运行测试，测试专用入口只增加临时 CA，然后调用系统启动器。新的 HOME、模拟凭据、证书、SSH 密钥和临时服务随测试清理。该测试不会验证路由器或真实公网出口。

### 独立版与出口检测

Linux x64 临时签名 Lite 在无外网的 QEMU 来宾里从内嵌资产提取程序，执行系统路径安装和 AppArmor 规则加载。安装测试以虚拟机内的 root 运行，sudo 用直接转发命令的临时替身，未覆盖实际密码提示或宿主机权限策略。实际服务使用普通 UID。固定错误版本时拒绝运行，改回正确版本并空闲重载后检查通过。模拟 HTTPS 服务对两个目标返回 403、回显站返回期望地址，检测报告 TLS 可达、回显匹配、厂商出口未核实。没有向公网发送查询。

### 离线并发刷新

Ubuntu 6.8.0-155 x64 的断网 QEMU 来宾中，Lite 初始化、后台服务及 `runtime check cc --json` 通过。另用[并发刷新测试](../scripts/test-claude-refresh.py)运行官方原生 2.1.351 和真实启动器，两个项目同时使用同一份过期测试凭据。模拟服务延迟 1 秒并拒绝重复刷新。实测一次刷新，两次模型请求都携带新凭据，保存的访问和刷新凭据均已轮换。默认模式下路径含 event 的请求为 0，仍有其他请求。不能据此断言所有遥测停止或真实账号一定成功。

复测仅限一次性、无网卡、只启用回环的虚拟机。安装 Python 3.12、官方程序 `/vendor` 和已获命名空间授权的 `/bin/launcher`。在来宾中准备临时测试证书 `/etc/ssl/certs/test.pem` 和私钥 `/test.key`，仅将 `platform.claude.com`、`api.anthropic.com`、`claude.ai`、`console.anthropic.com`、`claude.com` 映射到来宾回环并覆盖对应证书名称。创建 UID/GID 1000 所有的 `/work` 及 `/lab/data` 下的空目录 `projects`、`sessions`、`backups`，该用户须能写入 `/lab/data`。来宾 root 运行 `python3 -IS scripts/test-claude-refresh.py`，脚本仅为测试子进程指定额外 CA，结束后销毁虚拟机。不要在实际中心机修改解析、授权测试证书或执行来宾脚本。
