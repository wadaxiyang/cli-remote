import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { until } from "./e2e/transport";

// Run the channel in its own process. A top-level test runner would keep
// unreferenced transports alive and hide children left behind at client exit.
for (const mode of ["normal", "attach ignores TERM", "cleanup ignores TERM"] as const)
test("closing a connecting channel reaps both SSH helpers: " + mode, async () => {
  const root = mkdtempSync(join(tmpdir(), "cr-ssh-close-"));
  const helper = join(root, "ssh.ts");
  const done = join(root, "done");
  try {
    writeFileSync(helper, `
      import { writeFileSync } from "node:fs";
      const mark = (name, value = "1") => writeFileSync(process.env.HOME + "/" + name, value);
      if (process.argv.at(-1) === "attach") {
        if (${mode === "attach ignores TERM"}) process.on("SIGTERM", () => mark("term"));
        mark("started");
        setTimeout(() => mark("escaped"), 2800);
      } else if (${mode === "cleanup ignores TERM"}) {
        process.on("SIGTERM", () => mark("term"));
        setTimeout(() => mark("escaped"), 4400);
      } else {
        setTimeout(() => mark("done", String(process.ppid)), 350);
      }
    `);
    const owner = Bun.spawn([process.execPath, "--no-env-file", "-e", `
      import { channel } from "./src/channel";
      import { existsSync } from "node:fs";
      const child = channel({
        ssh: [process.execPath, "--no-env-file", process.env.HELPER],
        spawn: { argv: ["fixture"], cwd: ".", env: {} },
        remoteCommand: "attach", killCommand: () => "cleanup",
      });
      const deadline = performance.now() + 1500;
      while (!existsSync(process.env.HOME + "/started") && performance.now() < deadline) await Bun.sleep(5);
      child.kill("SIGTERM");
    `], { cwd: join(import.meta.dir, ".."), env: { HOME: root, HELPER: helper, PATH: process.env.PATH },
      stdio: ["ignore", "ignore", "ignore"] });
    expect(await owner.exited).toBe(0);
    expect(existsSync(join(root, "started"))).toBeTrue();
    if (mode !== "cleanup ignores TERM") {
      const closedInTime = existsSync(done);
      await until("cleanup helper", () => existsSync(done));
      expect(closedInTime).toBeTrue();
      expect(readFileSync(done, "utf8")).toBe(String(owner.pid));
    }
    if (mode !== "normal") expect(existsSync(join(root, "term"))).toBeTrue();
    expect(existsSync(join(root, "escaped"))).toBeFalse();
  } finally { rmSync(root, { recursive: true, force: true }); }
});
