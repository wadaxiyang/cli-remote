import { homedir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { createHash } from "node:crypto";
import { mkdirSync, realpathSync, statSync } from "node:fs";
import { hostname } from "node:os";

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

export function workspaceState(backend: "codex" | "cc" | "grok", host: string, cwd: string, machine = hostname(),
  state = process.env.XDG_STATE_HOME || join(home, ".local/state")) {
  if (!isAbsolute(cwd) || !statSync(cwd).isDirectory()) throw new Error("invalid project directory");
  const scope = createHash("sha256").update(JSON.stringify([host, machine, realpathSync(cwd)])).digest("hex");
  const dir = join(state, "cli-remote", backend, scope);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}
