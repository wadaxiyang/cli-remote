# 独立版、组件分发与更新

## 部署

A 是中心机，B 是工作机。两端安装相同的 Lite 启动程序，按 CPU 选择 Linux x64 或 ARM64。发行文件内含 Bun，依赖系统的 glibc 加载器。可直接从 GitHub Releases 安装。以下两条命令分别在 A、B 运行，`devbox` 是 B 能非交互登录的 A 的 SSH 别名。

```sh
# A，先安装和登录需要的官方 CLI
curl -fsSL https://github.com/wadaxiyang/cli-remote/releases/latest/download/install.sh | sh -s -- center

# B
curl -fsSL https://github.com/wadaxiyang/cli-remote/releases/latest/download/install.sh | sh -s -- worker --host devbox
```

安装脚本使用 `curl`、`gzip`、`sha256sum`、`awk` 和常用 Linux 命令。它按同一 GitHub Release 的 `SHA256SUMS` 校验压缩包，解压并试运行 Lite，然后原子替换 `~/.local/bin/cli-remote`。首次安装依赖对 GitHub 仓库和 HTTPS 的信任。之后的程序更新另有 Ed25519 签名校验。脚本不会改动 Shell 配置。若命令不在 PATH 中，运行 `export PATH="$HOME/.local/bin:$PATH"`。

只安装 Lite 时省略角色参数。指定版本时将下例中的标签替换为已发布的版本。

```sh
curl -fsSL https://github.com/wadaxiyang/cli-remote/releases/latest/download/install.sh | sh
# 或固定版本
curl -fsSL https://github.com/wadaxiyang/cli-remote/releases/download/v0.1.0/install.sh | CLI_REMOTE_VERSION=v0.1.0 sh
```

B 无法访问 GitHub 时，在可信机器上下载并校验对应的 Lite 压缩包，再将解压后的可执行文件复制到 B。以 x64 为例，在可信机器上运行 `gzip -dk cli-remote-linux-x64.gz`，将生成的 `cli-remote-linux-x64` 复制到 B，然后在 B 运行以下命令。

```sh
mkdir -p "$HOME/.local/bin"
install -m 755 cli-remote-linux-x64 "$HOME/.local/bin/cli-remote"
export PATH="$HOME/.local/bin:$PATH"
```

### 配置角色

单独安装后，在对应机器上执行初始化。已通过一行脚本完成初始化的机器可直接查看状态。

```sh
# A
cli-remote init center
cli-remote daemon status

# B
cli-remote init worker --host devbox
cli-remote status
cli-remote cc doctor
cli-remote codex doctor
```

