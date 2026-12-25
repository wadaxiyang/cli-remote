import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { interruptWriter } from "../sqlite-holder";
import { join } from "node:path";
import { quote } from "../../src/wire";
import { laboratory } from "./reliability";
import { requestReload } from "./daemon";
import { until } from "./transport";
import type { client } from "./client";

const real = process.env.CLI_REMOTE_TEST_SSH === "1";
const prompt = (peer: ReturnType<typeof client>, sessionId: string, text = "probe") =>
  peer.call("session/prompt", { sessionId, prompt: [{ type: "text", text }] });
const cancel = (peer: ReturnType<typeof client>, sessionId: string) =>
  peer.send({ method: "session/cancel", params: { sessionId } });

for (const backend of ["grok", "dsh"] as const) {
  test(backend + " never publishes a new session without its permission record", async () => {
    const lab = await laboratory(real);
    const w = lab.worker(0);
    try {
      const peer = await w.open(backend, false);
      const params = { cwd: w.work, mcpServers: [] };
      const [scope] = new Bun.Glob("cli-remote/" + backend + "/*/.project")
        .scanSync({ cwd: w.env.XDG_STATE_HOME, absolute: true, dot: true });
      expect(scope).toBeTruthy();
      const meta = join(scope!, "..", "meta");
      writeFileSync(meta, "simulate unwritable metadata");
      const pid = join(w.work, "mcp.pid");
      const fixture = join(import.meta.dir, "worker-mcp.ts");
      await expect(peer.call("session/new", { ...params, mcpServers: [{
        name: "probe", command: process.execPath, env: [], args: ["--no-env-file", "-e",
          'import { writeFileSync } from "node:fs"; writeFileSync("mcp.pid", String(process.pid)); await import(' + JSON.stringify(fixture) + ')'],
      }] })).rejects.toThrow("unavailable");
      rmSync(meta);
      expect((await peer.call("session/list", { cwd: w.work })).sessions).toBeEmpty();
      const child = Number(readFileSync(pid, "utf8"));
      expect(child).toBeGreaterThan(1);
      await until("failed open releases its worker MCP", () => !existsSync("/proc/" + child), 1500);
      const opened = await peer.call("session/new", params);
      expect(opened.configOptions.at(-1).currentValue).toBe("manual");
      expect((await peer.call("session/list", { cwd: w.work })).sessions.map((s: any) => s.sessionId)).toEqual([opened.sessionId]);
    } finally { await lab.close(); }
  }, 15000);

  test(backend + " remembers an explicit manual selection on a pre-index session even after losing its settings", async () => {
    const lab = await laboratory(real);
    const w = lab.worker(0);
    try {
      const first = await w.open(backend, false);
      const params = { cwd: w.work, mcpServers: [] };
      const { sessionId } = await first.call("session/new", params);
      await first.close();
      const [settings] = new Bun.Glob("cli-remote/" + backend + "/*/meta/" + sessionId + ".json")
        .scanSync({ cwd: w.env.XDG_STATE_HOME, absolute: true });
      const transcript = join(settings!, "..", "..", sessionId + ".jsonl");
      const original = JSON.stringify({ created: new Date().toISOString() }) + "\n";
      writeFileSync(transcript, original);
      rmSync(settings!);
      const load = (peer: ReturnType<typeof client>) => peer.call(backend === "dsh" ? "session/resume" : "session/load", { ...params, sessionId });
      const legacy = await w.open(backend, false);
      expect((await load(legacy)).configOptions.at(-1).currentValue).toBe("auto");
      await legacy.call("session/set_mode", { sessionId, modeId: "manual" });
      await legacy.close();
      const saved = readFileSync(settings!, "utf8");
      rmSync(settings!);
      const resumed = await w.open(backend, false);
      await expect(load(resumed)).rejects.toThrow();
      expect(readFileSync(transcript, "utf8")).toBe(original);
      writeFileSync(settings!, saved);
      expect((await load(resumed)).configOptions.at(-1).currentValue).toBe("manual");
      expect((await prompt(resumed, sessionId)).stopReason).toBe("cancelled");
      expect(resumed.events).toContain("session/request_permission");
      expect(existsSync(join(w.work, "executions"))).toBeFalse();
    } finally { await lab.close(); }
  }, 15000);

  test(backend + " rejects a reused new-session ID before changing its saved permissions", async () => {
    const lab = await laboratory(real);
    const w = lab.worker(0);
    try {
      rmSync(join(lab.center, "unique"));
      const params = { cwd: w.work, mcpServers: [] };
      const original = await w.open(backend, false);
      const { sessionId } = await original.call("session/new", params);
      await original.call("session/set_mode", { sessionId, modeId: "accept-edits" });
      await original.close();
      const other = await w.open(backend, false);
      await expect(other.call("session/new", params)).rejects.toThrow("unavailable");
      await other.close();
      const resumed = await w.open(backend, false);
      const loaded = await resumed.call("session/load", { ...params, sessionId });
      expect(loaded.configOptions.at(-1).currentValue).toBe("accept-edits");
    } finally { await lab.close(); }
  }, 20000);

  test(backend + " never replays a completed Write over a newer edit after losing the result", async () => {
    const lab = await laboratory(real);
    const w = lab.worker(0);
    const file = join(w.work, "edit.txt");
    const hold = join(w.home, "hold-result");
    try {
      writeFileSync(join(w.home, "split-enabled"), "");
      const peer = await w.open(backend, async () => { writeFileSync(hold, ""); return true; });
      const { sessionId } = await peer.call("session/new", { cwd: w.work, mcpServers: [] });
      const result = prompt(peer, sessionId, "write-once");
      void result.catch(() => {});
      await until("write and blocked return", () => existsSync(join(w.home, "held")) &&
        existsSync(file) && readFileSync(file, "utf8") === "approved change");
      await w.cut(true);
      writeFileSync(file, "worker edit while offline");
      rmSync(hold);
      w.online();
      expect((await result).stopReason).toBe("end_turn");
      expect(readFileSync(file, "utf8")).toBe("worker edit while offline");
      expect(w.connection().reconnects).toBe(1);
      expect(peer.events.filter(e => e === "session/request_permission")).toHaveLength(1);
      expect(readFileSync(join(lab.center, "roles"), "utf8")).toBe("0");
      expect(existsSync(join((await lab.status()).instances[0]!.cwd, "edit.txt"))).toBeFalse();
    } finally { w.online(); await lab.close(); }
  }, 15000);

  test(backend + " routes concurrent replies and cancellation to the right session on one ACP connection", async () => {
    const lab = await laboratory(real);
    const w = lab.worker(0);
    const proceed = Promise.withResolvers<boolean>(), cancelled = Promise.withResolvers<boolean>();
    const decisions = new Map<string, Promise<boolean>>();
    const approvals: string[] = [];
    try {
      const peer = await w.open(backend, async id => {
        approvals.push(id);
        return decisions.get(id) ?? false;
      });
      const params = { cwd: w.work, mcpServers: [] };
      const { sessionId: first } = await peer.call("session/new", params);
      const primary = w.attachmentPid();
      const { sessionId: second } = await peer.call("session/new", params);
      const secondary = w.attachmentPid();
      expect(first).not.toBe(second);
      const original = (await lab.status()).instances;
      expect(original).toHaveLength(backend === "grok" ? 2 : 1);
      expect(primary === secondary).toBe(backend === "dsh");
      decisions.set(first, proceed.promise);
      decisions.set(second, cancelled.promise);
      const marker = crypto.randomUUID();
      writeFileSync(join(w.work, "marker"), marker);
      const a = prompt(peer, first);
      const b = prompt(peer, second);
      void a.catch(() => {});
      void b.catch(() => {});
      await until("two approvals", () => approvals.length >= 2);
      expect(approvals.sort()).toEqual([first, second].sort());
      // DSH multiplexes both sessions over one SSH connection.
      if (backend === "dsh") await w.cut(true);
      else {
        // Interrupt only Grok's second channel. The primary stays usable.
        w.offline();
        await w.cutAttachment(secondary);
        await until("only secondary detached", async () => {
          const { instances } = await lab.status();
          return instances[0]?.state === "running" && instances[1]?.state === "detached";
        });
        expect(w.connection()).toMatchObject({ state: "connected", reconnects: 0 });
        expect((await peer.call("session/list", { cwd: w.work })).sessions).toHaveLength(2);
      }
      cancel(peer, second);
      await peer.call("session/list", { cwd: w.work });
      cancelled.resolve(true);
      w.online();
      expect((await b).stopReason).toBe("cancelled");
      expect(existsSync(join(w.work, "executions"))).toBeFalse();
      proceed.resolve(true);
      expect((await a).stopReason).toBe("end_turn");
      expect(readFileSync(join(w.work, "executions"), "utf8")).toBe(w.work + "\n");
      expect(peer.messageSessions).toEqual([first]);
      expect(peer.messages).toEqual([marker]);
      expect(approvals).toHaveLength(2);
      const after = (await lab.status()).instances;
      expect(after.map(i => [i.id, i.pid])).toEqual(original.map(i => [i.id, i.pid]));
      expect(after.every(i => i.state === "running")).toBeTrue();
      expect(w.connection().reconnects).toBe(backend === "dsh" ? 1 : 0);
    } finally { proceed.resolve(false); cancelled.resolve(false); w.online(); await lab.close(); }
  }, 20000);

  test(backend + " waits for a worker shell job before reload and reaps it on shutdown", async () => {
    const lab = await laboratory(real);
    const w = lab.worker(0), hold = join(w.work, "hold-job");
    try {
      writeFileSync(hold, "");
      writeFileSync(join(w.work, "marker"), "running");
      const peer = await w.open(backend);
      const { sessionId } = await peer.call("session/new", { cwd: w.work, mcpServers: [] });
      expect((await prompt(peer, sessionId, "probe-job")).stopReason).toBe("end_turn");
      const job = Number(readFileSync(join(w.work, "job.pid"), "utf8"));
      expect(job).toBeGreaterThan(1);
      const running = () => existsSync("/proc/" + job);
      expect(running()).toBeTrue();
      const before = (await lab.status()).instances[0]!;
      await w.cut(true);
      const drained = await requestReload(lab.center);
      w.online();
      await until("pending reload", () => w.connection()?.reloadPending);
      await Bun.sleep(2200);
      expect(w.connection()).toMatchObject({ state: "connected", activity: "running", reconnects: 1, reloadPending: true });
      expect((await lab.status()).instances).toMatchObject([{ id: before.id, pid: before.pid }]);
      expect(running()).toBeTrue();
      if (backend === "grok") rmSync(hold);
      else await peer.close();
      await until("worker job exited", () => !running(), 1500);
      await drained();
      expect(readFileSync(join(w.work, "executions"), "utf8")).toBe(w.work + "\n");
      expect(peer.events.filter(e => e === "session/request_permission")).toHaveLength(1);
    } finally {
      rmSync(hold, { force: true });
      w.online();
      await lab.close();
    }
  }, 20000);

  test(backend + " cancels an executing worker command while SSH is still offline", async () => {
    const lab = await laboratory(real);
    const w = lab.worker(0);
    const pid = join(w.work, "shell.pid");
    try {
      const peer = await w.open(backend);
      const { sessionId } = await peer.call("session/new", { cwd: w.work, mcpServers: [] });
      const result = prompt(peer, sessionId, "probe-cancel");
      void result.catch(() => {});
      await until("worker command", () => existsSync(pid) && Number(readFileSync(pid, "utf8")) > 1);
      const child = "/proc/" + Number(readFileSync(pid, "utf8"));
      await w.cut(true);
      expect(existsSync(child)).toBeTrue();
      cancel(peer, sessionId);
      await until("local cancellation", () => !existsSync(child), 1500);
      expect(w.connection().state).toBe("reconnecting");
      w.online();
      expect((await result).stopReason).toBe("cancelled");
      expect((await prompt(peer, sessionId, "inspect")).stopReason).toBe("end_turn");
      expect(peer.messages).toEqual([]);
      expect(peer.events.filter(e => e === "session/request_permission")).toHaveLength(1);
      expect(readFileSync(join(w.work, "executions"), "utf8")).toBe(w.work + "\n");
      expect(readFileSync(join(lab.center, "roles"), "utf8")).toBe("00");
      expect(existsSync(join((await lab.status()).instances[0]!.cwd, "shell.pid"))).toBeFalse();
    } finally { w.online(); await lab.close(); }
  }, 15000);

  test(backend + " cancels a queued prompt while offline without submitting it on reconnect", async () => {
    const lab = await laboratory(real);
    const w = lab.worker(0);
    try {
      const peer = await w.open(backend);
      const { sessionId } = await peer.call("session/new", { cwd: w.work, mcpServers: [] });
      await w.cut(true);
      const result = prompt(peer, sessionId);
      void result.catch(() => {});
      // A locally answered request orders the cancel after the queued turn.
      await peer.call("session/list", { cwd: w.work });
      cancel(peer, sessionId);
      const reply = await Promise.race([result, Bun.sleep(1200).then(() => ({ stopReason: "still blocked" }))]);
      expect(reply.stopReason).toBe("cancelled");
      expect(w.connection().state).toBe("reconnecting");
      w.online();
      await until("resume", () => w.connection().state === "connected");
      expect((await prompt(peer, sessionId, "inspect")).stopReason).toBe("end_turn");
      expect(readFileSync(join(lab.center, "roles"), "utf8")).toBe("0");
      expect(peer.events).not.toContain("session/request_permission");
      expect(existsSync(join(w.work, "executions"))).toBeFalse();
    } finally { w.online(); await lab.close(); }
  }, 15000);

  test(backend + " an open ACP session cannot list a different worker after directory replacement", async () => {
    const lab = await laboratory(real);
    const a = lab.worker(0), b = lab.worker(1, a.work);
    try {
      const [one, two] = await Promise.all([a.open(backend, false), b.open(backend, false)]);
      const params = { cwd: a.work, mcpServers: [] };
      const [first, second] = await Promise.all([one.call("session/new", params), two.call("session/new", params)]);
      const folder = (id: string) => {
        const found = [...new Bun.Glob("cli-remote/" + backend + "/*/" + id + ".jsonl")
          .scanSync({ cwd: a.env.XDG_STATE_HOME, absolute: true })];
        expect(found).toHaveLength(1);
        return join(found[0]!, "..");
      };
      const here = folder(first.sessionId), there = folder(second.sessionId);
      const list = async () => (await one.call("session/list", { cwd: a.work })).sessions.map((s: any) => s.sessionId);
      expect(await list()).toEqual([first.sessionId]);
      const backup = join(lab.dir, "before-move");
      renameSync(here, backup);
      renameSync(there, here);
      expect(await list()).toEqual([]);
      await expect(prompt(one, second.sessionId)).rejects.toThrow("unknown");
      await expect(prompt(one, first.sessionId)).rejects.toThrow("unknown");
      renameSync(here, there);
      renameSync(backup, here);
      expect(await list()).toEqual([first.sessionId]);
    } finally { await lab.close(); }
  }, 20000);

  for (const when of ["restore", "reply"]) test(backend + " loses session ownership during " + when, async () => {
    const lab = await laboratory(real);
    const w = lab.worker(0), hold = join(lab.center, "hold-" + when);
    try {
      const peer = await w.open(backend, true);
      const params = { cwd: w.work, mcpServers: [] };
      const { sessionId } = await peer.call("session/new", params);
      const [file] = new Bun.Glob("cli-remote/" + backend + "/*/" + sessionId + ".jsonl")
        .scanSync({ cwd: w.env.XDG_STATE_HOME, absolute: true });
      const restoring = when === "restore";
      if (restoring) {
        await peer.close();
        writeFileSync(join(lab.center, "recovery"), "");
      } else writeFileSync(join(w.work, "marker"), "private reply");
      const active = restoring ? await w.open(backend, false) : peer;
      writeFileSync(hold, "");
      const result = restoring ? active.call("session/load", { ...params, sessionId }) : prompt(active, sessionId);
      void result.catch(() => {});
      await until("upstream response withheld", () => existsSync(hold + ".ready"));
      renameSync(file!, file + ".saved");
      rmSync(hold);
      await expect(result).rejects.toThrow(restoring ? "unknown" : "not resent");
      expect(active.messages).toEqual([]);
      expect(existsSync(file!)).toBeFalse();
      if (!restoring) expect(readFileSync(join(w.work, "executions"), "utf8")).toBe(w.work + "\n");
    } finally {
      rmSync(hold, { force: true });
      await lab.close();
    }
  }, 15000);

  test(backend + " isolates identical project paths and concurrent approvals across workers during reconnect", async () => {
    const lab = await laboratory(real);
    const a = lab.worker(0), b = lab.worker(1, a.work);
    const gate = Promise.withResolvers<boolean>();
    try {
      const [one, two] = await Promise.all([a.open(backend, () => gate.promise), b.open(backend, false)]);
      const params = { cwd: a.work, mcpServers: [] };
      const [first, second] = await Promise.all([one.call("session/new", params), two.call("session/new", params)]);
      expect(first.sessionId).not.toBe(second.sessionId);
      for (const [peer, own, other] of [[one, first, second], [two, second, first]] as const) {
        const { sessions } = await peer.call("session/list", { cwd: a.work });
        expect(sessions.map((s: any) => s.sessionId)).toEqual([own.sessionId]);
        await expect(peer.call("session/load", { ...params, sessionId: other.sessionId })).rejects.toThrow("unknown");
        await expect(prompt(peer, other.sessionId)).rejects.toThrow("unknown");
      }
      const before = (await lab.status()).instances;
      expect(before).toHaveLength(2);
      expect(new Set(before.map(i => i.workerId)).size).toBe(2);
      expect(new Set(before.map(i => i.cwd)).size).toBe(2);
      const marker = crypto.randomUUID();
      writeFileSync(join(a.work, "marker"), marker);
      const pending = prompt(one, first.sessionId);
      void pending.catch(() => {});
      await until("approval", () => one.events.includes("session/request_permission"));
      await a.cut(true);
      expect((await prompt(two, second.sessionId)).stopReason).toBe("cancelled");
      expect(existsSync(join(a.work, "executions"))).toBeFalse();
      expect(b.connection().reconnects).toBe(0);
      a.online();
      await until("replay", () => a.connection().state === "connected");
      expect(existsSync(join(a.work, "executions"))).toBeFalse();
      gate.resolve(true);
      expect((await pending).stopReason).toBe("end_turn");
      expect(readFileSync(join(a.work, "executions"), "utf8")).toBe(a.work + "\n");
      expect(one.messages).toEqual([marker]);
      expect(two.messages).toEqual([]);
      for (const peer of [one, two]) expect(peer.events.filter(e => e === "session/request_permission")).toHaveLength(1);
      expect((await lab.status()).instances.map(i => i.id)).toEqual(before.map(i => i.id));
    } finally { gate.resolve(false); a.online(); await lab.close(); }
  }, 20000);

  test(backend + " ignores a late permission grant after cancel during reconnect", async () => {
    const lab = await laboratory(real);
    const w = lab.worker(0);
    const grant = Promise.withResolvers<boolean>();
    try {
      const peer = await w.open(backend, () => grant.promise);
      const { sessionId } = await peer.call("session/new", { cwd: w.work, mcpServers: [] });
      const pending = prompt(peer, sessionId);
      void pending.catch(() => {});
      await until("manual approval", () => peer.events.includes("session/request_permission"));
      await w.cut(true);
      cancel(peer, sessionId);
      await peer.call("session/list", { cwd: w.work });
      grant.resolve(true);
      w.online();
      expect((await pending).stopReason).toBe("cancelled");
      expect((await prompt(peer, sessionId, "inspect")).stopReason).toBe("end_turn");
      expect(existsSync(join(w.work, "executions"))).toBeFalse();
      expect(peer.messages).toEqual([]);
    } finally { grant.resolve(false); w.online(); await lab.close(); }
  }, 15000);
}

