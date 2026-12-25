import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { quote } from "../../src/wire";
import { client } from "./client";
import { daemonControl } from "./daemon";
import { loopback } from "./loopback";
import { faultTransport, until } from "./transport";

// Exercise the actual Cordis stack, including the official classifier, with
// both LLM streams replaced in a disposable profile. No account required.
const bin = process.env.CLI_REMOTE_TEST_DSH;
test.skipIf(!bin)("DSH experimental Auto reviews, escalates and switches off without repeating calls", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dsh-review-"));
  const center = join(dir, "center"), work = join(dir, "worker"), path = process.env.PATH!;
  let peer: ReturnType<typeof client> | undefined;
  let ssh: Awaited<ReturnType<typeof loopback>> | undefined;
  try {
    mkdirSync(join(center, ".local/bin"), { recursive: true });
    mkdirSync(work);
    const model = join(dir, "fixture.mjs");
    writeFileSync(model, `
      import { appendFileSync, existsSync, writeFileSync } from "node:fs";
      const hold = ${JSON.stringify(join(dir, "hold-review"))};
      export const name = "fixture";
      export const inject = ["llm"];
      export function apply(ctx) {
        let count = 0;
        ctx.on("llm/stream", async function* (opts) {
          const review = opts.purpose === "auto-review";
          if (review) appendFileSync(process.env.DSH_HOME + "/reviews", "1");
          if (review && existsSync(hold)) {
            writeFileSync(hold + ".ready", "");
            while (existsSync(hold)) await new Promise(resolve => setTimeout(resolve, 10));
            writeFileSync(hold + ".released", "");
          }
          if (!review && count++ % 2 === 0) {
            yield { type: "tool-call-delta", index: 0, id: "call"+count, name: "mcp__worker__Write",
              argumentsDelta: JSON.stringify({ file_path: "result"+count, content: "checked" }) };
            yield { type: "finish", reason: { kind: "tool-calls" } };
          } else {
            const verdict = count === 1 ? { risk:"low", decision:"allow" } : { risk:"high", decision:"deny" };
            yield { type:"text-delta", index:0, text: review ? JSON.stringify(verdict) : "done" };
            yield { type:"finish", reason: { kind: "stop" } };
          }
        }, { prepend: true });
      }
    `);
    writeFileSync(join(dir, "mock.yml"), "- insert:\n    - id: fixture\n      name: " + model + "\n");
    writeFileSync(join(center, ".local/bin/dsh"), `#!/bin/sh
export DSH_HOME="$HOME/dsh"
exec ${quote(bin!)} "$@" --patch ${quote(join(dir, "mock.yml"))}
`, { mode: 0o700 });
    if (process.env.CLI_REMOTE_TEST_SSH === "1") ssh = await loopback(dir, center, path);
    expect(daemonControl(center, path, "install").success).toBeTrue();
    const transport = faultTransport(dir, ssh?.ssh ?? quote(join(import.meta.dir, "fakessh")));
    const connect = () => client("dsh", work, { HOME: work, PATH: path, SIDE: "worker", FAKE_HOST_HOME: center,
      CLI_REMOTE_HOST: ssh ? "127.0.0.1" : "fakehost", CLI_REMOTE_SSH: transport.wrapper },
      false, ["--mode", "auto"]);
    peer = connect();
    await peer.call("initialize", { protocolVersion: 1, clientCapabilities: {} });
    const { sessionId, configOptions } = await peer.call("session/new", { cwd: work, mcpServers: [] });
    const mode = configOptions.find((o: any) => o.category === "mode");
    expect(mode.currentValue).toBe("auto");
    expect(mode.options[2].name).toContain("DSH experimental");
    const turn = () => peer!.call("session/prompt", { sessionId, prompt: [{ type: "text", text: "Write result" }] });
    async function disconnectDuringReview(target: string) {
      const hold = join(dir, "hold-review");
      writeFileSync(hold, "");
      const pending = turn();
      void pending.catch(() => {});
      await until("review started", () => existsSync(hold + ".ready"));
      const before = transport.pid();
      await transport.whileOffline(async () => {
        rmSync(hold);
        await until("review released", () => existsSync(hold + ".released"));
        expect(existsSync(join(work, target))).toBeFalse();
      });
      await pending;
      expect(transport.pid()).not.toBe(before);
      rmSync(hold + ".ready");
      rmSync(hold + ".released");
    }
    await disconnectDuringReview("result1");
    expect(readFileSync(join(work, "result1"), "utf8")).toBe("checked");
    expect(peer.events).not.toContain("session/request_permission");
    await disconnectDuringReview("result3");
    expect(peer.events).toContain("session/request_permission");
    expect(existsSync(join(work, "result3"))).toBeFalse();
    await peer.call("session/set_config_option", { sessionId, configId: "mode", value: "accept-edits" });
    await turn();
    expect(readFileSync(join(work, "result5"), "utf8")).toBe("checked");
    await peer.close();
    peer = connect();
    await peer.call("initialize", { protocolVersion: 1, clientCapabilities: {} });
    const resumed = await peer.call("session/resume", { sessionId, cwd: work, mcpServers: [] });
    expect(resumed.configOptions.find((o: any) => o.category === "mode").currentValue).toBe("accept-edits");
    expect(peer.messages).toEqual([]);
    expect(existsSync(join(center, "result1"))).toBeFalse();
    expect(readFileSync(join(center, "dsh/reviews"), "utf8")).toBe("11");
    // The new center process must authenticate its own reviewer and MCP route.
    await peer.call("session/set_mode", { sessionId, modeId: "auto" });
    rmSync(join(work, "result1"));
    expect(daemonControl(center, path, "install").success).toBeTrue();
    expect((await turn()).stopReason).toBe("end_turn");
    expect(peer.messages.join("")).toBe("done");
    expect(readFileSync(join(work, "result1"), "utf8")).toBe("checked");
    expect(readFileSync(join(center, "dsh/reviews"), "utf8")).toBe("111");
  } finally {
    try { await peer?.close(); } finally {
      daemonControl(center, path, "stop");
      await ssh?.stop();
      rmSync(dir, { force: true, recursive: true });
    }
  }
}, 45000);
