import { allowedMode, autoReviewTimeout, parseMode } from "../src/codex/permissions";
import { expect, test } from "bun:test";
import { generateKeyPairSync, sign, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { codexPackage, verifyArchive } from "../src/distribution/runtime";
import { checkSignature } from "../src/distribution/release";
import { receive, target, targets } from "../src/distribution/files";
import { sandboxFailure } from "../src/codex/sandbox";

test("every supported target has an explicit npm pin, unknown targets fail closed", () => {
  expect(Object.keys(targets).sort()).toEqual(["linux-arm64", "linux-x64"]);
  for (const name of Object.keys(targets)) {
    const spec = codexPackage(target(name));
    expect(spec.hash).toMatch(/^[a-f0-9]{128}$/);
    expect(spec.name.endsWith(name + ".tgz")).toBeTrue();
  }
  for (const name of ["darwin-x64", "darwin-arm64", "../linux-x64", "aarch64", "__proto__", "constructor"]) expect(() => target(name)).toThrow();
});

test("signed release binds platform, build ID, version and file hash to the embedded key", () => {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const key = publicKey.export({ type: "spki", format: "pem" }).toString();
  const payload = JSON.stringify({ version: "0.1.1", id: randomUUID(),
    files: { "linux-x64": "a".repeat(64) }, gzip: { "linux-x64": "b".repeat(64) } });
  const signed = (body: string) => ({ payload: body, signature: sign(null, Buffer.from(body), privateKey).toString("base64") });
  const web = (hash: unknown) => checkSignature(JSON.stringify(signed(JSON.stringify({ ...JSON.parse(payload), web: hash }))), key);
  expect(web("c".repeat(64)).web).toBe("c".repeat(64));
  for (const value of [null, [], "../file", "A".repeat(64)]) expect(() => web(value)).toThrow("digest");
  const launcher = (claudeLauncher: unknown) =>
    checkSignature(JSON.stringify(signed(JSON.stringify({ ...JSON.parse(payload), claudeLauncher }))), key);
  const hashes = { "linux-x64": "d".repeat(64) };
  expect(launcher(hashes).claudeLauncher).toEqual(hashes);
  for (const value of [null, [], {}, { "linux-arm64": hashes["linux-x64"] }, { "linux-x64": "bad" },
    { ...hashes, extra: "unexpected" }]) expect(() => launcher(value)).toThrow("digest");
  const envelope = signed(payload);
  expect(checkSignature(JSON.stringify(envelope), key).version).toBe("0.1.1");
  expect(() => checkSignature(JSON.stringify({ ...envelope, payload: payload.replace("0.1.1", "0.1.2") }), key)).toThrow("signature");
  expect(() => checkSignature(JSON.stringify(signed(payload.replace("linux-x64", "../tmp"))), key)).toThrow("target");
  expect(() => checkSignature(JSON.stringify(signed(payload.replace("a".repeat(64), "../tmp"))), key)).toThrow("digest");
  expect(() => checkSignature(JSON.stringify(signed(payload.replace("b".repeat(64), "invalid"))), key)).toThrow("digest");
});

test("rejects truncated, oversized or corrupt transfers", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cli-remote-integrity-"));
  try {
    await expect(receive(new Response("").body!, join(dir, "empty"), 10)).rejects.toThrow("empty");
    await expect(receive(new Response("123456").body!, join(dir, "big"), 4)).rejects.toThrow("limit");
    const file = join(dir, "codex.tgz");
    writeFileSync(file, "invalid");
    await expect(verifyArchive(file, "linux-x64")).rejects.toThrow("SHA-512");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("sandbox diagnostics distinguish missing files and kernel denial", () => {
  expect(sandboxFailure("", false)).toContain("bubblewrap missing");
  expect(sandboxFailure("bwrap: loopback: Failed RTM_NEWADDR: Operation not permitted", true)).toContain("AppArmor");
  expect(sandboxFailure("bwrap: setting up uid map: Permission denied", true)).toContain("namespaces");
  expect(sandboxFailure("unrelated failure", true)).not.toContain("AppArmor");
});

test("Codex modes reject conflicting flags, unconfirmed and restricted full access", () => {
  expect(parseMode("full-access")).toBe("full-access");
  expect(() => parseMode("unknown")).toThrow();
  expect(() => parseMode("full-access", "read-only")).toThrow();
  expect(allowedMode(null, "full-access")).toBeTrue();
  for (const policy of [undefined, { allowedSandboxModes: ["read-only", "workspace-write"] },
    { allowedApprovalPolicies: ["on-request"] }, { allowedApprovalsReviewers: ["auto_review"] },
    { allowedPermissionProfiles: { company: true } }, { allowLocal: false }]) {
    expect(allowedMode(policy, "full-access")).toBeFalse();
  }
  expect(allowedMode({ allowedApprovalPolicies: ["on-request"] }, "workspace-write")).toBeTrue();
});

test("remote Codex accepts only unsigned millisecond review budgets", () => {
  expect(autoReviewTimeout("0")).toBe(0);
  expect(autoReviewTimeout("900000")).toBe(900000);
  expect(autoReviewTimeout("4294967295")).toBe(4294967295);
  for (const value of ["", "-1", "1.5", "10m", "1e3", "4294967296"])
    expect(() => autoReviewTimeout(value)).toThrow("CLI_REMOTE_CODEX_AUTO_REVIEW_TIMEOUT_MS");
});
