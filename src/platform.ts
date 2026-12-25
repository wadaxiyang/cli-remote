import { homedir, hostname } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, linkSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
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

// A random per-installation identifier, independent of SSH aliases, hostnames
// and project paths. Simultaneous first connections must agree on one ID.
export function nodeId() {
  const file = join(home, ".config/cli-remote/node-id");
  if (!existsSync(file)) {
    const tmp = file + "." + randomUUID();
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    writeFileSync(tmp, randomUUID() + "\n", { flag: "wx", mode: 0o600 });
    try { linkSync(tmp, file); }
    catch (e) { if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e; }
    finally { rmSync(tmp, { force: true }); }
  }
  return z.uuidv4().parse(readFileSync(file, "utf8").trim());
}

export function workspaceId(host: string, machine: string, project: string, centerId = process.env.CLI_REMOTE_CENTER_ID) {
  return createHash("sha256").update(JSON.stringify(centerId ? ["center", z.uuidv4().parse(centerId), machine, project] : ["uuid", host, machine, project])).digest("hex");
}

export function workspaceState(backend: "codex" | "cc" | "grok" | "dsh", host: string, cwd: string, machine?: string,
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
  // Only the directory is needed to rediscover this scope. Never trust it
  // without checking the UUID, current SSH target and canonical path again.
  const marker = join(dir, ".project");
  try { writeFileSync(marker, project, { mode: 0o600, flag: "wx" }); }
  catch (e) { if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e; }
  return dir;
}
