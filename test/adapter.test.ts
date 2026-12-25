import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// An adapter can outlive a closed ACP connection even after both EOF and
// SIGTERM. A fallback exit keeps the fixture bounded on the broken version.
test("a hung adapter cannot keep a closed ACP client alive after TERM", async () => {
  const root = mkdtempSync(join(tmpdir(), "cr-adapter-term-"));
  try {
    const file = join(root, "adapter.ts");
    writeFileSync(file, `
      import { writeFileSync } from "node:fs";
      const mark = name => writeFileSync(process.env.HOME + "/" + name, "");
      process.on("SIGTERM", () => mark("term"));
      process.stdin.once("end", () => mark("eof")).resume();
      console.log(JSON.stringify({ method: "ready" }));
      setTimeout(() => { mark("escaped"); process.exit(0); }, 5500);
    `);
    const owner = Bun.spawn([process.execPath, "--no-env-file", "-e", `
      import { adapterProcess } from "./src/adapter";
      const peer = adapterProcess(process.execPath, ["--no-env-file", process.env.ADAPTER], process.env);
      peer.fromAgent(() => peer.shutdown());
    `], { cwd: join(import.meta.dir, ".."), env: { HOME: root, PATH: process.env.PATH, ADAPTER: file },
      stdio: ["ignore", "ignore", "ignore"] });
    const code = await owner.exited;
    expect(existsSync(join(root, "eof"))).toBeTrue();
    expect(existsSync(join(root, "term"))).toBeTrue();
    expect(existsSync(join(root, "escaped"))).toBeFalse();
    expect(code).toBe(1);
  } finally { rmSync(root, { recursive: true, force: true }); }
}, 7000);
