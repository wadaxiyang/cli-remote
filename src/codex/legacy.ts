import { randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, fsyncSync, linkSync, lstatSync, openSync, readFileSync,
  readSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { knownCenter } from "../machine";
import { nodeId, readMarker, workspaceId } from "../platform";
import type { Sessions } from "../sessions";

// v0.1.x recorded the SSH name and worker UUID, but no center UUID. Only
// consider the exact requested thread. A directory match alone proves nothing.
export function legacyThread(sessions: Sessions, id: string) {
  const center = process.env.CLI_REMOTE_CENTER_ID;
  if (!center || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(id)) return;
  const { host, dir, cwd } = sessions;
  const worker = nodeId();
  const old = join(dirname(dir), workspaceId(host, worker, cwd, ""));
  const name = id + ".jsonl", source = join(old, name), dest = join(dir, name);
  const local = () => {
    if (!sessions.present() || knownCenter(host) !== center || nodeId() !== worker || realpathSync(cwd) !== cwd ||
        basename(dir) !== workspaceId(host, worker, cwd, center) || realpathSync(dir) !== dir ||
        realpathSync(old) !== old || !lstatSync(source).isFile()) return false;
    for (const folder of [old, dir]) {
      const scope = join(folder, ".scope");
      if (lstatSync(scope, { throwIfNoEntry: false }) && readMarker(scope, 128) !== "codex/" + basename(folder)) return false;
      const marker = join(folder, ".project");
      const info = lstatSync(marker, { throwIfNoEntry: false });
      // Early UUID-based versions have the path only in the thread header.
      if (!info && folder === old) continue;
      if (!info?.isFile() || info.nlink !== 1 || info.size !== Buffer.byteLength(cwd) || readFileSync(marker, "utf8") !== cwd) return false;
    }
    return true;
  };
  if (!lstatSync(source, { throwIfNoEntry: false }) || !local()) return;
  const open = () => openSync(source, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  const fd = open();
  const original = fstatSync(fd);
  try {
    if (!original.isFile() || original.uid !== process.getuid!()) return;
    const prefix = Buffer.alloc(32768);
    const end = prefix.subarray(0, readSync(fd, prefix, 0, prefix.length, 0)).indexOf(10);
    if (end < 0) return;
    const header = JSON.parse(prefix.toString("utf8", 0, end));
    if (header?.type !== "thread" || header.id !== id || header.cwd !== cwd) return;
  } finally { closeSync(fd); }

  // Called only after a positive reply on the verified App Server connection.
  // Publish a separate, complete file without replacing a concurrent writer.
  return () => {
    if (!local()) return false;
    const input = open();
    const temp = join(dir, "." + randomUUID());
    try {
      const unchanged = () => {
        const stat = fstatSync(input);
        return stat.dev === original.dev && stat.ino === original.ino && stat.size === original.size &&
          stat.ctimeMs === original.ctimeMs;
      };
      if (!unchanged()) return false;
      const output = openSync(temp, "wx", 0o600);
      try {
        const buf = Buffer.alloc(64 * 1024);
        for (let left = original.size; left > 0;) {
          const n = readSync(input, buf, 0, Math.min(buf.length, left), null);
          if (!n) return false;
          writeFileSync(output, buf.subarray(0, n));
          left -= n;
        }
        fsyncSync(output);
      } finally { closeSync(output); }
      if (!unchanged()) return false;
      utimesSync(temp, original.atime, original.mtime);
      linkSync(temp, dest);
      return true;
    } finally {
      closeSync(input);
      rmSync(temp, { force: true });
    }
  };
}
