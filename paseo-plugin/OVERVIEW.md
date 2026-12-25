# cli-remote for Paseo

Run Codex, Claude Code, Grok Build or DeepSeek Harness with the login on your center and the files, shell, Git and project tools on your Paseo worker. This plugin adds **Claude Code (Remote)**, **Codex (Remote)**, **Grok Build (Remote)** and **DeepSeek Harness (Remote)** alongside Paseo's own providers.

## Install on the worker

Use Paseo 0.21.5 or later. Plugin 1.2.7 was tested with the Paseo 0.22.0 SDK. Install the current cli-remote Lite on the center and worker first. Sign in to the official CLIs on the center and run `cli-remote init center` there.

On the machine running the Paseo daemon, bind the worker to your center. Skip this step if it is already bound.

```sh
cli-remote init worker --host devbox
```

With Paseo running, enable plugins and install the plugin. Only enable plugins you trust. They run with your user permissions.

```sh
paseo daemon config set pluginsEnabled true
paseo plugin install github:wadaxiyang/cli-remote:paseo-plugin
paseo plugin ls cli-remote
```

For a local checkout, use `paseo plugin install "$PWD/paseo-plugin"` from the repository root instead of the GitHub command. The daemon loads the source directly. No separate plugin build or npm install is required.

## Use

Connect to the worker in Paseo. Open a project there and select **Claude Code (Remote)**, **Codex (Remote)**, **Grok Build (Remote)** or **DeepSeek Harness (Remote)**. Each session launches a separate ACP process in that project's directory. The plugin requires an absolute worker directory even in a standalone workspace. If Paseo supplies no directory, select a project before starting the session.

You can browse remote models before selecting a project. Pick a model to see its supported thinking levels. The first lookup connects to the center and may install the worker runtime on a lazy Codex setup. Discovery uses an isolated session without sending a prompt. If a model rejects selection, it is skipped.

With plugin 1.1.3 and CLI 0.1.7, a blue arrow identifies remote providers in the picker and Usage. Claude's Default rows include the model and effort when the SDK can resolve them. For concrete startup choices, Codex, Grok and DSH keep their IDs and show the default next to the selected value. Grok Auto remains separate. The picker shows the last catalog snapshot. Check Session connection for the live selection after switching models or resetting effort.

For Claude Code, the center checks models and thinking levels in one temporary ACP session. The worker resolves project preferences from `.claude/settings.json` and `.claude/settings.local.json` with the Claude Agent SDK. The center caches each worker, project and settings combination separately for five minutes. A change to model preferences invalidates the picker’s cache key. New sessions apply project defaults unless you choose an override. Restored sessions keep their previous selections.

Starting with plugin 1.2.6, if a Claude session no longer offers Fast mode after a model change, reopening the session skips a saved **Off** value. This prevents `Unknown config option: fast` on models such as Opus 5.6. Explicit requests to enable Fast mode still go to Claude for validation.

Run `cli-remote models cc` in the worker’s project directory. Add `--global` to compare the list before project selection or `--refresh` to bypass the center cache.

For Grok Build, the center checks thinking levels in one temporary ACP session and returns the whole list. It shares concurrent requests and caches the list for five minutes. Run `cli-remote models grok --refresh` before refreshing Paseo to force a fresh center check. Older workers still use per-model ACP discovery.

Paseo caches global and project catalogs separately. Refresh providers after changing accounts on the center. To inspect the list on the worker, run `paseo provider models cli-remote-codex --thinking`, replacing the ID with `cli-remote-cc`, `cli-remote-grok` or `cli-remote-dsh` for the other providers.

Under **Settings → Plugins → cli-remote**, leave **Center host** empty to use the worker's binding. Use an SSH alias in `~/.ssh/config` for a custom port or key. An explicit host only affects this plugin and does not change the saved worker binding. The executable defaults to `cli-remote` on PATH, with `~/.local/bin` and `~/.bun/bin` as fallbacks.

