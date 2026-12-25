import { generateKeyPairSync } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { target } from "../src/distribution/files";
import { codexPackage } from "../src/distribution/runtime";

const tmp = mkdtempSync(join(tmpdir(), "cli-remote-binaries-"));
function run(cmd: string[], env: NodeJS.ProcessEnv) {
  const result = Bun.spawnSync(cmd, { env, stdout: "inherit", stderr: "inherit" });
  if (!result.success) throw new Error("failed: " + cmd.join(" "));
}
try {
  const file = join(tmp, "key");
  writeFileSync(file, generateKeyPairSync("ed25519").privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600 });
  for (const dir of ["base", "next"]) {
    run([process.execPath, "scripts/build.ts", "--release", dir === "base" ? target() : "--all"], {
      ...process.env, CLI_REMOTE_SIGNING_KEY: file, CLI_REMOTE_DIST: join(tmp, dir),
    });
  }
  const binary = join(tmp, "base", "cli-remote-" + target());
  run(["gzip", "-d", binary + ".gz"], process.env);
  const cache = join(tmp, "home");
  mkdirSync(cache);
  let packages = process.env.CLI_REMOTE_TEST_PACKAGES;
  if (!packages && !process.env.CLI_REMOTE_TEST_ARCHIVE) {
    run([binary, "prefetch", "codex", target()], { HOME: cache, PATH: "/usr/bin:/bin" });
    packages = join(cache, ".cli-remote/packages");
  }
  const archive = process.env.CLI_REMOTE_TEST_ARCHIVE || join(packages!, codexPackage(target()).name);
  run([process.execPath, "test", "test/e2e/claude.test.ts", "test/e2e/claude-approval.test.ts", "test/e2e/daemon-crash.test.ts",
    "test/e2e/nightly.test.ts", "test/e2e/codex.test.ts", "test/e2e/usage.test.ts", "test/e2e/worker-acp.test.ts",
    "test/standalone.test.ts", "test/web.test.ts", "test/managed.test.ts"], {
    ...process.env, CLI_REMOTE_TEST_SSH: "1", CLI_REMOTE_TEST_CATALOG_KEY: file, CLI_REMOTE_TEST_BIN: binary, CLI_REMOTE_TEST_ARCHIVE: archive,
    CLI_REMOTE_TEST_RELEASE: join(tmp, "next"), CLI_REMOTE_TEST_PACKAGES: packages,
  });
} finally { rmSync(tmp, { recursive: true, force: true }); }