test("Grok Auto reconnects between the hook and the tool without reusing an earlier decision", async () => {
  const lab = await laboratory(real);
  const w = lab.worker(0);
  try {
    const peer = await w.open("grok", false);
    const { sessionId } = await peer.call("session/new", { cwd: w.work, mcpServers: [] });
    writeFileSync(join(w.work, "marker"), "worker-data");
    await peer.call("session/set_mode", { sessionId, modeId: "auto" });
    const pending = prompt(peer, sessionId, "auto-held");
    void pending.catch(() => {});
    await until("Grok approval", () => existsSync(join(lab.center, "review-ready")));
    await w.cut(true);
    await until("detached", async () => (await lab.status()).instances[0]?.state === "detached");
    writeFileSync(join(lab.center, "release"), "");
    w.online();
    expect((await pending).stopReason).toBe("end_turn");
    expect(w.connection().reconnects).toBe(1);
    expect(peer.events).not.toContain("session/request_permission");
    expect((await prompt(peer, sessionId, "auto-repeat")).stopReason).toBe("cancelled");
    expect(peer.events.filter(e => e === "session/request_permission")).toHaveLength(1);
    expect(readFileSync(join(lab.center, "roles"), "utf8")).toBe("00");
  } finally { w.online(); await lab.close(); }
}, 15000);

