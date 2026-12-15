import { locked, workerDownload } from "./worker-download";
import { chmodSync, existsSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import lock from "../../bun.lock" with { type: "text" };
import pkg from "../../package.json";
import { standalone } from "../platform";
import { centerRoot, dataRoot, digest, download, fromCenter, mkdir, sendFile, target, targets, type Target } from "./files";

const version = pkg.dependencies["@openai/codex"];
const limit = 512 * 1024 * 1024;

// The center and the worker independently pin the npm archive. No registry
// metadata, download URL, or checksum supplied by a peer is trusted.
export function codexPackage(platform: Target) {
  const name = `codex-${version}-${platform}.tgz`;
  const [spec,,, integrity] = (Bun.JSONC.parse(lock) as { packages: Record<string, [string, string, unknown, string]> }).packages["@openai/codex-" + platform];
  if (spec !== `@openai/codex@${version}-${platform}` || !integrity.startsWith("sha512-")) {
    throw new Error("update the Codex platform packages in bun.lock");
  }
  return {
    name, url: "https://registry.npmjs.org/@openai/codex/-/" + name,
    hash: Buffer.from(integrity.slice(7), "base64").toString("hex"),
  };
}

export async function verifyArchive(file: string, platform: Target) {
  if (await digest(file, "sha512") !== codexPackage(platform).hash) {
    throw new Error("Codex package SHA-512 mismatch. Refusing to install.");
  }
}

export async function serveRuntime(args: string[], prefetch = false) {
  if (args.length !== (prefetch ? 2 : 3) || args[0] !== "codex") throw new Error("usage: cli-remote prefetch codex <platform>");
  const platform = target(args[1]), spec = codexPackage(platform);
  const dir = join(centerRoot, "packages"), file = join(dir, spec.name);
  if (!prefetch && args[2] !== version) {
    // Pinned clients can reuse old, already cached packages. The worker
    // always verifies the archive against its own embedded lockfile.
    if (!/^\d+\.\d+\.\d+$/.test(args[2])) throw new Error("invalid Codex version");
    const cached = join(dir, `codex-${args[2]}-${platform}.tgz`);
    if (!existsSync(cached)) throw new Error("Codex version not cached. Check CLI_REMOTE_PIN and center version.");
    return sendFile(cached);
  }
  mkdir(dir);
  const valid = async () => existsSync(file) && await digest(file, "sha512") === spec.hash;
  if (!await valid()) {
    // Each SSH request runs in a separate process. SQLite releases this
    // per-package lock even if the downloader is killed mid-transfer.
    const db = new Database(file + ".lock");
    try {
      db.exec("PRAGMA busy_timeout = 610000; BEGIN IMMEDIATE");
      if (!await valid()) {
        const tmp = mkdtempSync(join(dir, ".fetch-")), part = join(tmp, spec.name);
        try {
          console.error("cli-remote: downloading", spec.name, "on center");
          await download(spec.url, part, limit);
          await verifyArchive(part, platform);
          renameSync(part, file);
        } finally { rmSync(tmp, { recursive: true, force: true }); }
      }
    } finally { db.close(); }
  }
  if (prefetch) console.log("verified", file);
  else await sendFile(file);
}

export async function prepareCenter() {
  for (const platform of Object.keys(targets)) await serveRuntime(["codex", platform], true);
}

const executables = ["bin/codex", "codex-path/rg", "bin/codex-code-mode-host", "codex-resources/bwrap"];

async function fingerprint(dir: string) {
  const hashes: string[] = [];
  for (const name of executables) hashes.push(await digest(join(dir, name)));
  return hashes.join("\n");
}

function runtimeDir(root: string) {
  return join(root, "runtimes/codex", target(), version);
}

export async function runtimeState(root = dataRoot) {
  const dest = runtimeDir(root);
  if (!existsSync(dest)) return "missing";
  try {
    const expected = codexPackage(target()).hash + "\n" + await fingerprint(dest);
    if (readFileSync(join(dest, ".verified"), "utf8") === expected) return "ready";
  } catch { /* A partial installation must not be treated as missing. */ }
  return "damaged";
}

export async function installRuntime(host: string, root = dataRoot) {
  const dest = runtimeDir(root);
  if (await runtimeState(root) === "ready") return dest;
  const base = join(root, "runtimes/codex", target());
  mkdir(base);
  return locked(dest, async () => {
    if (await runtimeState(root) === "ready") return dest;
    return fetchRuntime(host, root, base, dest);
  });
}

async function fetchRuntime(host: string, root: string, base: string, dest: string) {
  const platform = target(), spec = codexPackage(platform);
  const tmp = mkdtempSync(join(base, ".install-")), file = join(tmp, spec.name);
  try {
    await workerDownload({
      url: spec.url, file: join(base, spec.hash + ".part"), limit, hash: spec.hash, algorithm: "sha512",
    }, async part => renameSync(part, file), async () => {
      await fromCenter(host, ["runtime", "codex", platform, version], file, limit);
      await verifyArchive(file, platform);
    });
    if (process.stderr.isTTY && process.env.CLI_REMOTE_PROGRESS !== "0") console.error("cli-remote: unpacking", spec.name);
    // Keep the upstream vendor layout so Codex can locate its own bwrap.
    const extracted = join(tmp, "package/vendor", targets[platform]);
    await new Bun.Archive(await Bun.file(file).bytes()).extract(tmp);
    for (const name of executables) chmodSync(join(extracted, name), 0o700);
    writeFileSync(join(extracted, ".verified"), spec.hash + "\n" + await fingerprint(extracted));
    if (existsSync(dest)) {
      if (await runtimeState(root) === "ready") return dest; // A concurrent installer won.
      renameSync(dest, join(tmp, "invalid"));
    }
    try { renameSync(extracted, dest); }
    catch (e) { if (await runtimeState(root) !== "ready") throw e; }
    return dest;
  } finally { rmSync(tmp, { recursive: true, force: true }); }
}

export function codexBinary() {
  const platform = target();
  const dir = standalone ? runtimeDir(dataRoot)
    : join(import.meta.dir, "../../node_modules/@openai/codex-" + platform, "vendor", targets[platform]);
  return join(dir, "bin/codex");
}

export function codexEnv() {
  return { ...process.env, PATH: join(codexBinary(), "../../codex-path") + ":" + process.env.PATH };
}
