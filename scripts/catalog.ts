// Build and exercise candidates without signing credentials. The publish job
// only handles typed metadata and opaque bytes from the two native runners.
import { createPrivateKey, sign } from "node:crypto";
import { execFileSync } from "node:child_process";
import { appendFileSync, copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import pkg from "../package.json";
import { digest, download, mkdir, target, targets } from "../src/distribution/files";
import { asset, baseline, catalogTag, validate, type Recommendation } from "../src/managed/catalog";
import { probe, unpack } from "../src/managed/install";
import { command } from "../src/managed/paths";

const names = ["cc", "grok", "dsh"] as const;
const selection = process.env.AGENT || "all";
const requested = process.env.AGENT_VERSION;
const selected = names.filter(b => selection === "all" || b === selection);
if (!selected.length || (requested && selected.length !== 1)) throw new Error("choose one CLI to override its version");
const dist = resolve(process.env.CATALOG_DIR ?? "dist/catalog");
mkdir(dist);

function info(backend: Recommendation["backend"], platform: Recommendation["platform"], sha256: string) {
  return validate({ kind: "cli-remote.agent.v1", backend, platform, version: requested || baseline(backend), release: pkg.version, sha256 });
}

async function prepare(backend: Recommendation["backend"]) {
  const platform = target();
  const { version } = info(backend, platform, "0".repeat(64));
  const tmp = mkdtempSync(join(tmpdir(), "catalog-"));
  const url = asset(backend, version);
  const file = join(backend === "dsh" ? dist : tmp, url.split("/").at(-1)!);
  if (backend === "dsh") {
    const app = join(tmp, "app");
    mkdir(app);
    execFileSync("npm", ["install", "--prefix", app, "--ignore-scripts", "--no-audit", "--no-fund", "@deepseek-ai/dsh@" + version]);
    copyFileSync(execFileSync("node", ["-p", "process.execPath"], { encoding: "utf8" }).trim(), join(tmp, "node"));
    execFileSync("tar", ["--exclude=*/.bin", "-czf", file, "app/node_modules", "node"], { cwd: tmp });
  } else await download(url, file, 512 * 1024 * 1024);
  const sha256 = await digest(file);
  const dir = await unpack(backend, file, tmp);
  const bin = join(dir, "bin", command(backend));
  await probe(backend, bin, version);
  if (process.env.GITHUB_ENV) {
    if (backend === "cc") appendFileSync(process.env.GITHUB_ENV, "CLI_REMOTE_TEST_CLAUDE_BIN=" + bin + "\nCLI_REMOTE_TEST_CLAUDE_VERSION=" + version + "\n");
    if (backend === "dsh") appendFileSync(process.env.GITHUB_ENV, "CLI_REMOTE_TEST_DSH=" + bin + "\n");
  } else rmSync(tmp, { recursive: true, force: true });
  writeFileSync(join(dist, backend + "-" + platform + ".json"), JSON.stringify(info(backend, platform, sha256)));
}

if (process.argv[2] === "prepare") {
  for (const backend of selected) await prepare(backend);
} else if (process.argv[2] === "sign") {
  const key = createPrivateKey(process.env.RELEASE_PEM!);
  if (key.asymmetricKeyType !== "ed25519") throw new Error("expected Ed25519 signing key");
  for (const backend of selected) for (const name of Object.keys(targets)) {
    const platform = target(name);
    const file = join(dist, backend + "-" + platform + ".json");
    const data = validate(JSON.parse(readFileSync(file, "utf8")));
    const expected = info(backend, platform, data.sha256);
    if (JSON.stringify(data) !== JSON.stringify(expected)) throw new Error("unexpected candidate");
    if (backend === "dsh" && await digest(join(dist, asset(backend, data.version, platform).split("/").at(-1)!)) !== data.sha256) {
      throw new Error("DSH artifact mismatch");
    }
    const payload = JSON.stringify(expected);
    writeFileSync(file, JSON.stringify({ payload, signature: sign(null, Buffer.from(payload), key).toString("base64") }));
  }
  console.log(catalogTag);
} else throw new Error("expected prepare or sign");
