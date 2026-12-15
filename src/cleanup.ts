import { existsSync, lstatSync, readdirSync, readlinkSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import pkg from "../package.json";
import { orphan } from "./codex/orphans";
import { ask } from "./daemon";
import { centerRoot, dataRoot, targets } from "./distribution/files";
import { releaseCaches } from "./distribution/release";
import { rotatedLog } from "./logs";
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

export async function cleanup(args: string[]) {
  if (args.some(a => a !== "--apply" && a !== "--json")) throw new Error("usage: cli-remote cleanup [--apply] [--json]");
  const apply = args.includes("--apply");
  const items: string[] = [];
  const cutoff = Date.now() - age;
  const caches = releaseCaches();
  const versions = new Set([pkg.dependencies["@openai/codex"], ...caches.flatMap(c => [...c.versions])]);
  const busy = existsSync(join(centerRoot, "daemon.sock")) &&
    await ask<{ instances: unknown[] }>({ status: true }).then(s => s.instances.length > 0, () => true);
  const live = running();

  function candidate(path: string, label: string, directory = false) {
    // Only descend through real directories inside cli-remote's own stores.
    for (let parent = dirname(path); parent !== home; parent = dirname(parent)) {
      if (!parent.startsWith(home + "/") || !lstatSync(parent).isDirectory()) return;
    }
    const st = lstatSync(path);
    if (st.mtimeMs > cutoff || st.uid !== process.getuid?.() || !(directory ? st.isDirectory() : st.isFile())) return;
    if ([...live].some(exe => exe === path || exe.startsWith(path + "/"))) return;
    if (apply) rmSync(path, { recursive: directory });
    items.push(label + " " + basename(path));
  }

  const packages = join(centerRoot, "packages");
  const runtimes = Object.keys(targets).map(platform => join(dataRoot, "runtimes/codex", platform));
  if (!busy) {
    for (const { dir, keep } of caches) {
      for (const name of entries(dir)) {
        if (/^[a-f0-9]{64}$/.test(name) && !keep.has(name)) candidate(join(dir, name), "release");
      }
    }
    if (caches.length && !versions.has("*")) {
      for (const file of entries(packages)) {
        const version = /^codex-(\d+\.\d+\.\d+)-linux-(?:arm64|x64)\.tgz$/.exec(file)?.[1];
        if (version && !versions.has(version)) candidate(join(packages, file), "archive");
      }
      for (const dir of runtimes) for (const name of entries(dir)) {
        const path = join(dir, name);
        if (semver.test(name) && !versions.has(name) && existsSync(join(path, ".verified"))) candidate(path, "runtime", true);
      }
    }
  }
  for (const dir of [dataRoot, packages, ...runtimes, ...caches.map(c => c.dir)]) {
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
  if (args.includes("--json")) console.log(JSON.stringify({ apply, busy, items }));
  else {
    if (busy) console.log("Daemon busy or unavailable. Release and runtime caches retained.");
    for (const item of items) console.log(item);
    console.log(apply ? "Processed:" : "Preview:", items.length, "item(s)" + (!apply && items.length ? ". Use --apply to clean up." : ""));
  }
}