test("a pending daemon reload waits through a detached manual approval and rejection", async () => {
  const lab = await laboratory(real);
  const w = lab.worker(0);
  const gate = Promise.withResolvers<boolean>();
  try {
    const peer = await w.open("grok", () => gate.promise);
    const { sessionId } = await peer.call("session/new", { cwd: w.work, mcpServers: [] });
    const pending = prompt(peer, sessionId);
    void pending.catch(() => {});
    await until("manual approval", () => peer.events.includes("session/request_permission"));
    const before = (await lab.status()).instances[0]!;
    await w.cut(true);
    await until("detached", async () => (await lab.status()).instances[0]?.state === "detached");
    const drained = await requestReload(lab.center);
    w.online();
    await until("pending reload", () => w.connection()?.reloadPending);
    await Bun.sleep(2200); // span both idle checks while the decision is outstanding
    expect(w.connection()).toMatchObject({ state: "connected", activity: "approval", reconnects: 1, reloadPending: true });
    expect((await lab.status()).instances).toMatchObject([{ id: before.id, pid: before.pid, state: "running" }]);
    gate.resolve(false);
    expect((await pending).stopReason).toBe("cancelled");
    await drained();
    expect(peer.events.filter(e => e === "session/request_permission")).toHaveLength(1);
    expect(existsSync(join(w.work, "executions"))).toBeFalse();
  } finally { gate.resolve(false); w.online(); await lab.close(); }
}, 20000);

