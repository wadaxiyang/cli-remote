// Simulate one long Claude SDK query. No CLI, network, project or real
// transcripts. Keep the proxy alive through collection and print counts only.
import { strict as assert } from "node:assert";
import { rewriter } from "../src/claude/proxy";
import type { LocalReadOutput, ToolStash } from "../src/claude/tools";

export function resultProbe() {
  const stash: ToolStash = new Map();
  const { inbound, outbound, idle } = rewriter({ cwd: "/work", hostDir: "host", mode: "default" }, stash);
  const send = (frame: object) => JSON.parse(outbound(JSON.stringify(frame), () => { throw Error("unexpected approval"); })!);
  let seq = 0;
  return {
    idle,
    begin(tool: string, content: string) {
      const id = String(++seq);
      inbound(JSON.stringify({ type: "user" }));
      send({ type: "control_request", request_id: "rpc" + id, request: { subtype: "mcp_message", server_name: "cc",
        message: { jsonrpc: "2.0", id, method: "tools/call",
          params: { name: "Read", arguments: {}, _meta: { "claudecode/toolUseId": tool } } } } });
      const output: LocalReadOutput = { type: "text", file: {
        filePath: "/work/test", content, numLines: 1, totalLines: 1, startLine: 1,
      } };
      stash.set(id, { tool: "Read", output });
      const user = { type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: tool, content: "raw" }] } };
      return {
        ref: new WeakRef(output),
        hook: () => send({ type: "control_request", request_id: "hook" + id, request: {
          subtype: "hook_callback", input: { hook_event_name: "PostToolUse", tool_use_id: tool },
        } }).request.input.tool_response?.file.content,
        live: () => send(user).tool_use_result?.file.content,
        mirror: () => send({ type: "transcript_mirror", entries: [user] }).entries[0].toolUseResult?.file.content,
        finish: () => send({ type: "result" }),
      };
    },
  };
}

if (import.meta.main) {
  const rounds = Number(process.env.SOAK_ROUNDS ?? 512), bytes = Number(process.env.SOAK_RESULT_BYTES ?? 131072);
  if (!Number.isSafeInteger(rounds) || rounds < 1 || rounds > 100000 ||
      !Number.isSafeInteger(bytes) || bytes < 64 || bytes > 1048576) throw Error("invalid rounds or result bytes");
  const probe = resultProbe(), refs: WeakRef<LocalReadOutput>[] = [];
  const run = (i: number) => {
    const text = Buffer.alloc(bytes, String(i) + "/").toString();
    const step = probe.begin("tool-" + i, text);
    refs.push(step.ref);
    assert(step.hook() === text);
    if (i % 2) assert(step.mirror() === text);
    assert(step.live() === text);
    if (!(i % 2)) assert(step.mirror() === text);
    step.finish();
  };
  const sample = async () => {
    for (let n = 0; n < 3; n++) {
      await Bun.sleep(1);
      Bun.gc(true);
    }
    const retained = refs.filter(ref => ref.deref()).length;
    assert(probe.idle());
    const { rss, heapUsed } = process.memoryUsage();
    console.log(JSON.stringify({ completed: refs.length, bytes, retained, rss, heapUsed }));
    return retained;
  };
  for (let i = 1; i <= rounds; i++) {
    run(i);
    if (i % 128 === 0 && i < rounds) await sample();
  }
  if (await sample()) process.exitCode = 1;
}
