import { existsSync, lstatSync, readdirSync, readlinkSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import pkg from "../package.json";
import { orphan } from "./codex/orphans";
import { ask } from "./daemon";
import { centerRoot, dataRoot, targets } from "./distribution/files";
import { releaseCaches } from "./distribution/release";
import { rotatedLog } from "./logs";
import { backends, type Backend } from "./backends";
import { current, previous, store, versionPattern } from "./managed/paths";
import { locked } from "./distribution/worker-download";
import { home } from "./platform";

const age = 7 * 86400_000;
const staging = /^\.(?:fetch|update|manifest|install|check)-[a-zA-Z0-9]{6}$/;
const semver = /^\d+\.\d+\.\d+$/;

function entries(dir: string) {
  return existsSync(dir) && lstatSync(dir).isDirectory() ? readdirSync(dir) : [];
}

function running() {
  const paths = new Set([process.execPath]);
  for (const pid of entries("/proc")) {
    if (!/^\d+$/.test(pid)) continue;
    try { paths.add(readlinkSync("/proc/" + pid + "/exe")); } catch { /* other UID or process exited */ }
  }
  return paths;
}

function bytes(path: string): number {
  const stat = lstatSync(path);
  if (stat.isSymbolicLink()) return 0;
  if (!stat.isDirectory()) return stat.size;
  return entries(path).reduce((total, name) => total + bytes(join(path, name)), 0);
}

// Installers call this only after committing a selection. Never sweep unrelated
// agents, staging files or logs during an automatic cleanup.
export async function cleanup(args: string[], automatic?: "release" | Backend) {
  if (args.some(a => a !== "--apply" && a !== "--json")) throw new Error("usage: cli-remote cleanup [--apply] [--json]");
  const apply = args.includes("--apply");
  const items: string[] = [];
  let reclaimableBytes = 0;
  const cutoff = Date.now() - age;
  const caches = automatic && automatic !== "release" ? [] : releaseCaches();
  const versions = new Set([pkg.dependencies["@openai/codex"], ...caches.flatMap(c => [...c.versions])]);
  const busy = existsSync(join(centerRoot, "daemon.sock")) &&
    await ask<{ instances: unknown[] }>({ status: true }).then(s => s.instances.length > 0, () => true);
  const live = running();

  function candidate(path: string, label: string, directory = false, immediate = false) {
    // Only descend through real directories inside cli-remote's own stores.
    for (let parent = dirname(path); parent !== home; parent = dirname(parent)) {
      if (!parent.startsWith(home + "/") || !lstatSync(parent).isDirectory()) return;
    }
    const st = lstatSync(path, { throwIfNoEntry: false });
    if (!st || (!immediate && st.mtimeMs > cutoff) || st.uid !== process.getuid?.() || !(directory ? st.isDirectory() : st.isFile())) return;
    if ([...live].some(exe => exe === path || exe.startsWith(path + "/"))) return;
    reclaimableBytes += bytes(path);
    if (apply) rmSync(path, { recursive: directory });
    items.push(label + " " + basename(path));
  }

  const packages = join(centerRoot, "packages");
  const runtimes = Object.keys(targets).map(platform => join(dataRoot, "runtimes/codex", platform));
  if (!busy && automatic !== "release") {
    for (const backend of backends) {
      if (automatic && backend !== automatic) continue;
      const dir = store(backend);
      if (!entries(dir).length) continue;
      const prune = async () => {
        const keep = new Set([current(backend), previous(backend)]);
        for (const name of entries(dir)) {
          if (!versionPattern.test(name) || keep.has(name)) continue;
          const path = join(dir, name);
          if (lstatSync(join(path, ".managed"), { throwIfNoEntry: false })?.isFile()) {
            candidate(path, backend + " managed", true, true);
          }
        }
      };
      // Automatic pruning runs inside the installer's selection lock.
      if (!apply || automatic) await prune();
      else await locked(join(dir, "selection"), prune);
    }
  }
  if (!busy && (!automatic || automatic === "release")) {
    for (const { dir, keep } of caches) {
      for (const name of entries(dir)) {
        if (/^[a-f0-9]{64}$/.test(name) && !keep.has(name)) candidate(join(dir, name), "release");
      }
    }
    if (caches.length && !versions.has("*")) {
      for (const file of entries(packages)) {
        const version = /^codex-(\d+\.\d+\.\d+)-linux-(?:arm64|x64)\.tgz$/.exec(file)?.[1];
        if (!version) continue;
        const path = join(packages, file);
        const prune = async () => {
          const pin = path + ".keep";
          if ((existsSync(pin) && versions.has(version)) || (lstatSync(path, { throwIfNoEntry: false })?.nlink ?? 0) > 1) return;
          candidate(path, "archive", false, !automatic);
          if (apply && !existsSync(path)) rmSync(pin, { force: true });
        };
        if (apply) await locked(path, prune);
        else await prune();
      }
      for (const dir of runtimes) for (const name of entries(dir)) {
        const path = join(dir, name);
        if (semver.test(name) && !versions.has(name) && existsSync(join(path, ".verified"))) candidate(path, "runtime", true);
      }
    }
  }
  if (automatic) return;
  for (const dir of [dataRoot, packages, ...runtimes, ...backends.map(b => store(b)), ...caches.map(c => c.dir)]) {
    for (const name of entries(dir)) {
      if (staging.test(name)) candidate(join(dir, name), "staging", true);
      if (/^(?:[a-f0-9]{64}|[a-f0-9]{128})\.part$/.test(name)) candidate(join(dir, name), "partial download");
    }
  }
  if (existsSync(rotatedLog)) candidate(rotatedLog, "rotated log");
  if (process.platform === "linux") for (const name of entries(tmpdir())) {
    if (!/^cli-remote-exec-[a-zA-Z0-9]{6}$/.test(name)) continue;
    const dir = join(tmpdir(), name);
    if (Date.now() - lstatSync(dir).mtimeMs < 60_000) continue;
    const label = orphan(dir, apply);
    if (label) items.push(label);
  }
  if (args.includes("--json")) console.log(JSON.stringify({ apply, busy, items, reclaimableBytes }));
  else {
    if (busy) console.log("Daemon busy or unavailable. Release and runtime caches retained.");
    for (const item of items) console.log(item);
    console.log(apply ? "Processed:" : "Preview:", items.length, "item(s),", (reclaimableBytes / 1048576).toFixed(1), "MiB" + (!apply && items.length ? ". Use --apply to clean up." : ""));
  }
}