- Save settings before running checks. The host's settings apply to new sessions across all connected clients. Existing sessions keep their original processes.
- Disable each provider independently. All four default to the center daemon. Turning off Codex daemon mode requires SSH reverse forwarding. Claude, Grok and DSH always require the daemon.
- Check the center's identity and version, or run an individual backend's `doctor` on the worker. The Codex check runs a real sandbox command if the runtime is installed. A missing runtime produces a warning and stays uninstalled until first use. A policy denial needs administrator review.
- **Sync** follows the version selected by the center over SSH. The dashboard shows a progress bar when the transfer size is known and a spinner while waiting for data or size information. The worker downloads missing files from GitHub Releases and npm with SSH fallback. Set `CLI_REMOTE_DOWNLOAD=ssh` in the daemon environment to use only SSH. It requires a bound worker. The launcher version can differ from the signed version selected for a session. Update the plugin separately with `paseo plugin update cli-remote` for Git installations or `paseo plugin reload cli-remote` for local edits.

For Grok Build, use `grok login` on the center. Run `cli-remote grok doctor` from a project on the worker. This checks the Grok ACP connection, blocking hooks and worker MCP discovery without sending a prompt. New Paseo sessions default to Auto review.

DeepSeek Harness requires CLI 0.1.9 and plugin 1.1.4 or later. Sign in with `dsh web` on the center. Run `cli-remote dsh doctor` on the worker. The picker only lists models available through the account channel. DSH restores context on the center. On import, the worker replays previously mirrored user and assistant text.

## Sidebar and worker management

Click **cli-remote** at the top of the sidebar for a quick view of your worker, center and active connections. The dot turns green when SSH and the daemon are available and versions match, yellow for a version difference, red for a failed check and gray while checking, unconfigured or unknown. Adjust visibility in **Settings → Sidebar**.

Open **Manage · Diagnostics & updates** or search for **Manage worker** in the Command Center without opening a project. Diagnostics run in the worker user’s home directory. The connection list covers the current Paseo daemon’s tracked projects on this center and refreshes every 15 seconds. Select a row to open the agent.

In **New workspace**, selecting a Remote model shows a connection check next to the model picker. Tap to retry. The check never sends a prompt or blocks submission. Direct Codex mode does not require the daemon. Run project diagnostics for tool and permission checks.

Each Paseo daemon shares one in-memory connection check across clients. The first visible view checks immediately when the cache is empty. Idle sidebars check every five minutes. Open popovers and dashboards check every minute. Opening the popover or selecting a Remote provider requests a fresh check if the last reading is at least 30 seconds old.

Failed checks retry after 15, 30 and then 60 seconds until recovery. **Check** requests a fresh reading for everyone. A check already in progress is shared. Polling stops when all clients disconnect or move to the background. Returning to the foreground checks for an expired reading. Optional quota alerts run independently.

## Workspace teams

Workspace teams are available starting with cli-remote v0.2.1 and plugin v1.2.0. Update the center first, then sync the worker and update the plugin. In **Settings → Host → Tools & prompts**, enable Paseo tools and allow `create_agent` and the attached `team_status` and `team_prepare` tools for the lead. In **Agent profiles**, choose an enabled Remote provider, model and explicit mode for each role. Give members distinct names. Add responsibilities to the system prompt and delegation hints to **When to use**.

From **New tab (+)** or **Command Center**, open **cli-remote · Workspace team**, choose a lead and one to sixteen member profiles, select **Save**, then **Start new lead**. If another client updates the team or profiles, refresh and check the modes before starting. Existing chats stay independent. The same model or profile can run in multiple sessions. Describe the desired outcome. The lead uses the profile hints to split independent work and calls `delegate` with a role and task. Paseo creates an attached child in that workspace and reports completion, errors and approval requests. Check **Subagents** for full results before retrying a timed-out request.

Clearing a preset only removes the workspace selection. An existing lead keeps its original profile IDs and resolves member settings again when reopened. A missing profile or an unsupported worker blocks the launch. Profiles share a working directory, so coordinate writes. Only the lead receives the delegation tool. Team members have no built-in Paseo management tools and native delegation is disabled. The plugin also checks the recorded parent when opening an attached agent, including after a restart. Shell access and custom tools can still run other programs. The default limits are three simultaneous members across the workspace and eight assignments per user request. Set either to zero for unlimited use. These limits do not guarantee a spending cap.

