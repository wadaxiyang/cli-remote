import { codexConfig, codexStream } from "./codex-stream";
import { expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { codexBinary } from "../../src/distribution/runtime";
import { laboratory } from "./reliability";
import { until } from "./transport";

function installModel(center: string, port: number | undefined) {
  symlinkSync(codexBinary(), join(center, ".local/bin/codex"));
  mkdirSync(join(center, ".codex"));
  writeFileSync(join(center, ".codex/config.toml"), codexConfig(port));
}

test("two Codex workers on an identical project path isolate pending turns and history during a reconnect", async () => {
  const lab = await laboratory(process.env.CLI_REMOTE_TEST_SSH === "1");
  const a = lab.worker(0), b = lab.worker(1, a.work);
  const inputs = [crypto.randomUUID(), crypto.randomUUID()];
  const replies = [crypto.randomUUID(), crypto.randomUUID()];
  const pending = [Promise.withResolvers<void>(), Promise.withResolvers<void>()] as const;
  const received: number[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(req) {
      if (!req.url.endsWith("/responses")) return new Response(null, { status: 404 });
      const { model, input } = await req.json() as any;
      const text = JSON.stringify(input);
      const lane = inputs.findIndex(id => text.includes(id));
      if (lane < 0 || text.includes(inputs[1 - lane]!)) return new Response(null, { status: 400 });
      received.push(lane);
      await pending[lane]!.promise;
      const item = { type: "message", role: "assistant", id: "msg_" + lane,
        content: [{ type: "output_text", text: replies[lane] }] };
      return codexStream(model, item, String(lane));
    },
  });
  try {
    installModel(lab.center, server.port);
    const clients = await Promise.all([a.open("codex", false), b.open("codex", false)]);
    const params = { cwd: a.work, mcpServers: [] };
    const ids = await Promise.all(clients.map(async c => (await c.call("session/new", params)).sessionId));
    expect(ids[0]).not.toBe(ids[1]);
    const original = (await lab.status()).instances;
    expect(original).toHaveLength(2);
    expect(new Set(original.map(i => i.workerId)).size).toBe(2);
    const turns = clients.map((c, i) => c.call("session/prompt", {
      sessionId: ids[i], prompt: [{ type: "text", text: inputs[i] }],
    }));
    for (const turn of turns) void turn.catch(() => {});
    await until("two live model requests", () => received.length === 2);
    // The pinned model provider can send a warning before model output.
    // Verify its content class and attribution separately from the reply.
    const notices = clients.map(c => c.messages.slice());
    for (const notice of notices.flat()) {
      expect(notice).toMatch(/warning.*model/is);
      expect([...inputs, ...replies].some(id => notice.includes(id))).toBeFalse();
    }
    await a.cut(true);
    await until("one detached", async () => (await lab.status()).instances.some(i => i.state === "detached"));
    pending[1].resolve();
    expect((await turns[1]).stopReason).toBe("end_turn");
    expect(b.connection().reconnects).toBe(0);
    expect(clients[0].messages).toEqual(notices[0]);
    expect(clients[1].messages.slice(notices[1]!.length).join("")).toBe(replies[1]);
    const detached = (await lab.status()).instances.find(i => i.state === "detached")!;
    pending[0].resolve();
    await until("reply buffered", async () => (await lab.status()).instances.some(i =>
      i.id === detached.id && i.state === "detached" && i.outSeq > detached.outSeq));
    a.online();
    expect((await turns[0]).stopReason).toBe("end_turn");
    expect(received.sort()).toEqual([0, 1]);
    expect(a.connection().reconnects).toBe(1);
    expect((await lab.status()).instances.map(i => [i.id, i.pid])).toEqual(original.map(i => [i.id, i.pid]));
    for (const [i, peer] of clients.entries()) {
      expect(peer.messages.slice(notices[i]!.length).join("")).toBe(replies[i]);
      expect(new Set(peer.messageSessions)).toEqual(new Set([ids[i]]));
      const { sessions } = await peer.call("session/list", { cwd: a.work });
      expect(sessions.map((s: any) => s.sessionId)).toEqual([ids[i]]);
      await expect(peer.call("session/load", { ...params, sessionId: ids[1 - i] })).rejects.toThrow();
    }
  } finally {
    for (const gate of pending) gate.resolve();
    a.online();
    server.stop(true);
    await lab.close();
  }
}, 30000);

// Only signal the exec-server created under this worker's private TMPDIR.
// Confirm its executable, kernel start time and ancestry immediately before
// the fault. No access to the token, command line or process environment.
function stopFixtureExecutor(home: string, clientPid: number | undefined) {
  const markers = [...new Bun.Glob("cli-remote-exec-*/owner.json").scanSync({ cwd: home, absolute: true })];
  if (markers.length !== 1 || !clientPid) throw Error("missing fixture owner");
  const { pid, parent, start } = JSON.parse(readFileSync(markers[0]!, "utf8"));
  const stat = (id: number) => {
    if (!Number.isSafeInteger(id) || id <= 1) throw Error("invalid fixture PID");
    const raw = readFileSync("/proc/" + id + "/stat", "utf8");
    return raw.slice(raw.lastIndexOf(")") + 2).split(" ");
  };
  let ancestor = parent;
  for (let i = 0; i < 12 && ancestor !== clientPid; i++) ancestor = Number(stat(ancestor)[1]);
  if (ancestor !== clientPid || realpathSync("/proc/" + pid + "/exe") !== realpathSync(codexBinary()))
    throw Error("foreign executor");
  const current = stat(pid);
  if (Number(current[1]) !== parent || !start || current[19] !== start) throw Error("executor ownership changed");
  process.kill(pid, "SIGKILL");
  return dirname(markers[0]!);
}

