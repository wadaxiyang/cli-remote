// Adapted from AkaraChen/cc-remote@95f5d79, MIT (see LICENSE).
import { REMOTE_PATH } from "./wire";

/** Splits a shell-style command string into argv tokens, honoring quotes, escapes, and Windows paths. */
export function splitArgs(input: string): string[] {
  const args: string[] = [];
  for (let i = 0; i < input.length;) {
    while (i < input.length && /\s/.test(input[i]!)) i++;
    if (i >= input.length) break;
    let cur = "", q = "";
    for (; i < input.length; i++) {
      const ch = input[i]!;
      if (q ? ch === q : /\s/.test(ch)) {
        if (q) { q = ""; continue; }
        break;
      }
      if (!q && (ch === "'" || ch === '"')) q = ch;
      else cur += q !== "'" && ch === "\\" && (q === '"' ? /["\\]/ : /[\s'"\\]/).test(input[i + 1] ?? "") ? input[++i]! : ch;
    }
    args.push(cur);
  }
  return args;
}

const KEEPALIVE = ["-o", "ServerAliveInterval=15", "-o", "ServerAliveCountMax=3"];

// A private connection ties -R lifetime to this app-server, even with ControlPersist in ssh_config.
export function tunnel(host: string, localPort: number) {
  if (!host || /^-|[\s\x00-\x1f]/.test(host)) throw new Error("invalid SSH host");
  const command = splitArgs(process.env.CLI_REMOTE_SSH || "ssh");
  if (!command.length) throw new Error("empty CLI_REMOTE_SSH");
  return [
    ...command, "-T", "-S", "none", "-o", "ControlMaster=no", "-o", "BatchMode=yes",
    "-o", "ExitOnForwardFailure=yes", "-o", "LogLevel=INFO", ...KEEPALIVE,
    "-R", `127.0.0.1:0:127.0.0.1:${localPort}`, host,
    `${REMOTE_PATH}; export PATH; exec env CODEX_EXEC_SERVER_URL=none codex app-server --stdio`,
  ];
}
