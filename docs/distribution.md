# 独立版、组件分发与更新

## 部署

A 是中心机，B 是工作机。两端按各自操作系统和 CPU 选择独立文件。支持的构建目标为 `linux-x64`、`linux-arm64`、`darwin-x64` 和 `darwin-arm64`。从可信渠道取得初始文件，在两端分别安装到固定位置。例如在 Linux x86_64 上运行以下命令。

```sh
mkdir -p "$HOME/.local/bin"
install -m 755 cli-remote-linux-x64 "$HOME/.local/bin/cli-remote"
export PATH="$HOME/.local/bin:$PATH"
```

在 A 安装并登录所需的官方 CLI，保证守护进程能找到它们。只在 A 运行以下命令。

```sh
cli-remote daemon install
cli-remote daemon status
# 可选。参数是 B 的平台
cli-remote prefetch codex linux-x64
```

A 的 `~/.local/bin/cli-remoted` 提供 SSH 子命令。保留安装时的可执行文件。即使 Codex 使用默认的 SSH 反向转发模式，首次获取执行器也需要这个入口。A 不使用 systemd 时可在安装前设置 `CLI_REMOTE_NO_SYSTEMD=1`。

在 B 的项目目录中运行 `cli-remote cc --host devbox doctor` 或 `cli-remote codex --host devbox doctor`。去掉 `doctor` 就是 ACP 启动命令。Codex 可加 `--daemon` 开启断线重连。建议先运行检查，避免首次下载超过客户端的启动超时。

## 组件来源和缓存

- Bun 运行时、两个 ACP 适配器、MCP 桥接和守护程序一起编译。无需在 B 安装系统 Bun、Node.js、npm 或解压命令。项目依赖、自定义 MCP 服务及其运行环境仍由 B 提供。
- 首次使用 Codex 时，B 按自己的平台申请官方 `@openai/codex` 压缩包。A 从固定的 npm 地址下载并核对内嵌 `bun.lock` 的 SHA-512。A 的缓存位于 `~/.cli-remote/packages/`，同一个包的并发下载使用文件锁协调。A 可以预取，B 无需访问公共下载站。
- B 收到 SSH 字节流后独立校验，再通过 Bun 解压到临时目录，保留 Codex 的原生资源布局。安装位置为 `~/.local/share/cli-remote/runtimes/codex/<平台>/<版本>/`。新会话启动时校验主要程序，损坏时重新获取。Linux x64 的 0.177.4 压缩包约 150 MiB，解包后约 401 MiB。升级会保留旧目录。仅使用 Claude 不会下载这些文件。
- A 的厂商 CLI 和登录凭据不随这些包下发。更新不替换 A 自行安装的厂商 CLI。升级前请检查其与锁定版本的兼容性。缓存和会话是不同的目录，清理时不要删除使用中的版本或会话数据。

## 构建

开发机使用 Bun 1.4.5。在仓库根目录运行以下命令。

```sh
bun install --frozen-lockfile
bun run build                    # dist/cli-remote，当前平台
bun run build --all              # dist/cli-remote-<平台>，四个平台
bun run build linux-arm64        # 只构建一个目标
bun --no-env-file src/main.ts --help
```

开发构建支持 Codex 按需分发，未设置更新信任根，不能自动升级。源码运行时 B 直接使用 `node_modules` 内的原生执行器。交叉编译可能需要下载目标平台的 Bun。构建本身不发布任何文件。

## 签名、更新和回滚

发布者使用同一个 Ed25519 密钥签署初始发行和后续版本。私钥只在发布机保留。以下命令只在首次建立发布密钥时运行，务必备份，切勿覆盖已有密钥。

```sh
umask 077
mkdir -p "$HOME/.config/cli-remote"
export CLI_REMOTE_SIGNING_KEY="$HOME/.config/cli-remote/release.pem"
test -e "$CLI_REMOTE_SIGNING_KEY" || openssl genpkey -algorithm ED25519 -out "$CLI_REMOTE_SIGNING_KEY"
```

每次发布都设置 `CLI_REMOTE_SIGNING_KEY`，更新 `package.json` 版本后执行 `bun run release --all`。发布目录由 `CLI_REMOTE_DIST` 指定，默认 `dist`。将本次签名生成的 `release.json` 和清单列出的可执行文件放在同一目录或同一个 HTTPS 发布地址。不要混入其他构建的同名文件。Ed25519 校验用于 cli-remote 的更新链，不代替 macOS 系统的开发者签名与公证。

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

A 校验签名、目标架构和所有文件的 SHA-256，并试启动本机版本。所有检查成功后才原子替换 `~/.cli-remote/releases/` 下的激活记录。断线、签名无效或包损坏都会中止更新。已有 daemon 实例包括断线等待重连的实例都结束后，服务再切换版本。新版本如更换了 Codex 依赖，按需获取对应平台包。

B 启动新的 ACP 或 `doctor` 时通过 SSH 查询 A，按内置公钥验证清单，只获取自己平台的程序，按摘要保存在 `~/.local/share/cli-remote/releases/`。启动文件保持原位。若校验或启动检查失败，本次启动报错，已运行会话保持原版本。设 `CLI_REMOTE_PIN=1` 可以固定使用当前直接调用的可执行文件，仍须保证与 A 兼容。旧 Codex 包只有已缓存时才可继续分发。

## 沙箱诊断

Linux 上的 `codex doctor` 先验证传输、执行器注册和账号，再用同一个原生程序运行 `codex sandbox -- /bin/echo cli-remote-ok`。不请求模型。系统缺少 `bwrap` 时 Codex 可以使用随包携带的版本。若系统拒绝用户命名空间或网络初始化，请管理员检查 AppArmor、内核或容器策略。诊断会区分缺失组件和疑似权限限制，返回非零状态。程序不会自动提权、修改系统策略或关闭沙箱。Claude 可独立使用。

## 验证

```sh
bun run typecheck
bun test
CLI_REMOTE_TEST_SSH=1 bun test
bun run test:standalone
```

最后一项需要本机 OpenSSH 服务端和开发依赖。脚本使用临时密钥生成两次签名构建，隔离两端 HOME，使用模拟模型验证下载、缓存、升级、回滚、会话和工具。默认由临时中心机下载一次官方 Codex 包。已有同一平台版本的原始压缩包时可设置 `CLI_REMOTE_TEST_ARCHIVE` 指向它。实机运行、回环测试和交叉编译需分别记录。

### 验证范围

- Linux x86_64 双机测试中，工作机使用非 root 账号，PATH 中没有 Bun 或 Node.js。仅部署一个独立文件后，Claude 版本检查通过，未安装 Codex。Codex 第一次从 A 接收包并完成执行器认证，第二次直接复用缓存。工作机保留了 Ubuntu 的系统限制，两次沙箱检查都按预期报错。此次检查使用临时中心机配置，没有调用付费模型。
- Linux x86_64 的签名构建在 OpenSSH 回环测试中覆盖更新、回滚、缓存修复和两个后端的 ACP 会话。Linux ARM64 和 macOS 双架构已完成交叉编译，四个平台均核对了 npm 压缩包校验值和目录布局。另三种目标仍待原生平台验收。