After an interruption, the lead can use `team_status` to list up to 100 recent unarchived members attached to this lead in this workspace. Pass a listed `agentId` to recover the latest assistant reply from the last 32 timeline entries, capped at 3,000 characters. A closed session alone does not prove success.

The worker calls `team_prepare` internally before creation. A stable `taskId` allows the same lead and role to reuse the original unarchived session across wording changes. Without an ID, matching uses the exact trimmed task. Set `retryOf` to the latest finished agent ID for that role to rerun after changes. A retry counts as a new assignment. Repeating the same retry returns its existing session.

Changes to selected profiles block new dispatches and lead recovery. Check the model and mode, confirm the preset and start a new lead. Existing work keeps its original permissions. Refresh **Team activity** to check concurrency, recent assignment counts and pending approvals, or open a session. Canceling a lead turn or archiving the lead stops and soft-archives its active members. Use **Stop and archive** for an individual member. Closing the tab does not cancel work. Stopping a member does not undo file changes.

## Dashboard and session connection

Search for `cli-remote` in the workspace **Command Center**. The dashboard follows Paseo's English or Chinese locale.

- **Dashboard** shows the worker binding, effective center, versions, SSH and daemon status. **Diagnose project** checks enabled providers in the actual workspace directory. **Sync from center** shows progress as the worker verifies and activates the release.
- **Session connection** shows the selected agent's transport, live status, retry count and successful reconnects. The workspace view lists connections for this workspace and center. Workers through v0.1.3 lack live status. Update the worker CLI and open a new session to start tracking.
- **Logs** filters the last 100 worker events. **Cleanup** requires a preview and a separate confirmation within 60 seconds. These operations cover the worker user account across projects.

