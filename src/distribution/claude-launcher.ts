import { lstatSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import { checkedLauncher, installUserLauncher, replaceSystemLauncher, userLauncher, type Launcher } from "../claude/launcher";
import { configPath, defaultLauncher, linuxConfig, resolveConfig, verifyNamespace, type LinuxConfig } from "../claude/runtime";
import { home } from "../platform";
import { atomicWrite, centerRoot, digest } from "./files";
import { locked } from "./worker-download";

const stat = (path: string) => lstatSync(path, { throwIfNoEntry: false });
const sha = /^[a-f0-9]{64}$/;

// Use the selected, verified Lite, never the old updater's embedded copy.
// The offline extraction command is also supported by v0.2.3–v0.2.10.
export function extractLauncher(binary: string, expected?: string): Launcher {
  const tmp = mkdtempSync(join(centerRoot, ".launcher-"));
  try {
    atomicWrite(join(tmp, ".config/cli-remote/machine.json"), '{"role":"center"}');
    const result = Bun.spawnSync([binary, "runtime", "install", "cc"], {
      env: { HOME: tmp, PATH: "/usr/bin:/bin", CLI_REMOTE_PIN: "1" }, cwd: tmp, stdin: "ignore", timeout: 15000,
    });
    if (!result.success) throw Error("Selected Lite cannot provide a Claude Linux launcher. Check the target release before switching");
    const root = join(tmp, ".cli-remote");
    const hashes = readdirSync(join(root, "launchers"));
    if (hashes.length !== 1 || !sha.test(hashes[0]) || expected && hashes[0] !== expected)
      throw Error("Claude launcher does not match the signed release");
    return checkedLauncher(readFileSync(userLauncher(root, hashes[0])), hashes[0]);
  } finally { rmSync(tmp, { recursive: true, force: true }); }
}

function kind(path: string, dir: string) {
  if (path === defaultLauncher) return "system";
  const hash = path.split("/").at(-2);
  if (hash && sha.test(hash) && path === userLauncher(join(dir, ".cli-remote"), hash)) return "user";
  return "custom";
}

export async function launcherStatus(cfg: LinuxConfig, expected: string | undefined, dir = home) {
  const path = cfg.launcher, type = kind(path, dir);
  if (type === "custom" || !expected) return type === "custom" ? type : "unchecked";
  const st = stat(path);
  if (!st) return "missing";
  const system = type === "system";
  if (!st.isFile() || realpathSync(path) !== path || st.size > 8 * 1024 * 1024 ||
      st.uid !== (system ? 0 : process.getuid!()) || (st.mode & 0o7777) !== (system ? 0o750 : 0o700) ||
      system && st.gid !== process.getgid!()) return "unsafe";
  if (!system && path !== userLauncher(join(dir, ".cli-remote"), expected)) return "outdated";
  return await digest(path) === expected ? "current" : "outdated";
}

type Selection = {
  expected?: string;
  load: () => Promise<Launcher>;
  startup?: boolean;
};

// Hold the same lock as runtime init/install/disable through the release commit.
// Stage downloads first. A failed Web restart or Lite commit restores the launcher.
export async function activateClaudeLauncher(selection: Selection, commit: () => Promise<void>) {
  return locked<"unchanged" | "updated" | "reloading">(join(centerRoot, "runtime-cc"), async () => {
    const cfg = linuxConfig();
    if (!cfg || kind(cfg.launcher, home) === "custom") {
      if (cfg && !selection.startup) console.error("Claude Linux launcher: custom path, managed separately");
      await commit();
      return "unchanged";
    }
    let candidate: Launcher | undefined;
    const expected = selection.expected ?? (candidate = await selection.load()).sha256;
    const status = await launcherStatus(cfg, expected);
    if (status === "unsafe") throw Error("Unsafe Claude Linux launcher. Check ownership, permissions and symlinks");
    if (status === "current") {
      if (!selection.startup) console.log("Claude Linux launcher: verified");
      await commit();
      return "unchanged";
    }
    const image = candidate ?? await selection.load();
    if (image.sha256 !== expected) throw Error("Claude launcher digest mismatch");
    if (!selection.startup) console.error("Updating Claude Linux launcher (" + kind(cfg.launcher, home) + ")");
    const { reserveLauncherChange, ask } = await import("../daemon");
    const guard = selection.startup ? undefined : await reserveLauncherChange();
    let reloading = false;
    try {
      await switchLauncher(home, cfg, image, commit, !selection.startup && !!process.stderr.isTTY);
    } finally {
      // Queue the reload before releasing the reservation. Even a rollback
      // may have replaced the inode that the running daemon pinned.
      if (guard) {
        reloading = await ask<{ ok: boolean }>({ reload: true }).then(reply => reply.ok, () => false);
        guard.destroy();
      }
    }
    if (!selection.startup) console.log("Claude Linux launcher updated and verified");
    return reloading ? "reloading" : "updated";
  });
}

export async function switchLauncher(dir: string, cfg: LinuxConfig, image: Launcher, commit: () => Promise<void>,
    interactive: boolean, probe = verifyNamespace) {
  const file = configPath(dir), system = cfg.launcher === defaultLauncher;
  const original = readFileSync(file);
  const root = join(dir, ".cli-remote");
  const path = system ? defaultLauncher : userLauncher(root, image.sha256);
  const before = path === cfg.launcher && stat(path) ? readFileSync(path) : undefined;
  const next = { ...cfg, launcher: path };
  let switched = false, saved = false;
  try {
    if (system) await replaceSystemLauncher(image.bytes, interactive);
    else await installUserLauncher(root, image);
    switched = true;
    if (await launcherStatus(next, image.sha256, dir) !== "current") throw Error("Claude launcher verification failed");
    await probe(resolveConfig(dir, next));
    if (!readFileSync(file).equals(original)) throw Error("Claude configuration changed during update");
    if (path !== cfg.launcher) {
      const json = JSON.stringify(next) + "\n";
      if (Buffer.byteLength(json) > 4096) throw Error("Runtime configuration too large");
      atomicWrite(file, json);
      saved = true;
    }
    await commit();
  } catch (error) {
    try {
      if (saved) atomicWrite(file, original);
      if (switched && system) await replaceSystemLauncher(before, interactive);
      if (switched && !system && path === cfg.launcher) {
        if (before) atomicWrite(path, before, 0o700);
        else rmSync(path, { force: true });
      }
    } catch {
      throw Error("Claude launcher rollback failed. Check sudo permissions and run cli-remote update again");
    }
    throw error;
  }
}
