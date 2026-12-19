import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { gzipSync } from "node:zlib";

test("GitHub installer selects the right Linux Lite file and verifies before replacing", () => {
  const dir = mkdtempSync(join(tmpdir(), "cli-remote-install-"));
  const dest = join(dir, ".local/bin/cli-remote");
  const run = (arch: string, args: string[] = [], version = "latest") =>
    Bun.spawnSync(["/bin/sh", join(import.meta.dir, "../install.sh"), ...args], {
      env: { HOME: dir, PATH: dir + ":/usr/bin:/bin", ARCH: arch, CLI_REMOTE_VERSION: version },
    });
  try {
    writeFileSync(join(dir, "uname"), '#!/bin/sh\nif [ "$1" = -s ]; then echo Linux; else echo "$ARCH"; fi\n', { mode: 0o700 });
    writeFileSync(join(dir, "curl"), `#!/bin/sh
while [ "$1" != --output ]; do shift; done
echo "$3" >> "$HOME/requests"
cp "$HOME/\${3##*/}" "$2"
`, { mode: 0o700 });
    const sums = ["x64", "arm64"].map(arch => {
      const name = "cli-remote-linux-" + arch + ".gz";
      const content = gzipSync(`#!/bin/sh\necho "${arch} $*"\n`);
      writeFileSync(join(dir, name), content);
      return createHash("sha256").update(content).digest("hex") + "  " + name;
    });
    sums.push("a".repeat(64) + "  cli-remote-history-web.json");
    writeFileSync(join(dir, "SHA256SUMS"), sums.join("\n") + "\n");
    expect(run("s390x").exitCode).toBe(1);
    expect(run("x86_64", ["worker", "--host", "box", "extra"]).exitCode).toBe(1);
    expect(run("x86_64", ["worker", "--host", "box", "--lazy"]).stdout.toString()).toContain("worker --host box --lazy");
    const x64 = run("x86_64", ["center"]);
    expect(x64.stdout.toString()).toContain("x64 init center");
    const arm = run("aarch64", ["worker", "--host", "box"], "v1.2.3");
    expect(arm.stdout.toString()).toContain("arm64 init worker --host box");
    const requests = readFileSync(join(dir, "requests"), "utf8");
    expect(requests).not.toContain("history-web");
    expect(requests).toContain("https://github.com/wadaxiyang/cli-remote/releases/latest/download/cli-remote-linux-x64.gz");
    expect(requests).toContain("/releases/download/v1.2.3/cli-remote-linux-arm64.gz");
    const name = "cli-remote-linux-x64.gz";
    writeFileSync(join(dir, name), "corrupt");
    expect(run("x86_64").stderr.toString()).toContain("SHA-256 mismatch");
    expect(readFileSync(dest, "utf8")).toContain("arm64");
    writeFileSync(join(dir, "SHA256SUMS"), createHash("sha256").update("corrupt").digest("hex") + "  " + name + "\n");
    expect(run("x86_64").stderr.toString()).toContain("gzip extraction failed");
    expect(readFileSync(dest, "utf8")).toContain("arm64");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
