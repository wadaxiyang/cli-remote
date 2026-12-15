import { verify } from "node:crypto";
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import pkg from "../../package.json";
import { type Backend } from "../backends";
import { cli, workerCodex } from "../compatibility";
import { atomicWrite, download, mkdir, target } from "../distribution/files";
import { releasePublicKey } from "../distribution/release";
import { codexPackage } from "../distribution/runtime";
import { store, versionPattern } from "./paths";

export const catalogTag = "cli-v" + pkg.version;
const base = "https://github.com/wadaxiyang/cli-remote/releases/download/" + catalogTag;
const schema = z.strictObject({
  kind: z.literal("cli-remote.agent.v1"), release: z.literal(pkg.version),
  backend: z.enum(["cc", "grok", "dsh"]), platform: z.enum(["linux-x64", "linux-arm64"]),
  version: z.string().max(64).regex(versionPattern), sha256: z.string().regex(/^[a-f0-9]{64}$/),
});
export type Recommendation = z.infer<typeof schema>;
export type Package = { backend: Backend; version: string; name: string; url: string; hash: string; algorithm: "sha256" | "sha512" };

export const baseline = (backend: Backend) => backend === "codex" ? workerCodex :
  backend === "grok" ? cli.grok.public : cli[backend].tested;

export function validate(value: unknown) {
  const item = schema.parse(value);
  if (Bun.semver.order(item.version, baseline(item.backend)) < 0 ||
      (item.backend !== "dsh" && item.version.includes("-"))) throw new Error("invalid recommended version");
  return item;
}

export function decode(text: string, backend: Backend, key = releasePublicKey) {
  const { payload, signature } = JSON.parse(text);
  if (!key || typeof payload !== "string" || typeof signature !== "string" ||
      !verify(null, Buffer.from(payload), key, Buffer.from(signature, "base64"))) throw new Error("invalid CLI catalog signature");
  const item = validate(JSON.parse(payload));
  if (item.backend !== backend || item.platform !== target()) throw new Error("CLI catalog backend or platform mismatch");
  return item;
}

export function asset(backend: Backend, version: string, platform = target()) {
  if (backend === "codex") return codexPackage(platform).url;
  if (backend === "cc") return "https://registry.npmjs.org/@anthropic-ai/claude-code-" + platform + "/-/claude-code-" + platform + "-" + version + ".tgz";
  if (backend === "grok") return "https://x.ai/cli/grok-" + version + (platform === "linux-x64" ? "-linux-x86_64" : "-linux-aarch64");
  return base + "/dsh-" + version + "-" + platform + ".tgz";
}

export function cached(backend: Backend) {
  const file = join(store(backend), catalogTag + ".json");
  if (backend !== "codex" && existsSync(file)) return decode(readFileSync(file, "utf8"), backend).version;
  return baseline(backend);
}

export async function fetchFile(from: string | undefined, url: string, dest: string, limit: number) {
  if (!from) return download(url, dest, limit);
  const src = join(from, url.split("/").at(-1)!);
  if (statSync(src).size > limit) throw new Error("CLI file too large");
  copyFileSync(src, dest);
}

// Each backend is independently signed and scoped to this Lite release.
// Codex always comes from the bundled worker lock, never a mutable catalog.
export async function recommended(backend: Backend, from?: string): Promise<Package> {
  if (backend === "codex") return { ...codexPackage(target()), backend, version: workerCodex, algorithm: "sha512" };
  if (!releasePublicKey) throw new Error("CLI catalog requires a signed standalone build");
  const dir = store(backend);
  mkdir(dir);
  const tmp = mkdtempSync(join(dir, ".manifest-"));
  try {
    const file = join(tmp, "catalog");
    await fetchFile(from, base + "/" + backend + "-" + target() + ".json", file, 16384);
    const text = readFileSync(file, "utf8");
    const item = decode(text, backend);
    const path = join(dir, catalogTag + ".json");
    if (existsSync(path)) {
      const old = decode(readFileSync(path, "utf8"), backend);
      if (Bun.semver.order(old.version, item.version) > 0 || (old.version === item.version && old.sha256 !== item.sha256)) {
        throw new Error("refusing stale or replaced CLI package");
      }
    }
    atomicWrite(path, text);
    const url = asset(backend, item.version);
    return { backend, version: item.version, url, name: url.split("/").at(-1)!, hash: item.sha256, algorithm: "sha256" };
  } finally { rmSync(tmp, { recursive: true, force: true }); }
}
