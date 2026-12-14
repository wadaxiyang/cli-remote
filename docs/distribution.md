# 独立版、组件分发与更新

## 部署

A 是中心机，B 是工作机。两端安装相同的 Lite 启动程序，按 CPU 选择 Linux x64 或 ARM64。发行文件内含 Bun，依赖系统的 glibc 加载器。首次公开发行后可直接从 GitHub Releases 安装。以下两条命令分别在 A、B 运行，`devbox` 是 B 能非交互登录的 A 的 SSH 别名。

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

- A 预取并校验两种架构的 Codex 包，安装 `~/.local/bin/cli-remoted` 作为 SSH 入口并启动服务。重复初始化会复用缓存和兼容的运行中服务。保留 Lite 的安装路径。无可用的 systemd 用户服务时使用后台进程，也可指定 `CLI_REMOTE_NO_SYSTEMD=1`。
- B 通过 SSH 检查 A 的角色和协议，按本机架构取回执行组件。只用 Claude 时可运行 `cli-remote init worker --host devbox --lazy`，首次使用 Codex 时再下载。`doctor` 成功后去掉该参数即可启动 ACP。Codex 可加 `--daemon` 开启断线重连。
- 角色按用户保存在 `~/.config/cli-remote/machine.json`，权限为 `0600`。初始化完成后才替换配置。更换中心机时在 B 重跑 `init worker`。A 要改作工作机时，先等会话结束再执行 `cli-remote daemon uninstall` 取消中心机角色。`status` 显示本地配置，`daemon status` 检查运行中的服务。
- [Paseo 插件](usage.md#paseo-插件) 用 `status --json` 读取本地角色、绑定和启动文件版本，带 `--host devbox` 时还会通过 SSH 核对中心机角色、协议和版本。`update --host devbox` 仅对已绑定的工作机生效，按指定中心机同步且不会改写绑定。

## 组件来源和缓存

- Bun 运行时、两个 ACP 适配器、MCP 桥接和守护程序一起编译。安装完成后，B 运行和更新时无需系统 Bun、Node.js、npm 或外部解压命令。项目依赖、自定义 MCP 服务及其运行环境仍由 B 提供。
- B 按自己的平台申请官方 `@openai/codex` 压缩包。A 从固定的 npm 地址下载并核对内嵌 `bun.lock` 的 SHA-512。A 的缓存位于 `~/.cli-remote/packages/`，同一个包的并发下载使用文件锁协调。可在 A 用 `cli-remote prefetch codex linux-x64` 单独补齐缓存。B 取得 Lite 后无需访问公共下载站。
- B 收到 SSH 字节流后独立校验，再通过 Bun 解压到临时目录，保留 Codex 的原生资源布局。安装位置为 `~/.local/share/cli-remote/runtimes/codex/<平台>/<版本>/`。新会话启动时校验主要程序，损坏时重新获取。Linux x64 的 0.177.4 压缩包约 150 MiB，解包后约 401 MiB。升级会保留旧目录。设置 `--lazy` 的工作机只使用 Claude 时不会下载这些文件。
- A 的厂商 CLI 和登录凭据不随这些包下发。更新不替换 A 自行安装的厂商 CLI。升级前请检查其与锁定版本的兼容性。缓存和会话是不同的目录，清理时不要删除使用中的版本或会话数据。

## 构建

开发机使用 Bun 1.4.5。签名发布和独立版测试还需 `gzip`。在仓库根目录运行以下命令。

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

本地发布构建时，`CLI_REMOTE_SIGNING_KEY` 指向私钥文件路径。执行 `bun run release` 默认生成两个 Linux 版本，输出到 `dist/release/`，可用 `CLI_REMOTE_DIST` 指定目录。一次构建包含 `cli-remote-linux-x64.gz`、`cli-remote-linux-arm64.gz`、`release.json`、`SHA256SUMS` 和 `install.sh`。发布时这五个文件须来自同一次构建。

### GitHub 发布

1. 在仓库 **Settings → Secrets and variables → Actions → New repository secret** 中创建 `CLI_REMOTE_SIGNING_KEY`。值填正式私钥的完整 PEM **内容**，保留换行以及首尾的 `-----BEGIN PRIVATE KEY-----` 和 `-----END PRIVATE KEY-----`。不要填路径、公钥或测试密钥。
2. 确认仓库允许工作流创建 Release，且版本标签与 `package.json` 匹配。例如 `0.1.0` 对应 `v0.1.0`。可在 `docs/releases/v0.1.0.md` 编写该版本的发布说明。
3. 推送 `v*` 标签会触发[发布工作流](../.github/workflows/release.yml)。工作流检查版本、安装锁定依赖、运行类型检查和测试，签名构建并校验后创建 GitHub Release。缺少对应的发布说明时由 GitHub 自动生成。仓库公开且有正式 Release 后，匿名安装才能使用 `latest/download`。

也可以在已登录 GitHub CLI 的发布机上用以下命令完成第 1 步。该命令会覆盖同名 Secret，首次配置前请确认仓库中尚未设置它。

```sh
gh secret set CLI_REMOTE_SIGNING_KEY --repo wadaxiyang/cli-remote < "$HOME/.config/cli-remote/release.pem"
```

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

A 验证清单签名和目标架构，按签名清单分别核对 gzip 包和解压后程序的 SHA-256，并试启动本机版本。已初始化的 A 还会根据候选版本的锁文件预取并校验两个架构的 Codex 包。所有检查成功后才原子替换 `~/.cli-remote/releases/` 下的激活记录。断线、签名无效或包损坏都会中止更新。已有 daemon 实例包括断线等待重连的实例都结束后，服务再切换版本。

B 执行 `cli-remote update`、启动新的 ACP 或 `doctor` 时通过 SSH 查询 A。A 首次激活签名清单之前，请在两端安装同一发行版。清单激活后，B 按内置公钥验证清单，只获取自己平台的程序，按摘要保存在 `~/.local/share/cli-remote/releases/`。启动文件保持原位。工作机拒绝 `update --from`、`update --rollback` 和 `prefetch`，这些操作由 A 统一执行。若校验或启动检查失败，本次启动报错，已运行会话保持原版本。设 `CLI_REMOTE_PIN=1` 可以固定使用当前直接调用的可执行文件，仍须保证与 A 兼容。旧 Codex 包只有已缓存时才可继续分发。

## 沙箱诊断

Linux 上的 `codex doctor` 先验证传输、执行器注册和账号，再用同一个原生程序运行 `codex sandbox -- /bin/echo cli-remote-ok`。不请求模型。系统缺少 `bwrap` 时 Codex 可以使用随包携带的版本。若系统拒绝用户命名空间或网络初始化，请管理员检查 AppArmor、内核或容器策略。诊断会区分缺失组件和疑似权限限制，返回非零状态。程序不会自动提权、修改系统策略或关闭沙箱。Claude 可独立使用。

## 验证

```sh
bun run typecheck
bun test
CLI_REMOTE_TEST_SSH=1 bun test
bun run test:standalone
```

最后一项需要本机 OpenSSH 服务端和开发依赖。脚本使用临时密钥生成两次签名构建，隔离两端 HOME，使用模拟模型验证下载、缓存、升级、回滚、会话和工具。默认由临时中心机下载两个 Linux 平台的官方 Codex 包。可设置 `CLI_REMOTE_TEST_PACKAGES` 指向存有两份原始压缩包的目录。仅设置 `CLI_REMOTE_TEST_ARCHIVE` 指向本机平台单个压缩包时跳过双架构角色测试。实机运行、回环测试和交叉编译需分别记录。

### 验证范围

- Linux x86_64 双机测试中，工作机使用非 root 账号，PATH 中没有 Bun 或 Node.js。仅部署一个独立文件后，Claude 版本检查通过，未安装 Codex。Codex 第一次从 A 接收包并完成执行器认证，第二次直接复用缓存。工作机保留了 Ubuntu 的系统限制，两次沙箱检查都按预期报错。此次检查使用临时中心机配置，没有调用付费模型。
- Linux x86_64 签名构建的 OpenSSH 回环测试覆盖两端初始化、默认主机、延迟安装、更新、回滚、缓存修复和两个后端的 ACP 会话。ARM64 已交叉编译并校验官方 Codex 包，尚待原生平台验收。
