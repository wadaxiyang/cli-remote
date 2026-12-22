import { createPrivateKey, createPublicKey, randomUUID, sign } from "node:crypto";
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { digest, mkdir, target, targets } from "../src/distribution/files";
import { packWeb, webAsset } from "../src/distribution/history-web";
import type { Manifest } from "../src/distribution/release";
import pkg from "../package.json";

const args = process.argv.slice(2);
const release = args.includes("--release");
const dir = process.env.CLI_REMOTE_DIST || (release ? "dist/release" : "dist");
const privatePath = process.env.CLI_REMOTE_SIGNING_KEY;
if (release && !privatePath) throw new Error("set CLI_REMOTE_SIGNING_KEY to an Ed25519 private key file outside the repository");
const privateKey = release ? createPrivateKey(readFileSync(privatePath!)) : undefined;
if (privateKey && privateKey.asymmetricKeyType !== "ed25519") throw new Error("expected Ed25519 key");
const publicKey = privateKey ? createPublicKey(privateKey).export({ type: "spki", format: "pem" }).toString() : "";
const manifest: Manifest = { id: randomUUID(), version: pkg.version, codex: pkg.dependencies["@openai/codex"], files: {}, gzip: {}, claudeLauncher: {} };
const requested = args.filter(arg => arg !== "--release" && arg !== "--all");
if (requested.length > 1 || (requested.length && args.includes("--all"))) throw new Error("choose one Linux target or --all");
const platforms = requested.length ? [target(requested[0])] : release || args.includes("--all") ? Object.keys(targets) : [target()];
mkdir(dir);
for (const name of platforms) {
  const platform = target(name);
  const file = join(dir, release || args.length ? "cli-remote-" + platform : "cli-remote");
  const suffix = platform.endsWith("x64") ? "-baseline" : "";
  const flags = ["--compile", "--minify", "--no-compile-autoload-dotenv", "--no-compile-autoload-bunfig",
    "--no-compile-autoload-tsconfig", "--no-compile-autoload-package-json",
    "--define", "RELEASE_KEY=" + JSON.stringify(publicKey),
    "--define", "RELEASE_ID=" + JSON.stringify(manifest.id)];
  // The native helper is covered by the existing signed Lite digest.
  const temp = mkdtempSync(join(tmpdir(), "cli-remote-build-"));
  try {
    const arm = platform === "linux-arm64";
    const cc = platform === target() ? "gcc" : arm ? "aarch64-linux-gnu-gcc" : "x86_64-linux-gnu-gcc";
    const launcher = join(temp, "launcher.bin");
    const compile = Bun.spawnSync([cc, "-static", "-Os", "-s", "-Wall", "-Wextra", "-Werror",
      "native/claude-linux.c", "-o", launcher], { stderr: "inherit" });
    if (!compile.success || readFileSync(launcher).readUInt16LE(18) !== (arm ? 183 : 62)) {
      throw new Error("failed to build Claude launcher for " + platform);
    }
    const launcherHash = await digest(launcher);
    manifest.claudeLauncher![platform] = launcherHash;
    const entry = join(temp, "entry.ts");
    writeFileSync(entry, `import path from "./launcher.bin" with { type: "file" };
      globalThis.__claudeLinux = { path, sha256: "${launcherHash}" };
      await import(${JSON.stringify(resolve("src/main.ts"))});`);
    const result = Bun.spawnSync([process.execPath, "build", ...flags, "--target=bun-" + platform + suffix,
      entry, "--outfile", file], { stdout: "inherit", stderr: "inherit" });
    if (!result.success) throw new Error("build failed for " + name);
  } finally { rmSync(temp, { recursive: true, force: true }); }
  if (release) {
    manifest.files[platform] = await digest(file);
    const gzip = Bun.spawnSync(["gzip", "-n", "-f", "--", file], { stderr: "inherit" });
    if (!gzip.success) throw new Error("gzip failed for " + platform);
    manifest.gzip[platform] = await digest(file + ".gz");
  }
}
if (privateKey) {
  writeFileSync(join(dir, webAsset), packWeb("history-web"));
  manifest.web = await digest(join(dir, webAsset));
  const payload = JSON.stringify(manifest);
  const signature = sign(null, Buffer.from(payload), privateKey).toString("base64");
  const sums = Object.entries(manifest.gzip).map(([name, hash]) => `${hash}  cli-remote-${name}.gz\n`).join("");
  writeFileSync(join(dir, "SHA256SUMS"), sums + `${manifest.web}  ${webAsset}\n`);
  copyFileSync("install.sh", join(dir, "install.sh"));
  writeFileSync(join(dir, "release.json"), JSON.stringify({ payload, signature }) + "\n");
}
