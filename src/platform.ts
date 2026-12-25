import { homedir, hostname } from "node:os";
import { basename, dirname, isAbsolute, join } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import {
  closeSync, constants, existsSync, fstatSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync,
  readFileSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync,
} from "node:fs";
import { anonymousWrite, linkAnonymous, requireNamed } from "./file-stage";
import { z } from "zod";

/** True on Windows, the one platform where the shell, the ssh transport and the shim differ. */
export const WINDOWS = process.platform === "win32";

/** The local shell tool: PowerShell on Windows, as Claude Code itself does there, else Bash. */
export const SHELL = WINDOWS ? "PowerShell" : "Bash";

export const home = homedir();

export const standalone = Bun.main.startsWith("/$bunfs/") || Bun.main.startsWith("B:/~BUN/");
export const selfCmd = () => standalone ? [process.execPath] : [process.execPath, "--no-env-file", Bun.main];

/** Returns ancestor directories from filesystem root down to `cwd`. */
export function ancestors(cwd: string): string[] {
  const dirs: string[] = [];
  for (let d = cwd; ; d = dirname(d)) {
    dirs.unshift(d);
    if (d === dirname(d)) break;
  }
  return dirs;
}

// Publish only complete, private files. A concurrent initializer must use
// the winner's value, and an interrupted write must not reserve the name.
export function publishOnce(path: string, value: string) {
  if (lstatSync(path, { throwIfNoEntry: false })) return false;
  let fd: number | undefined, tmp: string | undefined;
  if (process.platform === "linux") {
    try { fd = openSync(dirname(path), anonymousWrite, 0o600); }
    catch (e) { requireNamed(e); }
  }
  if (fd === undefined) {
    tmp = path + "." + randomUUID();
    fd = openSync(tmp, "wx", 0o600);
  }
  try {
    writeFileSync(fd, value);
    if (fstatSync(fd).size !== Buffer.byteLength(value)) throw new Error("incomplete state file");
    fsyncSync(fd);
    try { if (tmp) linkSync(tmp, path); else linkAnonymous(fd, path); }
    catch (e) {
      if ((e as NodeJS.ErrnoException).code === "EEXIST") return false;
      throw e;
    }
    return true;
  } finally {
    try { if (tmp) unlinkSync(tmp); }
    finally { closeSync(fd); }
  }
}

// Small immutable markers only. Never follow a redirect or block on a FIFO.
export function readMarker(path: string, limit: number, privateFile = false) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || !info.size || info.size > limit ||
        (privateFile && ((info.mode & 0o077) || info.uid !== process.getuid?.())))
      throw new Error("invalid workspace marker");
    const text = readFileSync(fd, "utf8");
    // Filesystems without O_TMPFILE briefly expose both names during
    // publication. Recheck only the open inode, never the user operation.
    if (info.nlink === 2 && fstatSync(fd).nlink === 2) Bun.sleepSync(1);
    if (Buffer.byteLength(text) !== info.size || fstatSync(fd).nlink !== 1)
      throw new Error("invalid workspace marker");
    return text;
  } finally { closeSync(fd); }
}

// A random per-installation identifier, independent of SSH aliases, hostnames
// and project paths. Simultaneous first connections must agree on one ID.
export function nodeId() {
  const file = join(home, ".config/cli-remote/node-id");
  if (!existsSync(file)) {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    publishOnce(file, randomUUID() + "\n");
  }
  return z.uuidv4().parse(readMarker(file, 64).trim());
}

export function workspaceId(host: string, machine: string, project: string, centerId = process.env.CLI_REMOTE_CENTER_ID) {
  return createHash("sha256").update(JSON.stringify(centerId ? ["center", z.uuidv4().parse(centerId), machine, project] : ["uuid", host, machine, project])).digest("hex");
}

type Backend = "codex" | "cc" | "grok" | "dsh";

// The directory name already binds the center, worker and canonical project.
// Keep a copy inside it to catch intact directories restored under a different
// hash or backend. Legacy directories only had a path, or no marker at all.
export function workspaceProject(backend: Backend, dir: string, bound = false) {
  try {
    if (!lstatSync(dir).isDirectory()) throw new Error();
    const scope = join(dir, ".scope");
    if ((bound || lstatSync(scope, { throwIfNoEntry: false })) &&
        readMarker(scope, 128) !== backend + "/" + basename(dir)) throw new Error();
    return readMarker(join(dir, ".project"), 4096);
  } catch { throw new Error("invalid workspace state markers"); }
}

export function workspaceGuard(backend: Backend, dir: string, cwd: string) {
  const initial = lstatSync(dir, { bigint: true }), project = realpathSync(cwd);
  const work = statSync(project, { bigint: true });
  return () => {
    try {
      const now = lstatSync(dir, { bigint: true });
      const current = statSync(cwd, { bigint: true });
      return now.dev === initial.dev && now.ino === initial.ino && current.dev === work.dev && current.ino === work.ino &&
        realpathSync(cwd) === project && workspaceProject(backend, dir, true) === project;
    } catch { return false; }
  };
}

export function workspaceState(backend: Backend, host: string, cwd: string, machine?: string,
  state = process.env.XDG_STATE_HOME || join(home, ".local/state")) {
  if (!isAbsolute(cwd) || !statSync(cwd).isDirectory()) throw new Error("invalid project directory");
  const project = realpathSync(cwd);
  const path = (parts: string[]) => join(state, "cli-remote", backend,
    createHash("sha256").update(JSON.stringify(parts)).digest("hex"));
  const dir = join(state, "cli-remote", backend, workspaceId(host, machine ?? nodeId(), project));
  // Adopt only the exact local pre-UUID workspace, never a directory on the
  // center, another project, or a symlink. Never merge two existing histories.
  if (!machine && !process.env.CLI_REMOTE_CENTER_ID && !existsSync(dir)) {
    const old = path([host, hostname(), project]);
    try {
      if (lstatSync(old).isDirectory()) renameSync(old, dir);
    } catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e; }
  }
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (!lstatSync(dir).isDirectory()) throw new Error("invalid workspace state directory");
  const scope = join(dir, ".scope"), binding = backend + "/" + basename(dir);
  const marker = join(dir, ".project");
  if (lstatSync(scope, { throwIfNoEntry: false })) {
    if (readMarker(scope, 128) !== binding) throw new Error("workspace scope mismatch");
  } else {
    if (lstatSync(marker, { throwIfNoEntry: false }) && readMarker(marker, 4096) !== project)
      throw new Error("workspace project mismatch");
    publishOnce(scope, binding);
  }
  publishOnce(marker, project);
  if (workspaceProject(backend, dir, true) !== project) throw new Error("workspace scope mismatch");
  return dir;
}