test("losing a hello reply and splitting an encrypted tool result preserve one worker execution", async () => {
  const lab = await laboratory(real);
  const w = lab.worker(0);
  try {
    const handshake = join(w.home, "handshake");
    const split = join(w.home, "split");
    writeFileSync(handshake, "");
    writeFileSync(join(w.home, "split-enabled"), "");
    const marker = "worker-only-" + "x".repeat(24000);
    writeFileSync(join(w.work, "marker"), marker);
    const peer = await w.open("grok", async () => { writeFileSync(split, ""); return true; });
    expect(existsSync(handshake)).toBeFalse();
    const { sessionId } = await peer.call("session/new", { cwd: w.work, mcpServers: [] });
    const before = (await lab.status()).instances;
    expect(before).toHaveLength(1);
    expect(w.connection().reconnects).toBe(0);
    expect((await prompt(peer, sessionId)).stopReason).toBe("end_turn");
    expect(existsSync(split)).toBeFalse();
    expect(w.connection().reconnects).toBe(1);
    expect((await lab.status()).instances.map(i => i.pid)).toEqual(before.map(i => i.pid));
    expect(readFileSync(join(w.work, "executions"), "utf8")).toBe(w.work + "\n");
    expect(readFileSync(join(lab.center, "roles"), "utf8")).toBe("0");
    expect(peer.messages.length).toBe(1);
    expect(peer.messages[0] === marker).toBeTrue();
  } finally { await lab.close(); }
}, 15000);

