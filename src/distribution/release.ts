import { locked, workerDownload } from "./worker-download";
import { createHash, verify } from "node:crypto";
import { chmodSync, copyFileSync, createReadStream, createWriteStream, existsSync, mkdtempSync, readFileSync, renameSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { pipeline } from "node:stream/promises";
import { createGunzip } from "node:zlib";
import { logEvent } from "../logs";
import { legacyDigest, legacyLauncher, originalLauncher, promoteLauncher } from "./legacy";
import { machine } from "../machine";
import { updateStages } from "./progress";
import pkg from "../../package.json";
import { atomicWrite, centerRoot, dataRoot, digest, download, fromCenter, mkdir, sendFile, target, type Target } from "./files";

declare const RELEASE_KEY: string;
declare const RELEASE_ID: string;
const key = typeof RELEASE_KEY === "string" ? RELEASE_KEY : "";
export const canUpdate = !!key;
export const releasePublicKey = key;
const build = typeof RELEASE_ID === "string" ? RELEASE_ID : "";
const root = join(centerRoot, "releases", createHash("sha256").update(key).digest("hex").slice(0, 16));
const state = join(root, "active.json");
const manifestLimit = 64 * 1024, binaryLimit = 256 * 1024 * 1024;
const defaultSource = "https://github.com/wadaxiyang/cli-remote/releases/latest/download";

export type Manifest = {
  version: string;
  codex?: string;
  id: string;
  files: Partial<Record<Target, string>>;
  gzip: Partial<Record<Target, string>>;
};
type History = { active: string | null; previous?: string | null; host?: string; source?: string; previousSource?: string };
const workerRoot = join(dataRoot, "releases");
const workerState = join(workerRoot, "active.json");
let pending: string | undefined;

function workerHistory(): History {
  return existsSync(workerState) ? JSON.parse(readFileSync(workerState, "utf8")) : { active: null };
}

// A selected process consumes this public signed manifest before starting
// any vendor process. A download alone must never switch local commands.
export function takeSelection() {
  pending = process.env.CLI_REMOTE_PENDING_RELEASE;
  delete process.env.CLI_REMOTE_PENDING_RELEASE;
  if (pending && pending !== "null") verifySelection(checkSignature(pending, key));
}

function verifySelection(manifest: Manifest) {
  if (manifest.id !== build || (manifest.codex && manifest.codex !== pkg.dependencies["@openai/codex"])) {
    throw new Error("worker build or Codex version does not match the center manifest");
  }
}

export async function commitWorker(host: string) {
  const m = machine();
  if (!key || m?.role !== "worker" || m.host !== host || process.env.CLI_REMOTE_PIN === "1") return;
  // Older launchers sent --selected without forwarding the signed manifest.
  const upgrade = process.execPath.startsWith(workerRoot + "/") && (pending === undefined || workerHistory().active !== pending);
  const legacy = upgrade ? await legacyLauncher(key) : undefined;
  if (legacy && pending === undefined) pending = await fetchManifest(host, false);
  if (pending === undefined) return;
  const active = pending === "null" ? null : pending;
  const signed = active && checkSignature(active, key);
  if (signed) verifySelection(signed);
  if (legacy && signed) await promoteLauncher(workerRoot, legacy, signed.files[target()]!);
  const changed = workerHistory().active !== active;
  rememberWorker(host, active);
  if (changed) await pruneReleases();
}

function rememberWorker(host: string, active: string | null) {
  const old = workerHistory();
  if (old.active === active && old.host === host) return;
  atomicWrite(workerState, JSON.stringify({ host, active, previous: old.active }));
  logEvent("sync", "ok");
}

export function releaseCaches() {
  if (!key) return [];
  const pairs: [string, History][] = [[root, history()], [workerRoot, workerHistory()]];
  return pairs.map(([dir, h]) => {
    const keep = new Set<string>(), versions = new Set<string>();
    for (const text of [h.active, h.previous]) {
      if (!text) continue;
      const m = checkSignature(text, key);
      for (const hash of Object.values(m.files)) keep.add(hash);
      // Pre-0.1.2 manifests did not declare the runtime. Preserve all such caches.
      versions.add(m.codex ?? "*");
    }
    return { dir, keep, versions };
  });
}

export function checkSignature(text: string, publicKey: string): Manifest {
  const { payload, signature } = JSON.parse(text);
  if (typeof payload !== "string" || typeof signature !== "string" ||
      !verify(null, Buffer.from(payload), publicKey, Buffer.from(signature, "base64"))) {
    throw new Error("invalid cli-remote release signature");
  }
  const m: Manifest = JSON.parse(payload);
  if (typeof m.id !== "string" || !/^[a-f0-9-]{36}$/.test(m.id) || typeof m.version !== "string" || !/^\d+\.\d+\.\d+([+-][\w.-]+)?$/.test(m.version) ||
      (m.codex !== undefined && (typeof m.codex !== "string" || !/^\d+\.\d+\.\d+$/.test(m.codex))) ||
      !m.files || !Object.keys(m.files).length || !m.gzip ||
      Object.keys(m.gzip).length !== Object.keys(m.files).length) throw new Error("invalid release manifest");
  for (const [name, hash] of Object.entries(m.files)) {
    for (const value of [hash, m.gzip[target(name)]]) {
      if (typeof value !== "string" || !/^[0-9a-f]{64}$/.test(value)) throw new Error("invalid release digest");
    }
  }
  return m;
}

function history(): History {
  return existsSync(state) ? JSON.parse(readFileSync(state, "utf8")) : { active: null };
}

async function install(dir: string, hash: string, fetchFile: (tmp: string) => Promise<void>) {
  const path = join(dir, hash);
  if (existsSync(path) && await digest(path) === hash) return path;
  mkdir(dir);
  const temp = mkdtempSync(join(dir, ".update-")), file = join(temp, "cli-remote");
  try {
    await fetchFile(file);
    if (await digest(file) !== hash) throw new Error("cli-remote release SHA-256 mismatch");
    chmodSync(file, 0o700);
    renameSync(file, path);
    return path;
  } finally { rmSync(temp, { recursive: true, force: true }); }
}

async function readAsset(source: string, name: string, path: string, limit: number) {
  if (source.startsWith("https://")) {
    if (limit === binaryLimit) console.error("cli-remote: downloading", name);
    return download(source.replace(/\/$/, "") + "/" + name, path, limit);
  }
  if (source.includes("://")) throw new Error("use HTTPS or a local release directory");
  const file = resolve(source, name);
  if (Bun.file(file).size > limit) throw new Error("release file too large");
  copyFileSync(file, path);
}

// Lazy fills must use the selected version, even after GitHub advances latest.
// Only the center records a private mirror or an absolute offline directory.
function taggedSource(m: Manifest) {
  return `https://github.com/wadaxiyang/cli-remote/releases/download/v${m.version}`;
}

function centerAsset(m: Manifest, platform: Target, source = taggedSource(m)) {
  const hash = m.files[platform];
  if (!hash) throw new Error("missing release for " + platform);
  return locked(join(root, hash), () => install(root, hash, async dest => {
    // A freshly installed signed launcher may itself be this exact asset.
    if (platform === target() && m.id === build && await digest(process.execPath) === hash) {
      copyFileSync(process.execPath, dest);
      return;
    }
    const archive = dest + ".gz";
    await readAsset(source, "cli-remote-" + platform + ".gz", archive, binaryLimit);
    if (process.stderr.isTTY && process.env.CLI_REMOTE_PROGRESS !== "0") console.error("cli-remote: verifying and unpacking", platform);
    if (await digest(archive) !== m.gzip[platform]) throw new Error("gzip SHA-256 mismatch");
    // Only inflate a signed asset. install() verifies the resulting executable too.
    await pipeline(createReadStream(archive), createGunzip(), createWriteStream(dest, { flags: "wx", mode: 0o600 }));
  }));
}

async function pruneReleases() {
  await import("../cleanup").then(m => m.cleanup(["--apply"], "release")).catch(() => logEvent("cleanup", "failed"));
}

export async function update(args: string[]) {
  if (!key) throw new Error("updates require a signed standalone build (bun run release)");
  const progress = updateStages();
  const old = history();
  let next: string | null, source: string | undefined;
  if (args.length === 1 && args[0] === "--rollback") {
    if (old.previous === undefined) throw new Error("no previous release");
    progress("release", "Checking the previous release");
    next = old.previous;
    source = old.previousSource;
  } else {
    if (args.length && (args.length !== 2 || args[0] !== "--from" || !args[1])) {
      throw new Error("usage: cli-remote update [--from <directory|https-url> | --rollback]");
    }
    const location = args[1] || process.env.CLI_REMOTE_RELEASE_SOURCE || defaultSource;
    progress("release", "Checking the signed release manifest");
    mkdir(root);
    const temp = mkdtempSync(join(root, ".manifest-")), file = join(temp, "release.json");
    try {
      await readAsset(location, "release.json", file, manifestLimit);
      next = readFileSync(file, "utf8");
    } finally { rmSync(temp, { recursive: true, force: true }); }
    const manifest = checkSignature(next, key);
    const current = old.active ? checkSignature(old.active, key).version : pkg.version;
    if (Bun.semver.order(manifest.version, current) < 0) throw new Error("refusing downgrade, use update --rollback");
    if (location !== defaultSource) {
      if (location.startsWith("https://")) {
        const url = new URL(location);
        if (url.username || url.password || url.search || url.hash) throw new Error("use a release directory URL without credentials, query or fragment");
        source = location;
      } else source = resolve(location);
    }
  }

  progress("verify", "Checking the center executable");
  if (next) {
    const m = checkSignature(next, key);
    const binary = await centerAsset(m, target(), source);
    const check = Bun.spawnSync([binary, "--build-id"], { timeout: 10000 });
    if (!check.success || check.stdout.toString().trim() !== m.id) throw new Error("new binary failed startup check");
  }
  const same = old.active === next;
  if (same && old.source === source) {
    progress("done", "No update needed");
    console.log("already up to date");
    return;
  }
  progress("activate", "Activating the center release");
  const latest = history();
  if (latest.active !== old.active || latest.source !== old.source) throw new Error("another update completed, retry");
  atomicWrite(state, JSON.stringify(same ? { ...old, source } :
    { active: next, source, previous: old.active, previousSource: old.source }));
  if (same) {
    progress("done", "Update complete");
    console.log("release source updated");
    return;
  }
  const required = next ? checkSignature(next, key).codex : pkg.dependencies["@openai/codex"];
  const prior = old.active ? checkSignature(old.active, key).codex : pkg.dependencies["@openai/codex"];
  if (required && prior !== required) {
    console.error("cli-remote: Codex needs " + required + " on the center. Run cli-remote cli check codex and cli-remote cli install codex separately");
  }
  await pruneReleases();
  progress("done", "Release activated");
  console.log("active release:", next ? checkSignature(next, key).version : "original binary");
  const { ask } = await import("../daemon");
  try {
    const reply = await ask<{ pending?: boolean; ok?: boolean }>({ reload: true });
    console.log(reply.pending ? "daemon will reload when idle" : reply.ok ? "daemon reload requested" : "restart the daemon when idle");
  } catch { console.log("daemon offline or busy, the next start will use this release"); }
}

// Invoked via SSH. No paths or URLs are supplied by the worker.
export async function serveRelease(args: string[]) {
  const { active, source } = history();
  if (args.length === 0) return console.log(key && active || "null");
  if (args.length !== 1 || !key || !active) throw new Error("unknown release asset");
  const m = checkSignature(active, key);
  const platform = Object.keys(m.files).find(name => m.files[target(name)] === args[0]);
  if (!platform) throw new Error("unknown release asset");
  const file = await centerAsset(m, target(platform), source);
  if (history().active !== active) throw new Error("center release changed, retry");
  await sendFile(file);
}

export async function prefetchRelease(args: string[]) {
  if (args.length !== 1) throw new Error("usage: cli-remote prefetch release <linux-x64|linux-arm64>");
  const { active, source } = history();
  if (!key || !active) throw new Error("run cli-remote update on the center to select a signed release first");
  const platform = target(args[0]);
  await centerAsset(checkSignature(active, key), platform, source);
  if (history().active !== active) throw new Error("center release changed, retry");
  console.log("verified cli-remote", platform);
}

function launch(path: string, manifest?: string) {
  // The selected executable and all of its subprocesses stay pinned for
  // this invocation. Future invocations start at the original launcher.
  process.execve!(path, [path, "--selected", ...process.argv.slice(2)], (manifest === undefined ? process.env :
    { ...process.env, CLI_REMOTE_PENDING_RELEASE: manifest }) as Record<string, string>);
}

export async function upgradeCenterLauncher() {
  if (!key || !process.execPath.startsWith(root + "/") || machine()?.role !== "center") return;
  const active = history().active;
  if (!active) return;
  const m = checkSignature(active, key);
  if (m.id !== build) return;
  const legacy = await legacyLauncher(key);
  if (legacy) await promoteLauncher(root, legacy, m.files[target()]!);
}

async function centerBinary() {
  if (!key) return;
  const active = history().active;
  if (!active) return originalLauncher(root);
  const m = checkSignature(active, key);
  if (m.id === build) return;
  const hash = m.files[target()]!, path = join(root, hash);
  if (await digest(path) !== hash) throw new Error("center release damaged, run update --rollback");
  return path;
}

// Route local commands before parsing flags, including commands introduced
// after this launcher was installed. Network sync and repair use the launcher.
export async function dispatchLocal(args: string[]) {
  if (!key || process.env.CLI_REMOTE_PIN === "1") return;
  const [cmd, sub] = args;
  const m = machine();
  if (cmd === "init" || cmd === "update" || cmd === "--codex-acp" ||
      (cmd === "daemon" && (sub === "install" || sub === "release")) ||
      (sub === "daemon" && args[2] === "install")) return;
  if (m?.role !== "worker") return selectCenter();
  if (["cc", "claude", "codex", "grok", "dsh"].includes(cmd) &&
      !["--help", "-h", "--version", "-v"].includes(sub)) return;
  return selectCachedWorker(m.host);
}

export async function selectCachedWorker(host: string) {
  if (!key || process.env.CLI_REMOTE_PIN === "1") return;
  const cached = workerHistory();
  if (cached.host !== host) return;
  if (!cached.active) {
    const base = await originalLauncher(workerRoot);
    if (base) launch(base);
    return;
  }
  const release = checkSignature(cached.active, key);
  if (release.id === build) return;
  const hash = release.files[target()];
  if (!hash) throw new Error("worker release missing platform");
  const file = join(workerRoot, hash);
  if (!existsSync(file) || await digest(file) !== hash) throw new Error("worker release damaged, run cli-remote update");
  launch(file);
}

export async function selectCenter() {
  const path = await centerBinary();
  if (path) launch(path);
}

async function fetchManifest(host: string, cc: boolean) {
  const dir = workerRoot;
  mkdir(dir);
  const tmp = mkdtempSync(join(dir, ".manifest-")), file = join(tmp, "release.json");
  let text: string;
  try {
    await fromCenter(host, ["release"], file, manifestLimit, cc);
    text = readFileSync(file, "utf8").trim();
  } finally { rmSync(tmp, { recursive: true, force: true }); }
  return text;
}

export async function fetchWorkerRelease(m: Manifest, platform: Target, dest: string, dir: string, ssh: () => Promise<void>) {
  const hash = m.gzip[platform]!;
  // The center picks the exact tag, including rollbacks. Never query latest.
  const url = `${taggedSource(m)}/cli-remote-${platform}.gz`;
  await workerDownload({ url, file: join(dir, hash + ".part"), hash, algorithm: "sha256", limit: binaryLimit },
    async archive => {
      try {
        await pipeline(createReadStream(archive), createGunzip(), createWriteStream(dest, { flags: "wx", mode: 0o600 }));
        if (await digest(dest) !== m.files[platform]) throw new Error("release SHA-256 mismatch");
      } catch (error) {
        rmSync(dest, { force: true });
        throw error;
      }
    }, ssh);
}

export async function selectWorker(host: string, cc: boolean) {
  if (!key) return;
  if (process.env.CLI_REMOTE_PIN === "1") {
    const center = await (await import("../workers")).checkCenter(host);
    if (center.version !== pkg.version) throw new Error("pinned worker version differs from center. Unset CLI_REMOTE_PIN and sync");
    return;
  }
  const dir = workerRoot;
  const text = await fetchManifest(host, cc);
  if (text === "null") {
    // A center rolled back to its original pre-manifest installation.
    const worker = machine();
    if (worker?.role === "worker" && worker.host === host) {
      const base = await originalLauncher(workerRoot);
      if (base) {
        const center = await (await import("../workers")).checkCenter(host);
        const original = Bun.spawnSync([base, "--selected", "--version"], { timeout: 10000 });
        if (!original.success || original.stdout.toString().trim() !== center.version) throw new Error("original worker version differs from center");
        rememberWorker(host, null);
        launch(base);
      }
    }
    // Without an active signed manifest, only bootstrap on the same
    // release. Never guess the center version from a public registry.
    const center = await (await import("../workers")).checkCenter(host);
    if (center.version !== pkg.version) throw new Error("center has no active release. Run cli-remote update on the center first.");
    pending = text;
    return;
  }
  const m = checkSignature(text, key);
  if (m.id === build) { verifySelection(m); pending = text; return; }
  const hash = m.files[target()];
  if (!hash) throw new Error("center has no signed release for " + target());
  const path = await locked(join(dir, hash), () => install(dir, hash, dest =>
    fetchWorkerRelease(m, target(), dest, dir, () => fromCenter(host, ["release", hash], dest, binaryLimit, cc))));
  const result = Bun.spawnSync([path, "--build-id"], { timeout: 10000 });
  if (!result.success || result.stdout.toString().trim() !== m.id) throw new Error("worker binary failed startup check");
  // Old signed builds cannot publish the selection after exec themselves.
  if (legacyDigest(hash)) {
    const worker = machine();
    if (worker?.role === "worker" && worker.host === host) rememberWorker(host, text);
    return launch(path);
  }
  launch(path, text);
}

export const buildId = build;
