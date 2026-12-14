import { createPrivateKey, createPublicKey, randomUUID, sign } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { digest, mkdir, target, targets } from "../src/distribution/files";
import type { Manifest } from "../src/distribution/release";
import pkg from "../package.json";

const args = process.argv.slice(2);
const release = args.includes("--release");
const dir = process.env.CLI_REMOTE_DIST || "dist";
const privatePath = process.env.CLI_REMOTE_SIGNING_KEY;
if (release && !privatePath) throw new Error("set CLI_REMOTE_SIGNING_KEY to an Ed25519 private key file outside the repository");
const privateKey = release ? createPrivateKey(readFileSync(privatePath!)) : undefined;
if (privateKey && privateKey.asymmetricKeyType !== "ed25519") throw new Error("expected Ed25519 key");
const publicKey = privateKey ? createPublicKey(privateKey).export({ type: "spki", format: "pem" }).toString() : "";
const manifest: Manifest = { id: randomUUID(), version: pkg.version, files: {} };
const platforms = args.includes("--all") ? Object.keys(targets) : [args.find(arg => !arg.startsWith("--")) ?? target()];
mkdir(dir);
for (const name of platforms) {
  const platform = target(name);
  const file = join(dir, release || args.length ? "cli-remote-" + platform : "cli-remote");
  const suffix = platform.endsWith("x64") ? "-baseline" : "";
  const flags = ["--compile", "--minify", "--no-compile-autoload-dotenv", "--no-compile-autoload-bunfig",
    "--no-compile-autoload-tsconfig", "--no-compile-autoload-package-json",
    "--define", "RELEASE_KEY=" + JSON.stringify(publicKey),
    "--define", "RELEASE_ID=" + JSON.stringify(manifest.id)];
  const result = Bun.spawnSync([process.execPath, "build", ...flags, "--target=bun-" + platform + suffix,
    "src/main.ts", "--outfile", file], { stdout: "inherit", stderr: "inherit" });
  if (!result.success) throw new Error("build failed for " + name);
  manifest.files[platform] = await digest(file);
}
if (privateKey) {
  const payload = JSON.stringify(manifest);
  const signature = sign(null, Buffer.from(payload), privateKey).toString("base64");
  writeFileSync(join(dir, "release.json"), JSON.stringify({ payload, signature }) + "\n");
}
