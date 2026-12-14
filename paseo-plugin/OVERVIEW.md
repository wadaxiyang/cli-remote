# cli-remote for Paseo

Run Codex or Claude Code with the login on your center and the files, shell, Git and project tools on your Paseo worker. This plugin adds **Claude Code (Remote)** and **Codex (Remote)** alongside Paseo's own providers.

## Install on the worker

Use Paseo 0.21.3 or later. Install the current cli-remote Lite on the center and worker first. Sign in to the official CLIs on the center and run `cli-remote init center` there.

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

Connect to the worker in Paseo. Open a project there and select **Claude Code (Remote)** or **Codex (Remote)**. Each session launches a separate ACP process in that project's directory.

Under **Settings → Plugins → cli-remote**, leave **Center host** empty to use the worker's binding. Use an SSH alias in `~/.ssh/config` for a custom port or key. An explicit host only affects this plugin and does not change the saved worker binding. The executable defaults to `cli-remote` on PATH, with `~/.local/bin` and `~/.bun/bin` as fallbacks.

- Save settings before running checks. The host's settings apply to new sessions across all connected clients. Existing sessions keep their original processes.
- Disable either provider independently. Both default to the center daemon. Turning off Codex daemon mode requires SSH reverse forwarding. Claude always requires the daemon.
- Check the center's identity and version, or run an individual backend's `doctor` on the worker. The Codex check runs a real sandbox command. A policy denial needs administrator review.
- **Sync** fetches cli-remote updates over SSH from the selected center. It requires a bound worker. The launcher version can differ from the signed version selected for a session. Update the plugin separately with `paseo plugin update cli-remote` for Git installations or `paseo plugin reload cli-remote` for local edits.

Grok Build is a disabled placeholder. It does not register an agent.

## Development

Run `npm ci`, `npm run typecheck` and `npm test` in `paseo-plugin/` with Node.js 22.16 or newer. Tests use the real Paseo SDK and a fixture ACP process.

Adapted from [AkaraChen/cc-remote](https://github.com/AkaraChen/cc-remote/tree/95f5d792534bdbe20a57794645a95394b81adff2/paseo-plugin) under the [MIT license](LICENSE).