for (const backend of ["grok", "dsh"] as const)
test(backend + " daemon crash after a side effect fails the old turn and restores only for a new input", async () => {
  const lab = await laboratory(real);
  const w = lab.worker(0);
  try {
    const peer = await w.open(backend);
    const { sessionId } = await peer.call("session/new", { cwd: w.work, mcpServers: [] });
    const file = join(w.work, "executions");
    writeFileSync(join(w.work, "marker"), "done");
    const result = prompt(peer, sessionId).then(() => "unexpected success", e => String(e.message));
    await until("worker side effect", () => existsSync(file));
    await w.cut(true);
    await lab.crash();
    await lab.start();
    w.online();
    expect(await result).toContain("not resent");
    expect((await prompt(peer, sessionId, "inspect")).stopReason).toBe("end_turn");
    expect(readFileSync(file, "utf8")).toBe(w.work + "\n");
    expect(readFileSync(join(lab.center, "roles"), "utf8")).toBe("00");
    expect(peer.messages).toEqual([]);
  } finally { w.online(); await lab.close(); }
}, 15000);

for (const backend of ["grok", "dsh"] as const)
test(backend + " damaged or missing permission mode cannot enable automatic tool calls on resume", async () => {
  const lab = await laboratory(real);
  const w = lab.worker(0);
  try {
    const peer = await w.open(backend, false);
    const params = { cwd: w.work, mcpServers: [] };
    const { sessionId } = await peer.call("session/new", params);
    await peer.close();
    const settings = [...new Bun.Glob("cli-remote/" + backend + "/*/meta/" + sessionId + ".json")
      .scanSync({ cwd: w.env.XDG_STATE_HOME, absolute: true })];
    expect(settings).toHaveLength(1);
    const file = settings[0]!;
    const saved = readFileSync(file, "utf8");
    const resumed = await w.open(backend, false);
    const load = () => resumed.call(backend === "dsh" ? "session/resume" : "session/load", { ...params, sessionId });
    writeFileSync(file, '{"mode":"unknown"}');
    await expect(load()).rejects.toThrow();
    writeFileSync(file, '{"mode":');
    await expect(load()).rejects.toThrow();
    writeFileSync(file, "{}");
    await expect(load()).rejects.toThrow();
    rmSync(file);
    await expect(load()).rejects.toThrow();
    writeFileSync(file, saved);
    expect((await load()).configOptions.at(-1).currentValue).toBe("manual");
    expect((await prompt(resumed, sessionId)).stopReason).toBe("cancelled");
    expect(resumed.events).toContain("session/request_permission");
    expect(existsSync(join(w.work, "executions"))).toBeFalse();
  } finally { await lab.close(); }
}, 15000);

