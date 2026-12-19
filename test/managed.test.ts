import { expect, test } from "bun:test";
import { generateKeyPairSync, sign } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import pkg from "../package.json";
import { vendorVersion, workerCodex } from "../src/compatibility";
import { asset, baseline, decode } from "../src/managed/catalog";
import { plan } from "../src/managed/manage";
import { digest, target } from "../src/distribution/files";

function signed(value: object, key: string) {
  const payload = JSON.stringify(value);
  return JSON.stringify({ payload, signature: sign(null, Buffer.from(payload), key).toString("base64") });
}

const initialVersion = baseline("cc");
const nextVersion = initialVersion.replace(/\d+$/, patch => String(Number(patch) + 1));
const item = { kind: "cli-remote.agent.v1", release: pkg.version, backend: "cc", platform: target(), version: initialVersion, sha256: "a".repeat(64) } as const;
test("CLI signatures are scoped to the release, backend, platform and artifact", () => {
  const pair = generateKeyPairSync("ed25519");
  const key = pair.privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  const pub = pair.publicKey.export({ type: "spki", format: "pem" }).toString();
  const read = (patch: object) => decode(signed({ ...item, ...patch }, key), "cc", pub);
  expect(read({})).toEqual(item);
  for (const bad of [{ backend: "codex" }, { backend: "grok" }, { release: "0.0.0" }, { kind: "release" },
    { version: "../../a" }, { version: "1.0.0" }, { platform: target() === "linux-x64" ? "linux-arm64" : "linux-x64" },
    { sha256: "bad" }, { url: "http://localhost/" }]) expect(() => read(bad)).toThrow();
  expect(() => decode(signed(item, key).replace(initialVersion, nextVersion), "cc", pub)).toThrow("signature");
});

test("public Grok version and strict Codex alignment are separate from newer releases", () => {
  const grok = vendorVersion("grok", "grok 2.0.21 (87734434fd21, public 1.0.112) [unified]");
  expect(plan("grok", grok, "1.0.112").action).toBe("current");
  expect(plan("grok", grok, baseline("grok")).action).toBe("update");
  const standalone = vendorVersion("grok", "grok " + baseline("grok") + " (d45bc0d81417)");
  expect(plan("grok", standalone, baseline("grok")).action).toBe("current");
  expect(plan("codex", { version: "99.0.0" }, workerCodex).action).toBe("align");
  expect(plan("cc", { version: "99.0.0" }, initialVersion).action).toBe("newer");
  expect(plan("cc", { missing: true }, initialVersion).action).toBe("missing");
});

test("cleanup reclaims only obsolete managed versions and reports bytes", () => {
  const home = mkdtempSync(join(tmpdir(), "cli-managed-"));
  const dir = join(home, ".cli-remote/agents/cc");
  try {
    for (const name of ["2.1.1", "2.1.2", "2.1.3", "2.1.4"]) {
      mkdirSync(join(dir, name), { recursive: true });
      if (name !== "2.1.4") writeFileSync(join(dir, name, ".managed"), "data");
    }
    symlinkSync("2.1.3", join(dir, "current"));
    writeFileSync(join(dir, "previous"), "2.1.2");
    symlinkSync("2.1.3", join(dir, "2.1.5"));
    const run = (...args: string[]) => Bun.spawnSync([process.execPath, "--no-env-file", "src/main.ts", ...args], { env: { HOME: home, PATH: "/usr/bin:/bin" } });
    expect(run("cli", "update", "--all", "--yes").stderr.toString()).toContain("center only");
    const report = JSON.parse(run("cleanup", "--json").stdout.toString());
    expect(report.reclaimableBytes).toBe(4);
    expect(existsSync(join(dir, "2.1.1"))).toBeTrue();
    expect(run("cleanup", "--apply").success).toBeTrue();
    expect(existsSync(join(dir, "2.1.1"))).toBeFalse();
    for (const name of ["2.1.2", "2.1.3", "2.1.4", "2.1.5"]) expect(existsSync(join(dir, name))).toBeTrue();
  } finally { rmSync(home, { recursive: true, force: true }); }
});

const bin = process.env.CLI_REMOTE_TEST_BIN, keyFile = process.env.CLI_REMOTE_TEST_CATALOG_KEY;
if (bin && keyFile) test("signed managed installs, daemon selection, rollback and no implicit upgrades", async () => {
  const home = mkdtempSync(join(tmpdir(), "cli-catalog-"));
  const env = { HOME: home, PATH: "/usr/bin:/bin", CLI_REMOTE_NO_SYSTEMD: "1" };
  const run = (...args: string[]) => Bun.spawnSync([bin, ...args], { cwd: home, env, stdin: "ignore" });
  const catalog = join(home, "cc-" + target() + ".json");
  const dir = join(home, ".cli-remote/agents/cc");
  const version = () => JSON.parse(run("cli", "list", "--json").stdout.toString())[0].installed;
  async function prepare(version: string) {
    const file = join(home, asset("cc", version).split("/").at(-1)!);
    const archive = new Bun.Archive({ "package/claude": "#!/bin/sh\necho '" + version + " --input-format --output-format --permission-mode'\n" });
    await Bun.write(file, await archive.blob());
    writeFileSync(catalog, signed({ ...item, version, sha256: await digest(file) }, readFileSync(keyFile!, "utf8")));
    return file;
  }
  try {
    expect(run("init", "center").success).toBeTrue();
    const file = await prepare(initialVersion);
    expect(run("cli", "update").success).toBeFalse();
    expect(run("cli", "install", "cc", "--from", home).success).toBeFalse();
    expect(existsSync(join(dir, "current"))).toBeFalse();
    const installed = run("cli", "install", "cc", "--from", home, "--yes");
    expect(installed.success, installed.stderr.toString()).toBeTrue();
    expect(version()).toBe(initialVersion);
    expect(existsSync(file)).toBeTrue();
    const next = await prepare(nextVersion);
    const original = readFileSync(next);
    writeFileSync(next, "corrupt");
    const update = () => run("cli", "update", "cc", "--from", home, "--yes");
    expect(update().stderr.toString()).toContain("checksum");
    expect(version()).toBe(initialVersion);
    writeFileSync(next, original);
    const updated = update();
    expect(updated.success, updated.stderr.toString()).toBeTrue();
    expect(version()).toBe(nextVersion);
    const batch = run("cli", "update", "--all", "--yes", "--from", home);
    expect(batch.success, batch.stderr.toString()).toBeTrue();
    expect(batch.stdout.toString()).toContain("codex not installed, skipped");
    await prepare(initialVersion);
    expect(update().stderr.toString()).toContain("stale");
    expect(run("cli", "rollback", "cc", "--yes").success).toBeTrue();
    expect(version()).toBe(initialVersion);
    expect(run("daemon", "release").stdout.toString().trim()).toBe("null");
    expect([...new Bun.Glob("**/*.tgz").scanSync({ cwd: dir })]).toBeEmpty();
  } finally { run("daemon", "stop"); rmSync(home, { recursive: true, force: true }); }
}, 30000);
