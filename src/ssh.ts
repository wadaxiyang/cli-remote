import { userInfo } from "node:os";
import { WINDOWS } from "./platform";
import { agentPath, centerGuard } from "./wire";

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

// On a silent link OpenSSH can take four intervals to exit. Leave time
// for a fresh handshake and replay within a 60 s MCP call. All users of a
// shared master need the same default. Explicit SSH options still come first.
const KEEPALIVE = ["-o", "ServerAliveInterval=10", "-o", "ServerAliveCountMax=3"];
const SSH_VALUE_OPTS = new Set("BbcDEeFIiJLlmOopQRSWw");
const muxFlags = () => ["-o", "ControlMaster=auto", "-o", `ControlPath=/tmp/cli-remote-${userInfo().uid}-%C`, "-o", "ControlPersist=10m"];

function hasMuxFlag(args: string[]): boolean {
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === "--") break;
    if (!a.startsWith("-") || a === "-") continue;
    for (let j = 1; j < a.length; j++) {
      const ch = a[j]!;
      if (ch === "M" || ch === "S") return true;
      if (ch === "o") {
        if (/^control(master|path)[\s=]/i.test((j + 1 < a.length ? a.slice(j + 1) : args[++i] ?? "").trim())) return true;
        break;
      }
      if (SSH_VALUE_OPTS.has(ch)) { if (j + 1 === a.length) i++; break; }
    }
  }
  return false;
}

/** The ssh command, like rsync's RSYNC_RSH, plus keepalives and connection multiplexing when appropriate. */
export const rsh = (cc = true) => {
  const command = Bun.env.CLI_REMOTE_SSH || (cc && Bun.env.CC_REMOTE_SSH);
  const custom = command ? splitArgs(command) : undefined;
  if (!custom?.length) return WINDOWS ? ["ssh", ...KEEPALIVE] : ["ssh", ...muxFlags(), ...KEEPALIVE];
  if (!/^ssh(\.exe)?$/i.test(custom[0]!.split(/[\\/]/).pop()!)) return custom;
  return [...custom, ...(!WINDOWS && !hasMuxFlag(custom.slice(1)) ? muxFlags() : []), ...KEEPALIVE];
};

// A private connection ties -R lifetime to this app-server, even with ControlPersist in ssh_config.
export function codexSsh(host: string, ports: number[] = []) {
  const command = splitArgs(process.env.CLI_REMOTE_SSH || "ssh");
  if (!command.length) throw new Error("empty CLI_REMOTE_SSH");
  return [
    ...command, "-T", "-S", "none", "-o", "ControlMaster=no", "-o", "BatchMode=yes",
    "-o", "ExitOnForwardFailure=yes", "-o", "LogLevel=INFO", ...KEEPALIVE,
    ...ports.flatMap(port => ["-R", `127.0.0.1:0:127.0.0.1:${port}`]), host,
    ...(ports.length ? [centerGuard() + `${agentPath("codex")}; exec env CODEX_EXEC_SERVER_URL=none RUST_LOG="\${RUST_LOG:-error},codex_core::responses_retry=warn" codex app-server --stdio`] : []),
  ];
}