- A 跳过 Codex 执行包预取，安装 `~/.local/bin/cli-remoted` 作为 SSH 入口并启动服务。重复初始化会复用缓存和兼容的运行中服务。保留 Lite 的安装路径。无可用的 systemd 用户服务时使用后台进程，也可指定 `CLI_REMOTE_NO_SYSTEMD=1`。
- B 通过 SSH 检查 A 的角色和协议，默认安装本机架构的 Codex 执行包。运行 `cli-remote init worker --host devbox --lazy` 可推迟到首次启动 Codex。按需安装的工作机执行 `update` 时也会跳过执行包。去掉 `doctor` 参数即可启动 ACP。Codex 可加 `--daemon` 开启断线重连。
- 角色按用户保存在 `~/.config/cli-remote/machine.json`，权限为 `0600`。初始化完成后才替换配置。更换中心机时在 B 重跑 `init worker`。A 要改作工作机时，先等会话结束再执行 `cli-remote daemon uninstall` 取消中心机角色。`status` 显示角色和关联机器，`daemon status` 检查本机运行中的服务。
- [Paseo 插件](usage.md#paseo-插件) 用 `status --json` 读取本地角色、绑定和生效版本，带 `--host devbox` 时还会通过 SSH 核对中心机角色、协议和版本。`update --host devbox` 仅对已绑定的工作机生效，按指定中心机同步且不会改写绑定。

### 工作机名册

运行 `cli-remote status` 查看当前机器。工作机会通过 SSH 查询已绑定中心机的主机名、版本和守护进程状态。请区分 SSH 连接成功和守护进程可用。中心机不可达时仍显示本地绑定。工作机的 `status --json` 只读本地信息，`status --json --host devbox` 才会联网检查，检查失败时返回非零状态。

在中心机执行 `cli-remote workers` 或 `cli-remote workers --json`。名册按最近联系时间排序。

| 字段 | 含义 |
| --- | --- |
| ID | 每个用户安装首次使用时生成的随机 UUID。主机名相同的工作机可以分别登记。请勿跨机器复制 `~/.config/cli-remote/node-id`。 |
| WORKER / ARCH / VERSION | 工作机最近一次上报的主机名、CPU 架构和程序版本。 |
| ACTIVE / DETACHED | 当前连接的守护进程实例数和断线后等待重连的实例数。SSH 直连和历史会话不计入。守护进程不可用时显示 `?`，JSON 返回 `null`。 |
| LAST CONTACT | 中心机最后收到登记或连接信息的 UTC 时间。Codex 的传输探测不刷新工作机名册。 |

名册保存在中心机用户的 `~/.cli-remote/workers/`。绑定、同步、检查连接、查询额度和通过守护进程连接或重连时都会刷新登记。临时指定其他 SSH 目标不会改变原绑定，也不会向那个目标登记。工作机 ID 仅用于显示和统计，认证仍由 SSH 负责。

- 在工作机运行 `cli-remote unbind` 可解除绑定。会保留机器 ID、执行包缓存和项目历史。若中心机离线，本地仍会解绑，旧登记可在中心机手动移除。显式的 `--host`、环境变量和旧版 host 文件仍按原有规则生效。
- 在中心机运行 `cli-remote workers remove <完整 ID>` 只删除登记。它不会中断会话、清除远端绑定或撤销 SSH 权限。仍绑定的工作机下次联系时会再次登记。
- 变更中心机时直接重跑 `init worker --host`。新绑定成功后会尝试清理旧登记。改用同一中心机的另一个 SSH 别名时会保留原记录。

## 组件来源和缓存

- Bun 运行时、两个 ACP 适配器、MCP 桥接和守护程序一起编译。安装完成后，B 运行和更新时无需系统 Bun、Node.js、npm 或外部解压命令。项目依赖、自定义 MCP 服务及其运行环境仍由 B 提供。
- A 在 `~/.cli-remote/releases/` 按摘要缓存 Lite，在 `~/.cli-remote/packages/` 按版本和架构缓存 Codex 执行包。收到 SSH 请求时，A 先校验缓存，缺失或损坏时按需获取。并发请求共用同一份下载，校验通过后才向 B 发送。
- B 通过 SSH 获取 A 选定的清单并验证 Ed25519 签名。签名无效直接停止。B 只取本机架构的文件，不查询最新版本。已校验的程序和执行包优先复用。仅 Lite 更新且 Codex 版本不变时，无需重传 Codex。
- 缓存缺失或损坏时，B 从 GitHub Releases 的指定版本下载 Lite，按清单校验 gzip 和可执行文件的 SHA-256。Codex 平台包从 npm 官方地址下载，按所选程序内嵌的 `bun.lock` 校验 SHA-512。连接失败、超时或文件校验失败时，B 自动通过 SSH 向 A 请求相应文件并独立校验。工作机设置 `CLI_REMOTE_DOWNLOAD=ssh` 可跳过公网请求，不影响首次获取 Lite 的安装脚本。
- 首次通过 `install.sh` 下载 Lite 时，交互式终端使用 curl 的进度条。后续下载由 cli-remote 在标准错误上单行刷新进度。GitHub、npm 和支持报告大小的 SSH 中心机会显示百分比、已传输大小、速度和预计剩余时间。SSH 按文件大小计量，具体网络流量可能受压缩影响。旧中心机或未提供文件大小的 HTTP 服务使用滚动指示条。两秒未收到数据时显示等待时长，恢复传输后继续计速。
- `cli-remote update` 还会显示当前步骤。命中缓存或已是最新版时，只显示步骤，不会虚报下载量。传输达到 100% 后还需校验、解包和激活。
- 更新命令的标准错误重定向到管道或文件时，进度条按行输出，不使用终端控制符。其他命令在重定向时默认不显示进度。设置 `CLI_REMOTE_PROGRESS=0` 关闭进度，或设置 `CLI_REMOTE_PROGRESS=1` 在管道中使用 Paseo 可解析的逐行格式。
- HTTP 下载中断且未通过 SSH 完成时，下次尝试用 Range 续传。服务器忽略 Range 时重新下载。SSH 回退从头传输，校验失败的文件不会激活。
- B 校验执行包后通过 Bun 解压到临时目录，保留 Codex 的原生资源布局。安装位置为 `~/.local/share/cli-remote/runtimes/codex/<平台>/<版本>/`。新会话启动时校验主要程序，损坏时重新获取。Linux x64 的 0.178.0 压缩包约 153 MiB，解包后约 408 MiB。升级会保留旧目录。设置 `--lazy` 的工作机只使用 Claude 时不会下载这些文件。
- A 的厂商 CLI 和登录凭据不随这些包下发。更新不替换 A 自行安装的厂商 CLI。升级前请检查其与锁定版本的兼容性。缓存和会话是不同的目录，清理时不要删除使用中的版本或会话数据。

## 中心机托管安装

中心机运行 `cli-remote update` 统一切换 Lite、默认入口、守护进程、已安装的标准 Web 服务和已启用的托管 Claude Linux 隔离启动器。工作机随本体同步配套的 Codex 执行环境。中心机上的 Claude Code、Codex、Grok Build 和 DSH 分别由 `cli-remote cli` 管理。可以只托管其中一家，其他后端继续使用已有安装。

| 操作 | 中心机命令 |
| --- | --- |
| 查看本机版本、来源和已缓存的推荐 | `cli-remote cli list [--json]` |
| 只刷新某一家的推荐 | `cli-remote cli check grok [--json]` |
| 刷新全部推荐 | `cli-remote cli check [--json]` |
| 安装指定后端的推荐版本，包括首次切换到托管 | `cli-remote cli install grok` |
| 只升级一家 | `cli-remote cli update grok` |
| 依次升级已安装的后端 | `cli-remote cli update --all` |
| 返回上一个托管版本或原有系统安装 | `cli-remote cli rollback grok` |

后端名为 `cc`、`codex`、`grok`、`dsh`。安装、升级和回滚默认询问确认，非交互运行需显式指定 `--yes`。批量更新跳过未安装的后端，逐项确认和激活。某项失败时继续检查其他项，最终返回非零状态。当前版本高于目标时不会自动降级。需要主动对齐时使用 `cli install <后端>`。

程序安装到 `~/.cli-remote/agents/<后端>/<版本>/`。通过校验和独立探测后，原子切换 `current`，供新会话、额度查询和诊断使用。原有系统安装和登录目录保留，日常终端执行 `claude` 等命令仍会使用原有安装。托管的 DSH 包自带 Node.js。已有登录可复用，首次使用仍需通过厂商的登录流程授权。

- Claude Code、Grok 和 DSH 的推荐清单独立发布在 GitHub 的 `cli-v<本体版本>` 预发布中。中心机按当前 Lite 版本、架构和后端验签。Claude Code 和 Grok 的程序从官方源下载，DSH 从同一预发布下载带运行环境的包。Grok 统一版同时报告内部版本和公开版本，升级按公开版本比较。
- Codex 使用 Lite 内嵌的版本和 SHA-512。新版本要求变更时，先更新本体，再单独执行 `cli-remote cli update codex`。如果需要降级，使用 `cli-remote cli install codex` 显式对齐。App Server 与 Exec Server 版本不一致或无法确认时，Codex 连接会被拒绝，其他后端可继续使用。回滚也须符合当前 Lite 锁定的 Codex 版本。
- 离线操作可在 `cli check`、`cli install` 或 `cli update` 后加 `--from /path/to/directory`。目录中放入对应的 `<后端>-linux-<架构>.json` 签名文件和原名安装包。Codex 只需 `codex-<版本>-linux-<架构>.tgz`。用户提供的源目录不会被清理。

### 磁盘清理

Lite 的 gzip、工作机执行包和各家托管安装包在安装完成或失败后删除临时副本。中心机按需下载的 Codex 包在最后一个 SSH 传输结束后删除。要为离线工作机保留安装包，请显式运行 `cli-remote prefetch codex linux-x64` 或 `linux-arm64`。旧版本留下的包缺少预取标记，如需保留，请在清理前重跑一次预取。

成功切换后自动检查本次更新对应的缓存。保留当前版、上一版和运行中的程序。无活动实例时清理多余的托管安装，废弃的 Lite 和配套执行目录保留七天。运行 `cli-remote cleanup` 预览项目和估算大小，确认后执行 `cli-remote cleanup --apply`。手动清理可以立即移除未标记保留的 Codex 压缩包。会话、配置、凭据、用户原本安装的 CLI 不在清理范围内。

## 构建

开发机使用 Bun 1.4.5、GCC 和静态 libc。Lite 内嵌对应架构的 [Claude 隔离启动器](claude-linux.md)，一并由原发布清单签名覆盖，无额外发布文件。x64 Ubuntu 构建 ARM64 需要 `gcc-aarch64-linux-gnu` 和 `libc6-dev-arm64-cross`。反向交叉构建需要 `x86_64-linux-gnu-gcc` 和相应的静态 libc。使用预构建 Lite 的机器不需要编译器。签名发布和独立版测试还需 `gzip`。在仓库根目录运行以下命令。

```sh
bun install --frozen-lockfile
bun run build                    # dist/cli-remote，当前平台
bun run build --all              # dist/cli-remote-<平台>，两个 Linux 平台
bun run build linux-arm64        # 只构建一个目标
bun --no-env-file src/main.ts --help
```

开发构建支持 Codex 按需分发，未设置更新信任根，不能自动升级。源码运行时 B 直接使用 `node_modules` 内的原生执行器。交叉编译可能需要下载目标平台的 Bun。构建本身不发布任何文件。

## 签名、更新和回滚

发布者使用同一个 Ed25519 密钥签署初始发行和后续版本。程序内置对应的公钥，已安装版本会拒绝其他密钥签名的更新。请加密备份私钥，只在受信任的发布环境中使用。以下命令只在首次建立发布密钥时运行。

```sh
umask 077
mkdir -p "$HOME/.config/cli-remote"
export CLI_REMOTE_SIGNING_KEY="$HOME/.config/cli-remote/release.pem"
test -e "$CLI_REMOTE_SIGNING_KEY" || openssl genpkey -algorithm ED25519 -out "$CLI_REMOTE_SIGNING_KEY"
```

本地发布构建时，`CLI_REMOTE_SIGNING_KEY` 指向私钥文件路径。执行 `bun run release` 默认生成两个 Linux 版本，输出到 `dist/release/`，可用 `CLI_REMOTE_DIST` 指定目录。一次构建包含 `cli-remote-linux-x64.gz`、`cli-remote-linux-arm64.gz`、`cli-remote-history-web.json`、`release.json`、`SHA256SUMS` 和 `install.sh`。发布时这六个文件须来自同一次构建。

### GitHub 发布

1. 在仓库 **Settings → Secrets and variables → Actions → New repository secret** 中创建 `CLI_REMOTE_SIGNING_KEY`。值填正式私钥的完整 PEM **内容**，保留换行以及首尾的 `-----BEGIN PRIVATE KEY-----` 和 `-----END PRIVATE KEY-----`。不要填路径、公钥或测试密钥。
2. 确认仓库允许工作流创建 Release，且版本标签与 `package.json` 匹配。CLI 使用 `0.x.x`，例如 `0.1.6` 对应 `v0.1.6`，发布说明放在 `docs/releases/v0.1.6.md`。Paseo 插件独立使用 `1.x.x`，插件标签示例为 `paseo-plugin-v1.1.1`，不会触发 CLI 发布。仅在更新插件版本时同步修改 `paseo-plugin/package.json` 和插件锁文件，测试会核对两者的版本。
3. 推送 `v*` 标签会触发[发布工作流](../.github/workflows/release.yml)。工作流检查版本、安装锁定依赖、运行类型检查和测试，签名构建并校验后创建 GitHub Release。缺少对应的发布说明时由 GitHub 自动生成。仓库公开且有正式 Release 后，匿名安装才能使用 `latest/download`。

也可以在已登录 GitHub CLI 的发布机上用以下命令完成第 1 步。该命令会覆盖同名 Secret，首次配置前请确认仓库中尚未设置它。

```sh
gh secret set CLI_REMOTE_SIGNING_KEY --repo wadaxiyang/cli-remote < "$HOME/.config/cli-remote/release.pem"
```

### 离线预下载

只要 B 可以直接下载，或者 A 在 B 首次回退到 SSH 时可以联网，就无需手动预下载。若两端都将离线，先在 A 上激活所需的签名清单，按 B 的架构准备文件。以下以 ARM64 为例，x64 工作机改用 `linux-x64`。

```sh
cli-remote update
cli-remote prefetch release linux-arm64
cli-remote prefetch codex linux-arm64
```

已激活所需版本时跳过第一步。只使用 Claude、Grok 或 DSH 的工作机可用 `init worker --lazy` 并省略 Codex 预下载。工作机仍需先安装可执行的 Lite。离线运行时可在 B 设置 `CLI_REMOTE_DOWNLOAD=ssh`。如果 A 也离线且没有缓存，B 将收到错误，已激活版本保持不变。

### 更新

在 A 选择一种来源，B 无需配置发布站或密钥。`update` 默认读取 GitHub 仓库最新 Release 的资产，也可设置 `CLI_REMOTE_RELEASE_SOURCE`。私有部署可以把发行目录复制到 A。

```sh
cli-remote update --from /path/to/signed-directory
# 或者
cli-remote update --from https://example.org/cli-remote/releases/v1
# 使用默认来源或环境变量
cli-remote update
# 回到上一个已激活版本，首次回滚回到原始启动文件
cli-remote update --rollback
```

A 验证完整签名清单，只安装并试启动本机架构的 Lite。已有匹配摘要的程序可以直接复用。下载时分别核对 gzip 包和解压后程序的 SHA-256。其他架构按需从签名版本对应的 GitHub 标签获取。指定本地目录或 HTTPS 镜像时，A 保存该版本的来源，回滚时同时恢复。请保留目录或提前预下载所需架构。镜像地址不应包含凭据、查询参数或片段。所有检查成功后才原子替换 `~/.cli-remote/releases/` 下的激活记录。断线、签名无效或包损坏都会中止更新。

已安装 [History Web 用户服务](../history-web/README.md#验证与分发) 的中心机 A 还会按签名清单的可选 `web` 摘要校验独立文件 `cli-remote-history-web.json`。镜像和离线目录应保留该文件。内容相同会复用已校验的目录。工作机和未安装 Web 的中心机均跳过此步骤。`install.sh` 仍只下载本机的 Lite 和校验表。

从 v0.2.4 及更早的官方启动器首次过渡时，旧版先激活 Lite。新版守护进程空闲重载后会替换识别出的旧启动器，并在后台补齐 Web。若补齐失败，原 Web 保留，查看 `journalctl --user -u cli-remoted` 并重新执行相同的更新命令。自定义启动脚本和符号链接不会被替换。此后新版启动器在激活 Lite 前完成 Web 检查。

从 v0.2.11 起，签名清单的 `claudeLauncher` 按架构记录 Lite 内嵌的 Claude 隔离启动器摘要，无需额外下载。启用了 [Linux 隔离](claude-linux.md) 的中心机会核对当前启动器，即使同版本也能修复缺失或过期的文件。回滚到没有该字段的版本时，从已校验的目标 Lite 提取启动器。若无法确认目标程序，更新中止。

- 支持默认系统路径和按摘要保存的用户路径。系统文件有变化时需要 sudo。自定义路径、AppArmor 规则、账号目录和身份标识保持原样。
- 需要更换启动器时，先排空空闲连接并暂停接收新任务。仍有任务、断线实例或查询时，请等守护进程空闲后重试。替换后验证命名空间，再切换 Web 和 Lite。后续激活失败时尝试恢复原启动器和 Web，并报告恢复失败的环节。
- 首次从 v0.2.10 或更早版本升级时，旧更新程序只处理它认识的组件。新守护进程在空闲重载后、接受 Claude 任务前补齐启动器。若无法免交互执行 sudo，隔离模式下的 Claude 暂停服务。请在中心机终端再次运行 `cli-remote update`，再用 `cli-remote runtime check cc --json` 检查结果。

升级和回滚都会触发[守护进程重载](usage.md#守护进程与断线重连)。使用 `cli-remote daemon status` 核对运行版本。空闲连接会自动释放，正在执行的任务和查询会继续运行。断线实例仍按原有期限等待重连。首次从旧版升级时，旧进程无法识别重载通知，可能仍需在客户端关闭空闲会话。

B 在初始化、执行 `cli-remote update` 或启动新的 ACP 时通过 SSH 向 A 查询版本。A 首次激活签名清单之前，请在两端安装同一发行版。清单激活后，B 按内置公钥验证清单，只获取自己平台的程序，按摘要保存在 `~/.local/share/cli-remote/releases/`。与已绑定中心机同步成功后，工作机保存经签名验证的激活清单。下次调用管理命令、`--help` 或 `--version` 会先选择缓存中的生效版本，无需为查看本地信息额外连接中心机。指定其他目标的临时调用不会覆盖绑定的激活记录。工作机拒绝 `update --from`、`update --rollback` 和 `prefetch`，这些操作由 A 统一执行。若校验或启动检查失败，本次启动报错，已运行会话保持原版本。设 `CLI_REMOTE_PIN=1` 可以固定使用当前直接调用的可执行文件，仍须与 A 版本一致。中心机拒绝分发版本不匹配的 Codex 包。

### 启动器与生效版本

默认安装的 `~/.local/bin/cli-remote` 还负责 `update`、`init` 和部分守护进程管理命令。旧版通过激活清单把多数命令转交给缓存里的新版，只有少数已知的旧入口会被替换。因此 `--version` 已更新时，负责下次升级的程序仍可能是旧版。

- 中心机激活或回滚时，将已验证的本机 Lite 复制到入口所在文件系统，复核 SHA-256 后原子替换入口。已有任务继续运行，守护进程仍等空闲后重载。
- 工作机在绑定、显式更新或新 ACP 会话与绑定中心机同步成功时更新入口。工作机只跟随中心机选定的签名版本。临时指定其他中心机、只做诊断或同步失败都不会切换入口。
- 首次替换时保留原始安装文件，供回滚到没有签名清单的初始状态使用。旧版备份由已知发行摘要识别。新版首次安装可来自离线复制，备份时以实际运行的默认安装文件为准，在同一用户的私有目录记录 SHA-256。签名版本之间的切换仍校验 Ed25519 清单。入口和缓存分开存储，清理缓存不会删除入口。
- 自定义脚本、符号链接及非默认位置的入口由用户维护。官方 v0.2.4 及以前的入口仍需经过一次旧流程。中心机在新版守护进程重载时迁移，工作机在同步成功时迁移。之后每次切换都使用已校验的目标程序，无需逐版登记摘要。

在两端分别对照 `cli-remote --build-id` 和 `cli-remote status --json` 的 `buildId`。前者来自直接启动的文件，后者来自生效程序。即使版本号相同，两项构建 ID 也应一致。首次迁移时请先等待中心机守护进程空闲重载，再在工作机运行 `cli-remote update`。

## 沙箱诊断

工作机的 `doctor` 和各后端的 `doctor` 检查当前安装，不下载、修复或切换版本。Codex 执行包尚未安装时会给出提示，汇总诊断显示警告，执行器、沙箱和完全访问均标记为未测试。执行包损坏时诊断失败。启动 Codex 可安装或修复，再运行诊断。

执行包已安装时，Linux 上的 `codex doctor` 先验证传输、执行器注册和账号，再用同一个原生程序运行 `codex sandbox -- /bin/echo cli-remote-ok`。不请求模型。系统缺少 `bwrap` 时 Codex 可以使用随包携带的版本。若系统拒绝用户命名空间或网络初始化，请管理员检查 AppArmor、内核或容器策略。诊断会区分缺失组件和疑似权限限制。默认情况下沙箱失败返回非零状态。

在 Ubuntu 24.04 工作机上，若出现 `bwrap: loopback: Failed RTM_NEWADDR: Operation not permitted`，可运行 `sudo journalctl -k --since '5 minutes ago' | grep unprivileged_userns` 核对失败时刻的 AppArmor 记录。若确认由此限制引起，请管理员按 [Codex 官方指南](https://learn.chatgpt.com/docs/sandboxing#prerequisites) 安装系统版 `bubblewrap`，检查并加载 Ubuntu 提供的 `bwrap-userns-restrict` 规则。该规则适用于所有使用 `/usr/bin/bwrap` 的程序，子进程仍受限。保留全局用户命名空间限制，无需授予宿主机网络管理权限。

以工作机用户运行 `/usr/bin/bwrap --unshare-user --unshare-net --ro-bind / / /bin/true`，确认退出码为 0。再运行 `cli-remote codex doctor`，确认输出 `worker sandbox: ok`。若前者通过而后者仍失败，请检查启动客户端或 Paseo Daemon 的环境能否从 `PATH` 找到系统版 `bwrap`。

完全访问预检通过 App Server 的 `configRequirements/read` 核对受管策略，并在工作机直接运行固定的 `/bin/echo`。预检不调用模型，也不执行项目命令。显式选择 [完全访问](usage.md#codex-权限) 后仍会测试沙箱，沙箱失败只产生警告。无法确认完全访问、执行器注册失败或其他必要检查失败时，诊断仍会返回非零状态。程序不会自动提权、修改系统策略或关闭沙箱。Claude 可独立使用。

## 验证

```sh
bun run typecheck
bun test
CLI_REMOTE_TEST_SSH=1 bun test
bun run test:standalone
```

最后一项需要本机 OpenSSH 服务端和开发依赖。脚本使用临时密钥生成两次签名构建，隔离两端 HOME，使用模拟模型验证下载、缓存、升级、回滚、会话和工具。测试构建两个架构的 Lite，在本机验证异构文件分发。临时中心机只下载本机平台的 Codex 包。可设置 `CLI_REMOTE_TEST_PACKAGES` 指向存有该压缩包的目录。仅设置 `CLI_REMOTE_TEST_ARCHIVE` 指向单个压缩包时跳过双机角色测试。实机运行、回环测试和交叉编译需分别记录。

### 验证范围

- 在隔离的 Linux x64 目录验证了从 GitHub 下载 v0.1.4 Lite、从 npm 下载 Codex 0.177.4、校验和缓存复用。OpenSSH 回环测试通过不可达的 HTTPS 代理验证两类文件自动回退到 SSH。断点续传和异常响应由模拟 HTTP 测试覆盖。新下载流程尚未在两台独立机器或 ARM64 原生环境验收。
- 早期 SSH 分发流程的 Linux x86_64 双机测试中，工作机使用非 root 账号，PATH 中没有 Bun 或 Node.js。仅部署一个独立文件后，Claude 版本检查通过，未安装 Codex。Codex 第一次从 A 接收包并完成执行器认证，第二次直接复用缓存。工作机保留了 Ubuntu 的系统限制，两次沙箱检查都按预期报错。此次检查使用临时中心机配置，没有调用付费模型。
- Linux x86_64 签名构建的 OpenSSH 回环测试覆盖两端初始化、默认主机、延迟安装、更新、回滚、缓存修复和两个后端的 ACP 会话。ARM64 已交叉编译并校验官方 Codex 包，尚待原生平台验收。