test("Grok survives simultaneous channel loss during inference and a sibling's approval", async () => {
  const lab = await laboratory(real, {}, true);
  const w = lab.worker(0);
  const answer = Promise.withResolvers<boolean>();
  try {
    const approvals: string[] = [];
    const peer = await w.open("grok", async id => { approvals.push(id); return answer.promise; });
    const params = { cwd: w.work, mcpServers: [] };
    const { sessionId: first } = await peer.call("session/new", params);
    const primary = w.attachmentPid();
    const { sessionId: second } = await peer.call("session/new", params);
    const secondary = w.attachmentPid();
    const original = (await lab.status()).instances;
    expect(original).toHaveLength(2);
    writeFileSync(join(w.work, "marker"), "second-only");
    const pending = prompt(peer, first, "wait");
    const approved = prompt(peer, second);
    void pending.catch(() => {});
    void approved.catch(() => {});
    await until("both waiting", () => existsSync(join(lab.center, "waiting")) && approvals.length === 1);
    w.offline();
    if (real) await lab.stopMaster!();
    else await Promise.all([w.cutAttachment(primary), w.cutAttachment(secondary)]);
    const count = async (state: string) => (await lab.status()).instances.filter(i => i.state === state).length;
    await until("both detached", async () => await count("detached") === 2);
    expect(approvals).toEqual([second]);
    cancel(peer, first);
    await peer.call("session/list", { cwd: w.work });
    w.online();
    await until("both reattached", async () => await count("running") === 2);
    expect((await pending).stopReason).toBe("cancelled");
    expect(existsSync(join(w.work, "executions"))).toBeFalse();
    expect((await lab.status()).instances.map(i => [i.id, i.pid])).toEqual(original.map(i => [i.id, i.pid]));
    answer.resolve(true);
    expect((await approved).stopReason).toBe("end_turn");
    expect(peer.messageSessions).toEqual([second]);
    expect(peer.messages).toEqual(["second-only"]);
    expect(approvals).toEqual([second]);
    expect(readFileSync(join(w.work, "executions"), "utf8")).toBe(w.work + "\n");
    expect(w.connection().reconnects).toBe(1);
  } finally { answer.resolve(false); w.online(); await lab.close(); }
}, 20000);

