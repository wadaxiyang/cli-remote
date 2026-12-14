import { createHash, verify } from "node:crypto";
import { chmodSync, copyFileSync, createReadStream, createWriteStream, existsSync, mkdtempSync, readFileSync, renameSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { pipeline } from "node:stream/promises";
import { createGunzip } from "node:zlib";
import { machine } from "../machine";
import pkg from "../../package.json";
import { atomicWrite, centerRoot, dataRoot, digest, download, fromCenter, mkdir, sendFile, target, type Target } from "./files";

declare const RELEASE_KEY: string;
declare const RELEASE_ID: string;
const key = typeof RELEASE_KEY === "string" ? RELEASE_KEY : "";
export const canUpdate = !!key;
const build = typeof RELEASE_ID === "string" ? RELEASE_ID : "";
const root = join(centerRoot, "releases", createHash("sha256").update(key).digest("hex").slice(0, 16));
const state = join(root, "active.json");
const manifestLimit = 64 * 1024, binaryLimit = 256 * 1024 * 1024;
const defaultSource = "https://github.com/wadaxiyang/cli-remote/releases/latest/download";

export type Manifest = {
  version: string;
  id: string;
  files: Partial<Record<Target, string>>;
  gzip: Partial<Record<Target, string>>;
};
type History = { active: string | null; previous?: string | null };

export function checkSignature(text: string, publicKey: string): Manifest {
  const { payload, signature } = JSON.parse(text);
  if (typeof payload !== "string" || typeof signature !== "string" ||
      !verify(null, Buffer.from(payload), publicKey, Buffer.from(signature, "base64"))) {
    throw new Error("invalid cli-remote release signature");
  }
  const m: Manifest = JSON.parse(payload);
  if (typeof m.id !== "string" || !/^[a-f0-9-]{36}$/.test(m.id) || typeof m.version !== "string" || !/^\d+\.\d+\.\d+([+-][\w.-]+)?$/.test(m.version) ||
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
  if (source.startsWith("https://")) return download(source.replace(/\/$/, "") + "/" + name, path, limit);
  if (source.includes("://")) throw new Error("use HTTPS or a local release directory");
  const file = resolve(source, name);
  if (Bun.file(file).size > limit) throw new Error("release file too large");
  copyFileSync(file, path);
}

export async function update(args: string[]) {
  if (!key) throw new Error("updates require a signed standalone build (bun run release)");
  const old = history();
  let next: string | null;
  if (args.length === 1 && args[0] === "--rollback") {
    if (old.previous === undefined) throw new Error("no previous release");
    next = old.previous;
  } else {
    if (args.length && (args.length !== 2 || args[0] !== "--from" || !args[1])) {
      throw new Error("usage: cli-remote update [--from <directory|https-url> | --rollback]");
    }
    const source = args[1] || process.env.CLI_REMOTE_RELEASE_SOURCE || defaultSource;
    mkdir(root);
    const temp = mkdtempSync(join(root, ".manifest-")), file = join(temp, "release.json");
    try {
      await readAsset(source, "release.json", file, manifestLimit);
      next = readFileSync(file, "utf8");
    } finally { rmSync(temp, { recursive: true, force: true }); }
    const manifest = checkSignature(next, key);
    const current = old.active ? checkSignature(old.active, key).version : pkg.version;
    if (Bun.semver.order(manifest.version, current) < 0) throw new Error("refusing downgrade, use update --rollback");
    // Even a matching build can be the first signed manifest served to workers.
    if (!manifest.files[target()]) throw new Error("missing center platform in release");
    // Publish only after every advertised architecture has been verified.
    for (const [platform, hash] of Object.entries(manifest.files)) {
      await install(root, hash, async dest => {
        const archive = dest + ".gz";
        await readAsset(source, "cli-remote-" + platform + ".gz", archive, binaryLimit);
        if (await digest(archive) !== manifest.gzip[target(platform)]) throw new Error("gzip SHA-256 mismatch");
        // Only inflate a signed asset. install() verifies the resulting executable too.
        await pipeline(createReadStream(archive), createGunzip(), createWriteStream(dest, { flags: "wx", mode: 0o600 }));
      });
    }
  }
  if (old.active === next) { console.log("already up to date"); return; }
  if (next) {
    const m = checkSignature(next, key);
    for (const hash of Object.values(m.files)) {
      if (await digest(join(root, hash)) !== hash) throw new Error("release cache damaged");
    }
    const check = Bun.spawnSync([join(root, m.files[target()]!), "--build-id"], { timeout: 10000 });
    if (!check.success || check.stdout.toString().trim() !== m.id) throw new Error("new binary failed startup check");
    if (machine()?.role === "center") {
      await preparePackages(join(root, m.files[target()]!));
    }
  }
  if (history().active !== old.active) throw new Error("another update completed, retry");
  atomicWrite(state, JSON.stringify({ active: next, previous: old.active }));
  console.log("active release:", next ? checkSignature(next, key).version : "original binary");
  const { ask } = await import("../daemon");
  try {
    const reply = await ask<{ pending?: boolean; ok?: boolean }>({ reload: true });
    console.log(reply.pending ? "daemon will reload when idle" : reply.ok ? "daemon reload requested" : "restart the daemon when idle");
  } catch { console.log("daemon offline or busy, the next start will use this release"); }
}

// Invoked via SSH. No paths or URLs are supplied by the worker.
export async function serveRelease(args: string[]) {
  const active = key && history().active;
  if (args.length === 0) return console.log(active || "null");
  if (args.length !== 1 || !active || !Object.values(checkSignature(active, key).files).includes(args[0])) {
    throw new Error("unknown release asset");
  }
  await sendFile(join(root, args[0]));
}

function launch(path: string) {
  // The selected executable and all of its subprocesses stay pinned for
  // this invocation. Future invocations start at the original launcher.
  process.execve!(path, [path, "--selected", ...process.argv.slice(2)], process.env as Record<string, string>);
}

async function centerBinary() {
  if (!key) return;
  const active = history().active;
  if (!active) return;
  const m = checkSignature(active, key);
  if (m.id === build) return;
  const hash = m.files[target()]!, path = join(root, hash);
  if (await digest(path) !== hash) throw new Error("center release damaged, run update --rollback");
  return path;
}

export async function selectCenter() {
  const path = await centerBinary();
  if (path) launch(path);
}

// Keep the daemon launcher bound to the original executable, even after
// upgrades. Only the package checks use the selected build's lockfile.
export async function preparePackages(path?: string) {
  path ??= await centerBinary();
  if (!path) return (await import("./runtime")).prepareCenter();
  const prepare = Bun.spawn([path, "--selected", "prepare-center"], {
    stdin: "ignore", stdout: "inherit", stderr: "inherit",
  });
  if (await prepare.exited !== 0) throw new Error("failed to prepare center packages, keeping current release");
}

export async function selectWorker(host: string, cc: boolean) {
  if (!key || process.env.CLI_REMOTE_PIN === "1") return;
  const dir = join(dataRoot, "releases");
  mkdir(dir);
  const tmp = mkdtempSync(join(dir, ".manifest-")), file = join(tmp, "release.json");
  let text: string;
  try {
    await fromCenter(host, ["release"], file, manifestLimit, cc);
    text = readFileSync(file, "utf8").trim();
  } finally { rmSync(tmp, { recursive: true, force: true }); }
  if (text === "null") return;
  const m = checkSignature(text, key);
  if (m.id === build) return;
  const hash = m.files[target()];
  if (!hash) throw new Error("center has no signed release for " + target());
  const path = await install(dir, hash, dest => fromCenter(host, ["release", hash], dest, binaryLimit, cc));
  const result = Bun.spawnSync([path, "--build-id"], { timeout: 10000 });
  if (!result.success || result.stdout.toString().trim() !== m.id) throw new Error("worker binary failed startup check");
  launch(path);
}

export const buildId = build;
