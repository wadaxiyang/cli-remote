# cli-remote

[简体中文](README.md) | English

**Sign in on one machine. Use Codex, Claude Code, Grok Build and DeepSeek Harness across your Linux servers.**

cli-remote connects two machines over SSH. The **center** runs the official CLI, handles model requests, and maintains native sessions. The **worker** holds your project. Edits, tests, and Git commands run there with the project's own dependencies and toolchain.

Multiple workers can share one center. Provider credentials stay on the center. Add Codex, Claude Code, Grok Build and DeepSeek Harness as separate agents in an editor or terminal client that supports the [Agent Client Protocol (ACP)](https://agentclientprotocol.com/).

```text
  Workstation                               Center
  ┌──────────────────────────┐              ┌──────────────────────────┐
  │ ACP client               │              │ Codex, Claude, Grok, DSH │
  │          ↕               │     SSH      │          ↕               │
  │ cli-remote               │ ◀──────────▶ │ cli-remote               │
  │          ↕               │              │          ↕               │
  │ Files · Bash · Git · MCP │              │ Login · Models · Threads │
  └──────────────────────────┘              └──────────────────────────┘
```

[Quick start](#quick-start) · [Wiki command reference](https://github.com/wadaxiyang/cli-remote/wiki/Commands-EN) · [Paseo plugin](#paseo-plugin) · [Editor setup](#editor-setup) · [Usage guide (中文)](docs/usage.md) · [Distribution (中文)](docs/distribution.md)

## Quick start

Both machines use the same Lite build for their architecture. The Linux builds target x64 and ARM64 with glibc. The worker needs non-interactive SSH access to the center. It can run under a regular user account without Bun, Node.js, or a provider login.

> [Upgrading to v0.3.6](docs/releases/v0.3.6.md) · Interrupted writes preserve the original file. This version also isolates approvals and tool results across sessions and improves reconnection and process cleanup.

> Upgrading from v0.2.5 with Codex? Update the center's Codex CLI to `0.178.0` after updating Lite. For a managed installation, run `cli-remote cli update codex` on the center. Workers sync the matching execution package with Lite.

### 1. Install on both machines

The installer picks the correct architecture, verifies the SHA-256 checksum, and uses `gzip` to extract the executable into `~/.local/bin`.

```sh
curl -fsSL https://github.com/wadaxiyang/cli-remote/releases/latest/download/install.sh | sh
export PATH="$HOME/.local/bin:$PATH"
```

> For an offline worker, copy the executable from a trusted machine with the same architecture. You can also [build from source](#build-from-source).

Run `cli-remote` in a terminal to open the management menu (Chinese). Use ↑ ↓ and Enter to select an action, Esc to go back and q to quit. Opening the menu reads local settings without connecting over SSH.

Choose the first item on an unconfigured machine or run `cli-remote init` for guided setup. The worker previews the SSH target, center ID, daemon and CLI versions before confirmation. The wizard installs Codex on demand. Use the explicit commands below for scripts.

### 2. Sign in and initialize the center

Install only the official CLIs you intend to use. Make sure the user service and non-interactive SSH sessions can find them.

| Backend | Version on the center | Sign in |
| --- | --- | --- |
| Codex CLI | `0.178.0` | `codex login` |
| Claude Code | `2.1.354` (tested) | `claude auth login` |
| Grok Build | `1.0.116` (managed public build) or `2.0.21` (tested unified build) | `grok login` |
| DeepSeek Harness | `0.3.0-rc.4` | `dsh web` |

```sh
cli-remote init center
cli-remote daemon status
```

This starts the user service `cli-remoted`. Updates install Lite for the center's own architecture. The center caches other Lite builds and Codex execution packages on the first SSH fallback. You can also [prefetch packages for offline workers](docs/distribution.md#离线预下载).

Claude ACP uses `/usr/bin/flock` on the center to prevent concurrent writes to the same session. The optional [Linux runtime](docs/claude-linux.md) (in Chinese) isolates the official system or managed Claude Code installation. Lite includes the launcher. Isolation is off by default. Run `cli-remote runtime --help` on the center for setup, diagnostics, privacy options and recovery.

### 3. Connect a worker

Replace `devbox` with an SSH host alias or `user@host`. Put ports, identity files, and jump hosts in `~/.ssh/config`.

```sh
ssh -o BatchMode=yes devbox true
cli-remote init worker --host devbox
```

The worker binds to the center over SSH and installs the Codex package for its architecture. The center selects the version. On a cache miss the worker tries GitHub Releases for Lite and npm for Codex, then falls back to the center over SSH.

Run `cli-remote update` on the center to select a release. Workers sync on the next ACP launch or immediately with the same command. The [default launcher](docs/distribution.md#启动器与生效版本) on each machine follows its active release.

Terminal downloads show a progress bar, bytes transferred and speed. When the file size is known, the bar includes a percentage and ETA. After two seconds without data, it shows the wait time. The `cli-remote update` command also shows update stages when files are already cached. Set `CLI_REMOTE_PROGRESS=0` to hide progress.

Append `--lazy` to the second command to defer installation until the first Codex session. Set `CLI_REMOTE_DOWNLOAD=ssh` on workers that must skip public downloads.

### 4. Check the connection from your project

Run the check for your chosen backend from the project root on the worker.

| Backend | Connection check | ACP launch command |
| --- | --- | --- |
| Codex with reconnect (default) | `cli-remote codex doctor` | `cli-remote codex` |
| Claude Code with reconnect by default | `cli-remote cc doctor` | `cli-remote cc` |
| Grok Build with the daemon | `cli-remote grok doctor` | `cli-remote grok` |
| DeepSeek Harness with account login | `cli-remote dsh doctor` | `cli-remote dsh` |
| Codex with SSH reverse forwarding | `cli-remote codex --direct doctor` | `cli-remote codex --direct` |

If you used `--lazy` and see `worker runtime: missing`, run the check again after starting Codex for the first time.

In daemon mode, look for `transport: cli-remoted`. Codex also runs a sandbox check on the worker. If the OS blocks it, `doctor` fails by default. For a trusted project, `cli-remote codex --daemon --full-access` explicitly disables the Codex sandbox and command approvals. Run `cli-remote doctor --backend codex --full-access` to check that mode. [Sandbox diagnostics](docs/distribution.md#沙箱诊断)

### Project instructions

Put shared rules in `AGENTS.md` at the project root on the worker. All four ACP backends can use it. Claude Code also reads `CLAUDE.md` for Claude-specific guidance. Run `cli-remote doctor` in the project directory to see matching files and how each backend loads them. [Directory scope, deduplication and session restore (Chinese)](docs/usage.md#工作机项目指令)

### Check machines and bindings

Run `cli-remote status` on either machine. A worker shows its configured SSH destination and checks the center's hostname, version and daemon. A center lists registered workers, active connections, detached instances and the last contact time.

| Where | Command | Purpose |
| --- | --- | --- |
| Center | `cli-remote workers` | List registered workers and their IDs. Supports `--json`. |
| Center | `cli-remote workers remove <id>` | Forget a registration. SSH access remains unchanged. |
| Worker | `cli-remote unbind` | Clear the binding locally and try to remove the registration on the center. |

Workers do not run a background service. A worker can stay registered after it disconnects. Last contact alone does not establish whether a worker is online.

## Center history

Run [cli-remote Web](history-web/README.md) separately on the center to browse matched sessions by worker, project and Paseo workspace. The service listens on loopback and supports local SSH forwarding. The center’s `cli-remote update` also updates History Web when the standard systemd user service is installed. Workers never download the separate Web bundle. With v0.2.4 or later on both machines, workers register session metadata over the existing daemon connection. Older builds and past sessions support manual import.

Run `cli-remote web passwd` in an interactive terminal on the center to set or reset your [Web account](history-web/README.md#web-账号). Sign-ins last 12 hours across page reloads.

For center-only Claude Code tasks, open **[Nightly tasks](history-web/README.md#夜间任务)** in the Web sidebar. Queue one-off or recurring prompts, run a sequence in a single conversation and read the results. Each task gets a private directory by default. Choose an existing center directory or enable web research per task in the editor. Schedules use Shanghai time with previews for Los Angeles and Toronto. Automatic scheduling is off by default.

## Paseo plugin

Run [Paseo](https://github.com/getpaseo/paseo) 0.21.5 or later on the **worker**. Plugin v1.2.8 was tested with SDK 0.22.0. After binding the worker to its center, install the plugin on the running Paseo daemon. Only enable trusted plugins. They run with your user permissions. Choose **Paseo 插件** on the worker menu to check, enable, install or update the plugin, or run the following commands.

```sh
paseo daemon config set pluginsEnabled true
paseo plugin install github:wadaxiyang/cli-remote:paseo-plugin
paseo plugin ls cli-remote
```

The CLI uses `0.x.x` and the Paseo plugin uses `1.x.x`. Each updates independently. For GitHub installations, run `paseo plugin update cli-remote` on the worker to update the plugin.

For local development, replace the second command with `paseo plugin install "$PWD/paseo-plugin"` from the repository root. Connect to the worker from desktop, web, or mobile. Open a project and select **Claude Code (Remote)**, **Codex (Remote)**, **Grok Build (Remote)** or **DeepSeek Harness (Remote)**. All four default to daemon mode.

The model picker lists remote models and their available thinking levels before you select a project. Paseo caches the results after the first connection to the center.

Set per-provider defaults in plugin settings and change individual sessions with Paseo’s permission picker. Use **Import session** to reopen Remote sessions from the same worker and center. From CLI v0.1.11 and plugin v1.1.8, Grok and DSH default to Auto and restore the last saved permission mode on import. Reviews may use additional model tokens.

Click **cli-remote** at the top of the sidebar for center status and active connections. Open **Manage worker** for diagnostics, sync and maintenance without a project. Choosing a Remote provider in **New workspace** shows a connection check beside the model picker.

Search for `cli-remote` in the workspace **Command Center**. Open **Dashboard** to compare versions, inspect project connections, run diagnostics, sync updates or read worker logs. With an agent selected, open **Session connection** to see its transport, connection state and successful reconnect count.

Use **Settings → Plugins → cli-remote** to toggle providers and opt into quota alerts or Claude Code sign-in reminders. Leave the host empty to use the worker binding. See the [plugin guide](paseo-plugin/OVERVIEW.md).

Open **Usage** in Paseo or run `paseo usage` to see the center's subscription limits for Claude, Codex and Grok. In **Usage → DeepSeek Harness (Remote)**, pin **Total (CNY)** to show the amount in the sidebar. Recharge and bonus balances remain separate in details. The CLI command is `cli-remote usage dsh`. Workers sharing a login see the same quota.

Open **Command Center → cli-remote · Workspace team** to choose a lead and members for this workspace. Save the team and select **Start new lead**. Mix Remote providers or assign the same model to separate roles. Only the lead gets the delegation tool. [Setup and limits](paseo-plugin/OVERVIEW.md#workspace-teams)

## Editor setup

Open the worker's project in an ACP client. The client launches the command and exchanges protocol messages over stdio. Running the launch command in a terminal will wait for ACP input.

For [custom agents in Zed](https://zed.dev/docs/ai/external-agents), merge the following into `settings.json`. If your editor cannot find `cli-remote`, use its absolute path for `command`.

```json
{
  "agent_servers": {
    "Codex (remote)": {
      "type": "custom",
      "command": "cli-remote",
      "args": ["codex"]
    },
    "Claude Code (remote)": {
      "type": "custom",
      "command": "cli-remote",
      "args": ["cc"]
    },
    "Grok Build (remote)": {
      "command": "cli-remote",
      "args": ["grok"]
    },
    "DeepSeek Harness (remote)": {
      "command": "cli-remote",
      "args": ["dsh"]
    }
  }
}
```

Choose **Codex (remote)**, **Claude Code (remote)**, **Grok Build (remote)** or **DeepSeek Harness (remote)** in the Agent panel to start a session. Each process serves one project. The client's `cwd` must match the directory where it starts the process.

## Common commands

[Commands and flags](https://github.com/wadaxiyang/cli-remote/wiki/Commands-EN) · [Troubleshooting](https://github.com/wadaxiyang/cli-remote/wiki/Troubleshooting-EN)

| Task | Where | Command |
| --- | --- | --- |
| List Claude models and thinking levels | Worker project directory | `cli-remote models cc` or `cli-remote models cc --global` to exclude project preferences |
| List Grok models and thinking levels | Either | `cli-remote models grok` or `cli-remote models grok --refresh` |
| Show usage, remaining quota and reset times | Either | `cli-remote usage` or `cli-remote usage --json` |
| Show DeepSeek account balances | Either | `cli-remote usage dsh` |
| Bypass the center’s 60-second cache | Either | `cli-remote usage grok --refresh` |
| Check all backends and the local environment | Either | `cli-remote doctor` |
| List project history or all projects on this worker | Worker | `cli-remote sessions` or `cli-remote sessions --all` |
| Follow connections for this project | Worker | `cli-remote connections --json --watch` |
| Read the last 50 local events | Either | `cli-remote logs` |
| Preview stale caches and orphaned processes | Either | `cli-remote cleanup` |
| Apply the cleanup | Either | `cli-remote cleanup --apply` |
| Show the role and saved center | Either | `cli-remote status` |
| Use another center for one session | Worker | `cli-remote cc --host otherbox` |
| List active instances | Center | `cli-remote daemon status` |
| Update cli-remote and its active managed components | Center | `cli-remote update` |
| Show CLI sources and cached recommendations | Center | `cli-remote cli list` |
| Refresh signed recommendations | Center | `cli-remote cli check` |
| Install a managed CLI alongside the system installation | Center | `cli-remote cli install grok` |
| Update one CLI or all installed CLIs | Center | `cli-remote cli update grok` or `cli-remote cli update --all` |
| Roll back a CLI | Center | `cli-remote cli rollback grok` |
| Sync with the center immediately | Worker | `cli-remote update` |

Run `cli-remote doctor --json` to compare installed CLIs with the [tested versions](compatibility.json). Version checks, account access and sandbox diagnostics are reported separately. [GitHub Actions](.github/workflows/upstreams.yml) checks upstream changes daily. Workers need no access to public registries.

Workers sync when starting an agent. `doctor` checks the current installation without downloading software. If the Codex runtime is missing, it reports that execution remains untested. During updates and rollbacks, workers close idle connections automatically. The daemon waits for running tasks and pending approvals before switching versions. See [updates and rollback](docs/distribution.md#更新).

### Execution and data

- **Project tools** run on the worker, including file operations, shell commands, Git, and client-provided MCP tools. MCP servers and hooks configured on the center may still run there.
- **Model requests** originate from the official CLI on the center. Prompts, code excerpts, and tool results pass through the center and may reach the model provider.
- **Sessions** are scoped to the backend, SSH destination, worker, and project. Resume on the original worker. Local records are plain text. The center may also retain native sessions.
- **Reconnect** can continue an active turn while both processes stay alive. The daemon keeps disconnected instances for 30 minutes by default. After a center restart, all four Remote providers in Paseo can restore the conversation on the next prompt if the worker ACP process and original history are still available. Submitted messages are never sent again by the reconnect logic. See [reconnect behavior](docs/usage.md#守护进程与断线重连) and [session storage](docs/usage.md#会话与数据).
- **Codex session in use**? Run `cli-remote codex recovery <session-id>` from the original worker project or select **Check Codex session** under **Session connection** in Paseo. Only a verified, disconnected instance dedicated to that conversation can be stopped. [Recovery steps](paseo-plugin/OVERVIEW.md#codex-session-recovery).

## Build from source

Build on Linux with [Bun](https://bun.sh/), GCC and static libc. Cross-compilation requires the [target toolchain](docs/distribution.md#构建). You can copy the binary to other machines with the same architecture. Development builds do not support signed updates.

```sh
git clone https://github.com/wadaxiyang/cli-remote.git
cd cli-remote
bun install --frozen-lockfile
bun run build
install -Dm755 dist/cli-remote "$HOME/.local/bin/cli-remote"
export PATH="$HOME/.local/bin:$PATH"
```

Linux x64 has been tested natively. ARM64 has been cross-compiled and awaits native testing. See [AGENTS.md](AGENTS.md) for development and test instructions. The [reliability report (Chinese)](docs/reliability-report.md) covers fault injection, long runs and validation of each backend.

## Architecture and upstreams

cli-remote maintains its own copy of the SSH transport, process management, and Claude Code integration derived from [cc-remote](https://github.com/AkaraChen/cc-remote). It uses the [ACP TypeScript SDK](https://github.com/agentclientprotocol/typescript-sdk) and delegates authentication, model calls, and context management to the official CLIs.

| Backend | Integration |
| --- | --- |
| Codex CLI | [codex-acp](https://github.com/agentclientprotocol/codex-acp) connects to [OpenAI Codex](https://github.com/openai/codex). The center runs App Server and the worker runs Exec Server. See the [design notes](docs/codex.md). |
| Claude Code | [claude-agent-acp](https://github.com/agentclientprotocol/claude-agent-acp) and the [Claude Agent SDK](https://platform.claude.com/docs/en/agent-sdk/overview) handle sessions and tool dispatch. See the [upstream tracking notes](docs/upstream.md). |
| Grok Build | [Grok Build](https://github.com/xai-org/grok-build) runs its official ACP agent on the center. The worker serves MCP tools through the encrypted daemon channel. [Integration notes (中文)](docs/grok.md). |
| DeepSeek Harness | [Official ACP](https://github.com/deepseek-ai/deepseek-harness) uses the center’s DeepSeek account and the same worker MCP bridge as Grok. The worker replays saved text on import. |

[MIT License](LICENSE)