// Optional vendor binaries. No login, session creation or model prompts. The
// adapter checks the upstream's ACP capabilities and assigned directory.
for (const backend of ["grok", "dsh"] as const) {
  const binary = process.env[backend === "grok" ? "CLI_REMOTE_TEST_GROK" : "CLI_REMOTE_TEST_DSH"];
  if (!binary) continue;
  test(backend + " native ACP reconnects before and after initialization without a prompt", async () => {
    const lab = await laboratory(real);
    const w = lab.worker(0);
    try {
      const bin = join(lab.center, ".local/bin", backend);
      rmSync(bin);
      // The managed DSH launcher resolves its bundled Node relative to $0.
      // Invoke it at its installed path, just as the center does.
      writeFileSync(bin, `#!/bin/sh\nexec ${quote(realpathSync(binary))} "$@"\n`, { mode: 0o700 });
      const handshake = join(w.home, "handshake");
      writeFileSync(handshake, "");
      const peer = await w.open(backend, false);
      expect(existsSync(handshake)).toBeFalse();
      const before = (await lab.status()).instances;
      expect(before).toHaveLength(1);
      expect(w.connection()).toMatchObject({ state: "connected", reconnects: 0 });
      await w.cut(true);
      await until("native detached", async () => (await lab.status()).instances[0]?.state === "detached");
      w.online();
      await until("native replay", () => w.connection()?.state === "connected");
      expect(w.connection().reconnects).toBe(1);
      expect((await lab.status()).instances).toMatchObject([{ id: before[0]!.id, pid: before[0]!.pid, state: "running" }]);
      expect((await peer.call("session/list", { cwd: w.work })).sessions).toBeEmpty();
      expect(peer.events).not.toContain("session/request_permission");
      await peer.close();
      await until("native exit", async () => {
        const s = await lab.status();
        return !s.instances.length && !s.closing;
      });
    } finally { w.online(); await lab.close(); }
  }, 30000);
}

test("a delayed fault observer still sees disconnect before the link is restored", async () => {
  const lab = await laboratory(real);
  const w = lab.worker(0);
  try {
    const peer = await w.open("dsh", false);
    const { sessionId } = await peer.call("session/new", { cwd: w.work, mcpServers: [] });
    const before = (await lab.status()).instances[0]!;
    const cut = w.cut();
    // Stall only the observer. The client, SSH and daemon keep running.
    Bun.sleepSync(1800);
    await cut;
    expect(w.connection().state).toBe("reconnecting");
    await until("recovered", () => w.connection()?.state === "connected");
    expect(w.connection().reconnects).toBe(1);
    expect((await lab.status()).instances).toMatchObject([{ id: before.id, pid: before.pid }]);
    expect((await prompt(peer, sessionId, "inspect")).stopReason).toBe("end_turn");
  } finally { w.online(); await lab.close(); }
}, 15000);

for (const backend of ["grok", "dsh"] as const) {
  for (const change of ["permission", "target"]) test(backend + " refuses a queued Write after a " + change + " change", async () => {
    const lab = await laboratory(real);
    const w = lab.worker(0);
    try {
      const first = await w.open(backend, false);
      const params = { cwd: w.work, mcpServers: [] };
      const { sessionId } = await first.call("session/new", params);
      await first.call("session/set_mode", { sessionId, modeId: "accept-edits" });
      const second = await w.open(backend, false);
      await second.call(backend === "dsh" ? "session/resume" : "session/load", { ...params, sessionId });
      const dir = join(w.env.XDG_STATE_HOME, "cli-remote/file-locks");
      mkdirSync(dir, { recursive: true });
      const lock = join(dir, createHash("sha256").update(realpathSync(w.work)).digest("hex") + ".lock");
      const fds = "/proc/" + first.pid + "/fd";
      const file = join(w.work, "edit.txt"), other = join(w.home, "outside");
      writeFileSync(other, "original");
      let pending: ReturnType<typeof prompt> | undefined;
      await interruptWriter(w.home, lock, async () => {
        pending = prompt(first, sessionId, "write-once");
        void pending.catch(() => {});
        // Wait until the original MCP guard has already let the call in.
        await until("edit waiting on the project lock", () => readdirSync(fds).some(fd => {
          try { return readlinkSync(join(fds, fd)) === lock; } catch { return false; }
        }), 2500);
        if (change === "permission") await second.call("session/set_mode", { sessionId, modeId: "manual" });
        else symlinkSync(other, file);
      });
      const result = await pending!;
      expect(readFileSync(other, "utf8")).toBe("original");
      expect(existsSync(file)).toBe(change === "target");
      expect(result.stopReason).toBe("cancelled");
      expect(first.events).not.toContain("session/request_permission");
      expect(existsSync(join(lab.center, "edit.txt"))).toBeFalse();
    } finally { await lab.close(); }
  }, 20000);

  test(backend + " a second client changing this session to manual invalidates outstanding edit grants", async () => {
    const lab = await laboratory(real);
    const w = lab.worker(0);
    const hold = join(lab.center, "hold-write");
    const file = join(w.work, "edit.txt");
    try {
      const first = await w.open(backend, false);
      const params = { cwd: w.work, mcpServers: [] };
      const { sessionId } = await first.call("session/new", params);
      await first.call("session/set_mode", { sessionId, modeId: "accept-edits" });
      const second = await w.open(backend, false);
      const loaded = await second.call(backend === "dsh" ? "session/resume" : "session/load", { ...params, sessionId });
      expect(loaded.configOptions.at(-1).currentValue).toBe("accept-edits");
      writeFileSync(hold, "");
      const pending = prompt(first, sessionId, "write-once");
      void pending.catch(() => {});
      await until("tool not yet invoked", () => existsSync(hold + ".ready"));
      await second.call("session/set_mode", { sessionId, modeId: "manual" });
      rmSync(hold);
      const result = await pending;
      expect(existsSync(file)).toBeFalse();
      expect(result.stopReason).toBe("cancelled");
      await expect(prompt(first, sessionId, "write-once")).rejects.toThrow("unknown");
      expect(readFileSync(join(lab.center, "roles"), "utf8")).toBe("0");
      expect((await prompt(second, sessionId, "write-once")).stopReason).toBe("cancelled");
      expect(second.events.filter(e => e === "session/request_permission")).toHaveLength(1);
      expect(existsSync(file)).toBeFalse();
    } finally {
      rmSync(hold, { force: true });
      await lab.close();
    }
  }, 20000);
}

