import { join } from "node:path";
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