for (const outcome of ["deny", "allow once", "cancel then answer", "executor exits"] as const) test("Codex manual approval during SSH loss, " + outcome, async () => {
  const lab = await laboratory(process.env.CLI_REMOTE_TEST_SSH === "1");
  const worker = lab.worker(0), requests: string[] = [];
  const decision = Promise.withResolvers<boolean>();
  let calls = 0, checked = false;
  const next = crypto.randomUUID(), marker = crypto.randomUUID();
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(req) {
      if (!req.url.endsWith("/responses")) return new Response(null, { status: 404 });
      const { model, input } = await req.json() as any;
      const id = String(++calls);
      if (outcome === "executor exits" && calls >= 2) {
        if (calls === 2 && JSON.stringify(input).includes(next))
          return codexStream(model, { type: "function_call", name: "exec_command", id: "fc_next", call_id: "read_next",
            arguments: JSON.stringify({ cmd: "pwd -P; cat marker" }) }, id);
        const last = input.at(-1);
        checked = calls === 3 && last?.type === "function_call_output" &&
          String(last.output).includes(worker.work) && String(last.output).includes(marker);
        if (!checked) return new Response(null, { status: 400 });
        return codexStream(model, { type: "message", role: "assistant", id: "msg_next",
          content: [{ type: "output_text", text: "recovered" }] }, id);
      }
      if (calls > 2) return new Response(null, { status: 400 });
      const item = input.at(-1)?.type === "function_call_output"
        ? { type: "message", role: "assistant", id: "msg_" + id, content: [{ type: "output_text", text: "finished" }] }
        : { type: "function_call", name: "exec_command", id: "fc_" + id, call_id: "manual_" + id,
          arguments: JSON.stringify({ cmd: "apply_patch <<'PATCH'\n*** Begin Patch\n*** Add File: manual.txt\n+once\n*** End Patch\nPATCH" }) };
      return codexStream(model, item, id);
    },
  });
  try {
    installModel(lab.center, server.port);
    const peer = await worker.open("codex", id => {
      requests.push(id);
      if (requests.length > 1) return Promise.resolve(false);
      return decision.promise;
    });
    const { sessionId, modes } = await peer.call("session/new", { cwd: worker.work, mcpServers: [] });
    expect(modes.currentModeId).toBe("read-only");
    // Select the manual reviewer explicitly. The initial mode label alone
    // does not guarantee a request to the user for this patch.
    await peer.call("session/set_mode", { sessionId, modeId: "read-only" });
    const [original] = (await lab.status()).instances;
    expect(original?.pid).toBeGreaterThan(1);
    const turn = peer.call("session/prompt", { sessionId, prompt: [{ type: "text", text: "manual" }] });
    let stopped = false;
    void turn.then(() => { stopped = true; }, () => { stopped = true; });
    await until("manual approval", () => requests.length > 0);
    expect(requests).toEqual([sessionId]);
    await worker.cut(true);
    if (outcome === "executor exits") {
      const endpoint = stopFixtureExecutor(worker.home, peer.pid);
      await until("private endpoint removed", () => !existsSync(endpoint));
      decision.resolve(true);
      worker.online();
      await expect(turn).rejects.toThrow();
      await until("old relay released", async () => !(await lab.status()).instances.some(i => i.id === original!.id));
      expect(peer.hasDiagnostic("exec-server exited")).toBeTrue();
      expect(calls).toBe(1);
      writeFileSync(join(worker.work, "marker"), marker);
      const resumed = await peer.call("session/prompt", { sessionId, prompt: [{ type: "text", text: next }] });
      expect(resumed.stopReason).toBe("end_turn");
      expect(checked).toBeTrue();
      expect(calls).toBe(3);
      expect(requests).toEqual([sessionId]);
      for (const dir of [lab.center, original!.cwd, worker.work]) expect(existsSync(join(dir, "manual.txt"))).toBeFalse();
      await peer.close();
      await until("relay released", async () => !(await lab.status()).instances.length);
      expect(new Bun.Glob("cli-remote-exec-*").scanSync({ cwd: worker.home, onlyFiles: false }).next().done).toBeTrue();
      return;
    }
    if (outcome === "cancel then answer")
      peer.send({ method: "session/cancel", params: { sessionId } });
    else decision.resolve(outcome === "allow once");
    await until("queued decision or cancellation", () => stopped || worker.connection()?.pendingInputs > 0);
    expect(worker.connection()?.state).toBe("reconnecting");
    expect(existsSync(join(worker.work, "manual.txt"))).toBeFalse();
    expect(calls).toBe(1);
    if (outcome === "cancel then answer") decision.resolve(true);
    worker.online();
    await until("reattach", () => worker.connection()?.state === "connected");
    const allowed = outcome === "allow once";
    expect((await turn).stopReason).toBe(allowed ? "end_turn" : "cancelled");
    expect(requests).toEqual([sessionId]);
    expect(calls).toBe(allowed ? 2 : 1);
    expect(worker.connection()?.reconnects).toBe(1);
    const current = (await lab.status()).instances;
    expect(current).toHaveLength(1);
    expect(current[0]?.id).toBe(original?.id);
    expect(current[0]?.pid).toBe(original?.pid);
    expect(existsSync(join(lab.center, "manual.txt"))).toBeFalse();
    expect(existsSync(join(original!.cwd, "manual.txt"))).toBeFalse();
    await peer.close();
    const path = join(worker.work, "manual.txt");
    if (allowed) expect(readFileSync(path, "utf8")).toBe("once\n");
    else expect(existsSync(path)).toBeFalse();
  } finally {
    decision.resolve(false);
    worker.online();
    try { await lab.close(); }
    finally { server.stop(true); }
  }
}, 30_000);