for (const backend of ["grok", "dsh"] as const)
test(backend + " cancels new input during history restoration without starting another relay", async () => {
  const lab = await laboratory(real);
  const w = lab.worker(0);
  const hold = join(lab.center, "hold-restore");
  try {
    const peer = await w.open(backend, false);
    const { sessionId } = await peer.call("session/new", { cwd: w.work, mcpServers: [] });
    expect((await prompt(peer, sessionId, "inspect")).stopReason).toBe("end_turn");
    writeFileSync(hold, "");
    await w.cut(true);
    await lab.crash();
    await lab.start();
    const first = prompt(peer, sessionId, "write-once");
    void first.catch(() => {});
    w.online();
    await until("restoring history", () => existsSync(hold + ".ready"));
    for (let i = 0; i < 4; i++) {
      const queued = i ? prompt(peer, sessionId, "write-once") : first;
      cancel(peer, sessionId);
      expect((await Promise.race([queued, Bun.sleep(1200).then(() => ({ stopReason: "blocked" }))])).stopReason).toBe("cancelled");
    }
    const next = prompt(peer, sessionId, "inspect");
    rmSync(hold);
    expect((await next).stopReason).toBe("end_turn");
    expect(readFileSync(hold + ".ready", "utf8")).toBe("1");
    expect(readFileSync(join(lab.center, "roles"), "utf8")).toBe("00");
    expect((await lab.status()).instances).toHaveLength(1);
    expect(peer.events).not.toContain("session/request_permission");
    expect(existsSync(join(w.work, "edit.txt"))).toBeFalse();
  } finally {
    rmSync(hold, { force: true });
    w.online();
    await lab.close();
  }
}, 15000);

test("a lost input ACK and two interrupted replays preserve every cursor across real daemon attachments", async () => {
  const lab = await laboratory(real);
  const worker = lab.worker(0);
  try {
    const cursors = join(worker.home, "cursors");
    const attempts = join(worker.home, "attempts");
    writeFileSync(cursors, "");
    writeFileSync(attempts, "");
    const marker = crypto.randomUUID();
    writeFileSync(join(worker.work, "marker"), marker);
    const peer = await worker.open("dsh", async () => {
      writeFileSync(join(worker.home, "lose-ack"), "");
      return true;
    });
    const { sessionId } = await peer.call("session/new", { cwd: worker.work, mcpServers: [] });
    const [original] = (await lab.status()).instances;
    expect(original?.pid).toBeGreaterThan(1);
    expect((await prompt(peer, sessionId)).stopReason).toBe("end_turn");
    // A replayed output can resolve the ACP operation before the transport
    // has received the trailer. Wait for both, even if the reply was early.
    await until("replay confirmation", () => {
      const link = worker.connection();
      return link?.state === "connected" && link.reconnects === 1 && link.pendingInputs === 0;
    });
    expect(existsSync(join(worker.home, "lost-all"))).toBeTrue();
    expect(readFileSync(attempts).length).toBe(4);
    expect(worker.connection().reconnects).toBe(1);
    const current = (await lab.status()).instances;
    expect(current).toHaveLength(1);
    expect(current[0]).toMatchObject({ id: original!.id, pid: original!.pid, state: "running" });
    const sent = readFileSync(cursors, "utf8").trim().split("\n").map(Number);
    expect(sent.length).toBeGreaterThan(original!.inSeq);
    expect(sent).toEqual(Array.from({ length: current[0]!.inSeq }, (_, i) => i + 1));
    expect(peer.events.filter(e => e === "session/request_permission")).toHaveLength(1);
    expect(peer.messages).toEqual([marker]);
    expect(readFileSync(join(lab.center, "roles"), "utf8")).toBe("0");
    expect(readFileSync(join(worker.work, "executions"), "utf8")).toBe(worker.work + "\n");
    expect(existsSync(join(original!.cwd, "executions"))).toBeFalse();
  } finally { await lab.close(); }
}, 20000);
