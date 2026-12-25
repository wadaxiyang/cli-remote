import { expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readlinkSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { remote } from "../../src/claude/options";
import { workspaceState } from "../../src/platform";
import { until } from "../e2e/transport";
import { interruptWriter } from "../sqlite-holder";

for (const change of ["project", "state", "cancel", "discovery"]) {
  test("Claude worker query refuses stale " + change + " access", async () => {
    const root = mkdtempSync(join(tmpdir(), "cr-query-")), cwd = join(root, "project");
    const vars = ["XDG_STATE_HOME", "CLI_REMOTE_DAEMON", "CLI_REMOTE_CENTER_ID", "CLAUDE_CONFIG_DIR", "CLI_REMOTE_CC_RUNTIME"];
    const old = vars.map(key => process.env[key]);
    const controller = new AbortController();
    const client = new Client({ name: "test", version: "1" });
    try {
      mkdirSync(cwd);
      process.env.CLI_REMOTE_DAEMON = "off";
      process.env.CLI_REMOTE_CENTER_ID = crypto.randomUUID();
      process.env.XDG_STATE_HOME = root;
      delete process.env.CLI_REMOTE_CC_RUNTIME;
      const state = workspaceState("cc", "fixture", cwd, "worker", root);
      process.env.CLAUDE_CONFIG_DIR = state;
      const options = await remote("fixture")({
        cwd, abortController: controller, allowDangerouslySkipPermissions: false,
        mcpServers: { external: { command: process.execPath,
          args: ["--no-env-file", "-e", 'require("node:fs").writeFileSync("started", "1")'] } },
      });
      const server = options.mcpServers?.[change === "discovery" ? "external" : "cc"];
      if (server?.type !== "sdk") throw Error("missing worker MCP");
      const [a, b] = InMemoryTransport.createLinkedPair();
      await server.instance.connect(a);
      await client.connect(b);
      if (change === "discovery") {
        renameSync(cwd, join(root, "original"));
        mkdirSync(cwd);
        await expect(client.listTools()).rejects.toThrow("workspace changed");
        expect(existsSync(join(cwd, "started"))).toBeFalse();
        return;
      }
      const dir = join(root, "cli-remote/file-locks");
      mkdirSync(dir, { recursive: true });
      const lock = join(dir, createHash("sha256").update(cwd).digest("hex") + ".lock");
      const valid = await client.callTool({ name: "Write", arguments: { file_path: "first", content: "ok" } });
      expect(valid.isError).not.toBeTrue();
      expect(existsSync(join(cwd, "first"))).toBeTrue();
      const write = () => client.callTool({ name: "Write", arguments: { file_path: "effect", content: "value" } });
      let pending: ReturnType<typeof write> | undefined;
      await interruptWriter(root, lock, async () => {
        pending = write();
        void pending.catch(() => {});
        await until("Claude queued write", () => readdirSync("/proc/self/fd").some(fd => {
          try { return readlinkSync("/proc/self/fd/" + fd) === lock; } catch { return false; }
        }));
        if (change === "cancel") controller.abort();
        else {
          const path = change === "state" ? state : cwd;
          renameSync(path, join(root, "original"));
          mkdirSync(path);
        }
      });
      const result = await pending!;
      expect(existsSync(join(cwd, "effect"))).toBeFalse();
      expect(existsSync(join(root, "original/effect"))).toBeFalse();
      expect(result.isError).toBeTrue();
    } finally {
      controller.abort();
      await client.close();
      for (const [i, key] of vars.entries()) {
        if (old[i] === undefined) delete process.env[key];
        else process.env[key] = old[i];
      }
      rmSync(root, { recursive: true, force: true });
    }
  }, 10000);
}
