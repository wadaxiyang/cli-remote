import { isAbsolute, join } from "node:path";
import { dlopen } from "bun:ffi";
import { quote } from "../wire";

// SDK probes may read the current conversation without persisting a turn.
// A fork writes its new ID, not the source passed to --resume.
export function sessionArgs(args: string[]) {
  const value = (names: string[]) => {
    let found: string | undefined;
    for (const [i, arg] of args.entries()) {
      const name = names.find(n => arg === n || arg.startsWith(n + "="));
      if (!name) continue;
      const v = arg === name ? args[i + 1] : arg.slice(name.length + 1);
      if (found || !v || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(v)) {
        throw new Error("Claude requires one explicit session UUID");
      }
      found = v.toLowerCase();
    }
    return found;
  };
  const resume = value(["--resume", "-r"]), create = value(["--session-id"]);
  const ephemeral = args.includes("--no-session-persistence");
  if (args.includes("--continue") || args.includes("-c")) throw new Error("Claude requires an explicit session ID to resume");
  if (create && resume && !args.includes("--fork-session")) throw new Error("conflicting Claude session IDs");
  return { resume, create, ephemeral, writer: ephemeral ? undefined : create ?? resume };
}

// Linux flock locks the open file description. Keep fd 9 through exec so the
// lock survives a detached channel, and goes away only when the writer exits.
// Never unlink lock files: a second inode would allow two simultaneous writers.
export function lockScript(root: string, id: string) {
  return `mkdir -p ${root} && exec 9>>${root}/${quote(id)} && { /usr/bin/flock -w 1 9 || { echo 'cli-remote: Claude session busy or lock unavailable' >&2; exit 75; }; }`;
}

export function lockedLaunch(home: string, id: string, command: string, args: string[]) {
  const lock = lockScript(quote(join(home, ".cli-remote/cc-locks")), id);
  return { command: "/bin/sh", args: ["-c", lock + ' && exec "$@"', "cc-lock", command, ...args] };
}

// Linux only. Claude can interpret an unexpected stdin EOF as a failed tool
// and continue making model requests. Arm the child before the writer lock
// and exec in place so the daemon remains the CLI's direct parent.
export function execDaemonChild([parent, home, command, ...args]: string[]): never {
  if (process.platform !== "linux" || !(Number(parent) > 0) || !home || !isAbsolute(home) || !command ||
      (command !== "claude" && !(isAbsolute(command) && process.env.CLI_REMOTE_CC_PROGRAM && process.env.CLI_REMOTE_CC_ID)))
    process.exit(125);
  const { symbols } = dlopen("libc.so.6", {
    prctl: { args: ["i32", "i32", "i32", "i32", "i32"], returns: "i32" },
    getppid: { args: [], returns: "i32" },
  });
  // PR_SET_PDEATHSIG, SIGKILL. Check again after arming in case the daemon
  // already exited between spawn and prctl. Never run the command on error.
  if (symbols.prctl(1, 9, 0, 0, 0) || String(symbols.getppid()) !== parent) process.exit(125);
  const { writer } = sessionArgs(args);
  const launch = writer ? lockedLaunch(home, writer, command, args) : { command, args };
  const path = Bun.which(launch.command);
  if (!path) process.exit(127);
  try { process.execve!(path, [launch.command, ...launch.args], process.env as Record<string, string>); }
  catch { /* Do not log vendor arguments or environment. */ }
  process.exit(126);
}
