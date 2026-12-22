import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { home } from "../platform";
import { centerRoot, dataRoot, mkdir } from "./files";

export const webAsset = "cli-remote-history-web.json";
const limit = 2 * 1024 * 1024;
const unit = "cli-remote-history-web.service";
const live = join(dataRoot, "history-web");
const store = join(dataRoot, "history-web-releases");
const original = join(store, "original");
const stat = (file: string) => lstatSync(file, { throwIfNoEntry: false });
const sha = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const allowed = /^(?:[a-zA-Z0-9_-]+\.mjs|package\.json|LICENSE|README\.md|worker\.sh|public\/[a-zA-Z0-9_-]+\.(?:js|css|html))$/;

// A deterministic text-only bundle. No archive links, install scripts or npm on the center.
export function packWeb(dir: string) {
  if (!stat(dir)?.isDirectory() || !stat(join(dir, "public"))?.isDirectory()) throw Error("invalid History Web directory");
  const paths = [...readdirSync(dir).filter(name => allowed.test(name)),
    ...readdirSync(join(dir, "public")).map(name => "public/" + name)].sort();
  const files: Record<string, string> = {};
  for (const name of paths) {
    const file = join(dir, name);
    if (!allowed.test(name) || !stat(file)?.isFile()) throw Error("invalid History Web file");
    files[name] = readFileSync(file, "utf8");
  }
  const bytes = Buffer.from(JSON.stringify(files));
  if (bytes.length > limit || JSON.parse(files["package.json"]).name !== "cli-remote-history-web" ||
      !files["main.mjs"] || !files["public/index.html"]) throw Error("invalid History Web bundle");
  return bytes;
}

type FetchWeb = (name: string, path: string, limit: number) => Promise<void>;

async function prepare(hash: string, fetchFile: FetchWeb) {
  const dest = join(store, hash);
  if (stat(dest)) {
    if (sha(packWeb(dest)) !== hash) throw Error("History Web cache SHA-256 mismatch");
    return dest;
  }
  const tmp = mkdtempSync(join(store, ".stage-"));
  try {
    const file = join(tmp, webAsset), dir = join(tmp, "app");
    await fetchFile(webAsset, file, limit);
    const bytes = readFileSync(file);
    if (bytes.length > limit || sha(bytes) !== hash) throw Error("History Web SHA-256 mismatch");
    mkdir(join(dir, "public"));
    for (const [name, data] of Object.entries(JSON.parse(bytes.toString()))) {
      if (!allowed.test(name) || typeof data !== "string") throw Error("invalid History Web file");
      writeFileSync(join(dir, name), data, { mode: 0o600, flag: "wx" });
    }
    if (sha(packWeb(dir)) !== hash) throw Error("invalid History Web bundle");
    renameSync(dir, dest);
    return dest;
  } finally { rmSync(tmp, { recursive: true, force: true }); }
}

function ctl(...args: string[]) {
  const result = Bun.spawnSync(["systemctl", "--user", ...args, unit], { timeout: 15000 });
  if (!result.success) throw Error("History Web systemctl " + args[0] + " failed");
  return result.stdout.toString().trim();
}

async function restart() {
  ctl("restart");
  const pid = Number(ctl("show", "--value", "-p", "MainPID"));
  for (let i = 0; pid > 0 && i < 50; i++) {
    try {
      const listener = JSON.parse(readFileSync(join(centerRoot, "history-web/listener.json"), "utf8"));
      if (listener.pid === pid && Number.isInteger(listener.port) && listener.port >= 1024 && listener.port <= 65535) {
        const res = await fetch("http://127.0.0.1:" + listener.port + "/", { redirect: "error", signal: AbortSignal.timeout(500) });
        await res.body?.cancel();
        if (res.ok) return;
      }
    } catch { /* Node may still be starting. Never log listener credentials. */ }
    await Bun.sleep(100);
  }
  throw Error("History Web failed its loopback startup check");
}

function pointTo(dir: string) {
  const tmp = mkdtempSync(join(store, ".switch-"));
  try {
    symlinkSync(dir, join(tmp, "next"));
    renameSync(join(tmp, "next"), live);
  } finally { rmSync(tmp, { recursive: true, force: true }); }
}

const unchanged = async (commit: () => void) => commit();

// Only adopt the standard user service. The private SQLite index and access
// configuration are under centerRoot, never inside the application directory.
export async function prepareWeb(hash: string | undefined, fetchFile: FetchWeb) {
  if (!existsSync(join(home, ".config/systemd/user", unit))) return unchanged;
  const current = stat(live);
  if (!current && !stat(original)) return unchanged;
  if (!hash && !stat(original)) return unchanged;
  mkdir(store);
  const before = current?.isSymbolicLink() ? readlinkSync(live) : original;
  if (current?.isSymbolicLink()) {
    if (before !== original && !(before.startsWith(store + "/") && /^[a-f0-9]{64}$/.test(before.slice(store.length + 1)))) {
      throw Error("custom History Web symlink, refusing to replace it");
    }
  } else if (current) {
    if (!current.isDirectory() || stat(original) || JSON.parse(readFileSync(join(live, "package.json"), "utf8")).name !== "cli-remote-history-web") {
      throw Error("unexpected History Web installation");
    }
  } else pointTo(original); // Interrupted first migration.
  const next = hash ? await prepare(hash, fetchFile) : original;
  if (before === next) return unchanged;
  return async (commit: () => void) => {
    const state = ctl("show", "--value", "-p", "ActiveState");
    if (!["active", "inactive", "failed"].includes(state)) throw Error("History Web is changing state, retry");
    const running = state === "active";
    if (current?.isDirectory()) renameSync(live, original);
    try {
      pointTo(next);
      if (running) await restart();
      commit();
    } catch (error) {
      pointTo(before);
      if (running) {
        try { await restart(); }
        catch { throw Error("History Web reverted but failed to restart, check " + unit); }
      }
      throw error;
    }
    console.log("History Web updated" + (running ? " and restarted" : " (stopped)"));
  };
}