For a session-in-use error, see [Codex session recovery](#codex-session-recovery).

While a Remote agent runs, the chat footer and **Session connection** show automatic retries. Codex reports upstream retries and overload. All four daemon transports report SSH reconnects, which take priority until replay finishes. The countdown shows when the next attempt starts. If the delay is unavailable, the footer shows elapsed time. The notice clears on progress or completion and stays out of the conversation history. Update both CLIs and the plugin to enable timing.

In a worker project directory, run `cli-remote connections --json --watch` to follow changes for all local ACP clients. Each line contains a complete snapshot.

## Codex permissions

**Codex auto review timeout (seconds)** applies when a remote Codex process opens or resumes a session. Leave it blank to inherit the worker’s `CLI_REMOTE_CODEX_AUTO_REVIEW_TIMEOUT_MS` (milliseconds, default 600000). Enter `900` for 15 minutes or `0` for no review deadline. The setting preserves the selected permissions and sandbox. Cancellation and transport timeouts still apply.

The chat footer and **Session connection** show pending auto reviews, the longest wait and the per-review limit. A busy warning means the same Codex connection reported overload. The panel also shows the latest review result. Approval alone does not confirm execution.

**Default Codex permissions** in settings controls new sessions on the worker. Leave it at **Codex default** or select read-only, workspace write, auto review or full access. Saving full access requires explicit confirmation. It disables the Codex sandbox and command approvals, allowing access to files and network available to the worker user.

To change just one connected Codex agent, open **Session connection**. If the sandbox fails and the full access preflight succeeds, select **Switch to full access…** while idle and confirm. Paseo changes only this session. No command is replayed. Use the native mode picker to restore restricted access.

## Usage and balances

Open **Usage → DeepSeek Harness (Remote)** to view the center account’s recharge and bonus balances. You can also run `cli-remote usage dsh --refresh`. Balance support requires CLI 0.1.10 and plugin 1.1.5 or later. Select the pin beside **Total (CNY)** or **Total (USD)** once on each device. Totals combine recharge and bonus amounts within each currency. The Paseo 0.22.0 SDK has no native yuan unit, so each credit represents one yuan. The sidebar displays just the number for CNY and may abbreviate large amounts. Balances do not trigger percentage alerts.

Open Paseo’s **Usage** or run `paseo usage` to check limits for Claude, Codex and Grok. Paseo controls how percentages appear. The plugin’s sidebar panel and dashboard do not poll for usage. The center may report a weekly limit alone, both a five-hour and a weekly limit, or additional model limits. Workers sharing the same center login see the same quota.

Use Refresh in Paseo or run `paseo usage --refresh`. To bypass the center cache directly, run `cli-remote usage --refresh` on the worker, adding `--host <host>` for a plugin-specific center. Usage always requires the center daemon, including when Codex sessions use direct SSH. Check both cli-remote versions and the center login if reports are unavailable.

Grok retries a transient failure once. If both attempts fail, the center can return a reading up to ten minutes old, marked **Stale**. Usage details show the original time and failure reason. Stale readings never trigger quota alerts or carry over a reset.

Enable **Quota alerts** in settings to check usage every five minutes and receive Paseo notifications. The default threshold is 20% remaining. Each window can trigger a low quota notification and another on exhaustion. Alerts are off by default. Reloading the plugin clears its notification history.

### Claude Code sign-in reminders

The dashboard shows the center's Claude Code sign-in status and the latest expiry date when available. **Check sign-in** refreshes the reading. The worker launcher must be v0.2.3 or later because older launchers may inspect a different login. Check it with `CLI_REMOTE_PIN=1 cli-remote --version`.

Enable **Claude Code sign-in alerts** in settings for independent hourly checks, including at startup and after settings changes. Paseo sends a reminder at the most urgent applicable threshold of 7 days, 3 days or 1 day, on expiry, or when explicitly signed out. Tap the notification for sign-in instructions. Renew early because the login may end before the displayed deadline. Each worker deduplicates reminders until the plugin reloads. Notifications are off by default.

Only the official login status and sign-in expiry are used. The check makes no model requests. Missing dates, SSH errors and malformed responses do not trigger expiry alerts. The CLI emits no reminders.

## Permissions and import

Choose a default for each provider in plugin settings. Change individual sessions with Paseo’s mode picker. Claude and Codex use upstream modes. Starting with plugin 1.1.8, new Grok and DSH sessions default to Auto. Saved choices take precedence. Grok and DSH imports restore the last saved mode, including Full access. Older sessions without a recorded mode use Auto. Update both ends to CLI 0.1.11 or later before updating the plugin. Grok uses native Auto review and asks for confirmation when the worker cannot verify Auto mode for a call. Reviews may consume additional tokens. DSH 0.3.0-rc.2 and 0.3.0-rc.4 support experimental upstream review, which consumes additional model tokens. For rc.4, update both ends to cli-remote 0.2.6 or later. Other DSH versions use worker rules. Full access allows worker commands and external MCP tools without confirmation.

Use **Import session** in a workspace or **Show all** for other projects on this worker. Listing uses `cli-remote sessions --json` locally. For older projects, run `cli-remote sessions` in the original directory once to register its path. Reopening requires the same center, worker identity and project.

## Development

Run `npm ci`, `npm run typecheck` and `npm test` in `paseo-plugin/` with Node.js 22.16 or newer. Tests use the real Paseo SDK and a fixture ACP process.

Adapted from [AkaraChen/cc-remote](https://github.com/AkaraChen/cc-remote/tree/95f5d792534bdbe20a57794645a95394b81adff2/paseo-plugin) under the [MIT license](LICENSE).

## Codex session recovery

On the original worker, select the saved Codex agent and open **Session connection → Check Codex session**. Failed or closed agents also offer a check in the chat footer. This requires compatible worker and center CLIs, a running daemon with recovery support and a verified session mapping.

- If a client is still connected, close it first. A lost connection can take time to detect. Shared or ambiguous instances cannot be stopped here.
- For a disconnected instance, check its last known activity and estimated retention time. Wait for automatic release (30 minutes by default) or choose **Stop old instance and reopen…**. Confirm in the panel. If the client reconnects, check again. This can interrupt work and invalidate approvals. Saved history stays available.
- With no matching relay, choose **Retry connection**. If the old process stopped but reopening is unconfirmed, check again. The plugin only requests a reload of the selected saved agent and never resends a prompt. Check for completed actions before continuing.

To stop the disconnected instance directly from the original worker project, run `cli-remote codex recovery <session-id> --release` and reopen the conversation in your client. This takes effect immediately. Omit `--release` to inspect only. Find the native session ID with `cli-remote sessions --backend codex`.
