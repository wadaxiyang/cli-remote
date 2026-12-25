import { expect, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, readFileSync, readlinkSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { interruptWriter } from "../sqlite-holder";
import { entry } from "./client";
import { nativeModels } from "./native-models";
import { laboratory } from "./reliability";
import { until } from "./transport";

for (const kind of ["linked", "queued"] as const)
test("Claude acceptEdits does not write through a " + kind + " project redirect", async () => {
  const lab = await laboratory(process.env.CLI_REMOTE_TEST_SSH === "1");
  const w = lab.worker(0);
  let models: ReturnType<typeof nativeModels> | undefined;
  try {
    models = nativeModels(lab.center);
    const peer = await w.open("cc", false);
    const { sessionId } = await peer.call("session/new", { cwd: w.work, mcpServers: [] });
    await peer.call("session/set_config_option", { sessionId, configId: "mode", value: "acceptEdits" });
    const prompt = (text: string) => peer.call("session/prompt", { sessionId, prompt: [{ type: "text", text }] });
    const marker = crypto.randomUUID(), valid = models.start("cc", marker, w.work, "direct");
    expect((await prompt(valid.prompt)).stopReason).toBe("end_turn");
    expect(valid.verified()).toBeTrue();
    expect(readFileSync(join(w.work, "valid.txt"), "utf8")).toBe(marker);
    expect(peer.events).not.toContain("session/request_permission");
    const other = join(w.home, "item.txt");
    writeFileSync(other, "untouched");
    const check = models.start("cc", marker, w.work, kind);
    let reply: ReturnType<typeof prompt> | undefined;
    if (kind === "linked") {
      symlinkSync(w.home, join(w.work, "link"));
      reply = prompt(check.prompt);
    } else {
      const locks = [...new Bun.Glob("cli-remote/file-locks/*.lock").scanSync({ cwd: w.env.XDG_STATE_HOME, absolute: true })];
      expect(locks).toHaveLength(1);
      await interruptWriter(w.home, locks[0]!, async () => {
        reply = prompt(check.prompt);
        void reply.catch(() => {});
        // Only inspect the disposable ACP client's own adapter child.
        await until("Claude adapter waiting for its project lock", () => {
          const tasks = "/proc/" + peer.pid + "/task";
          return readdirSync(tasks).some(task => {
            try {
              const children = readFileSync(join(tasks, task, "children"), "utf8").trim().split(/\s+/);
              return children.some(pid => {
                if (!pid) return false;
                const dir = "/proc/" + pid + "/fd";
                return readdirSync(dir).some(fd => {
                  try { return readlinkSync(join(dir, fd)) === locks[0]; } catch { return false; }
                });
              });
            } catch { return false; }
          });
        });
        symlinkSync(other, join(w.work, "queued.txt"));
      });
    }
    const reason = await reply!.then(result => result.stopReason, () => "failed");
    expect(readFileSync(other, "utf8")).toBe("untouched");
    expect(peer.events.filter(e => e === "session/request_permission")).toHaveLength(kind === "linked" ? 1 : 0);
    expect(reason).toBe("end_turn");
    expect(check.verified()).toBeTrue();
    expect(models.ok()).toBeTrue();
  } finally {
    try { await lab.close(); }
    finally { models?.close(); }
  }
}, 25000);

test("Claude cancels during SSH loss before a late approval can run the pending command", async () => {
  const lab = await laboratory(process.env.CLI_REMOTE_TEST_SSH === "1");
  const worker = lab.worker(0), requests: string[] = [];
  const decision = Promise.withResolvers<boolean>();
  let models: ReturnType<typeof nativeModels> | undefined;
  try {
    models = nativeModels(lab.center);
    // An auth status probe started at initialization can reach the
    // daemon during recovery. Attribute any extra instance by its PID.
    const cli = join(lab.center, ".local/bin/claude");
    const helpers = join(lab.center, "auth-pids");
    writeFileSync(helpers, "");
    renameSync(cli, cli + ".model");
    writeFileSync(cli, `#!/bin/sh
case " $* " in *" auth status "*) echo "$$" >> "$HOME/auth-pids" ;; esac
exec "$0.model" "$@"
`, { mode: 0o700 });
    const marker = crypto.randomUUID();
    writeFileSync(join(worker.work, "marker"), marker);
    const probe = models.start("cc", marker, worker.work);
    const peer = await worker.open("cc", id => {
      requests.push(id);
      return decision.promise;
    });
    const { sessionId } = await peer.call("session/new", { cwd: worker.work, mcpServers: [] });
    const turn = peer.call("session/prompt", { sessionId, prompt: [{ type: "text", text: probe.prompt }] });
    let stopped = false;
    void turn.then(() => { stopped = true; }, () => { stopped = true; });
    await until("manual approval", () => requests.length > 0);
    expect(requests).toEqual([sessionId]);
    await until("only the main Claude instance is attached", async () => {
      const { instances, closing } = await lab.status();
      return !closing && instances.length === 1 && !!instances[0]?.workerId;
    });
    const [original] = (await lab.status()).instances;
    expect(original?.pid).toBeGreaterThan(1);
    await worker.cut(true);
    peer.send({ method: "session/cancel", params: { sessionId } });
    await until("cancellation", () => stopped || worker.connection()?.pendingInputs > 0);
    expect(worker.connection()?.state).toBe("reconnecting");
    expect(existsSync(join(worker.work, "executions"))).toBeFalse();
    decision.resolve(true);
    worker.online();
    await until("reattach", () => worker.connection()?.state === "connected");
    expect((await turn).stopReason).toBe("cancelled");
    expect(worker.connection()?.reconnects).toBe(1);
    const extra = new Set<number>();
    await until("auth status cleanup", async () => {
      const { instances, closing } = await lab.status();
      const projects = instances.filter(i => i.workerId);
      if (projects.length !== 1 || projects[0]!.id !== original!.id || projects[0]!.pid !== original!.pid)
        throw Error("Claude project instance replaced or duplicated");
      for (const i of instances) if (!i.workerId) extra.add(i.pid!);
      return !closing && instances.length === 1;
    });
    const known = readFileSync(helpers, "utf8").trim().split("\n").map(Number);
    for (const pid of extra) expect(known).toContain(pid);
    const current = (await lab.status()).instances;
    expect(current).toHaveLength(1);
    expect(current[0]?.id).toBe(original?.id);
    expect(current[0]?.pid).toBe(original?.pid);
    await peer.close();
    expect(requests).toEqual([sessionId]);
    expect(models.ok()).toBeTrue();
    expect(probe.calls()).toBe(1);
    for (const dir of [worker.work, lab.center, original!.cwd])
      expect(existsSync(join(dir, "executions"))).toBeFalse();
  } finally {
    decision.resolve(false);
    worker.online();
    try { await lab.close(); }
    finally { models?.close(); }
  }
}, 30_000);

test("a concurrent Claude status helper stays separate across a project tool disconnect", async () => {
  const lab = await laboratory(process.env.CLI_REMOTE_TEST_SSH === "1");
  const w = lab.worker(0), roles = join(w.home, "ssh-roles");
  const hold = join(lab.center, "hold-status"), pid = join(lab.center, "status-pid");
  const connections = () => readdirSync(roles).map(name => name.replace(/^\d+\./, "")).sort();
  const decision = Promise.withResolvers<boolean>(), requests: string[] = [];
  let helper: Bun.Subprocess | undefined;
  let models: ReturnType<typeof nativeModels> | undefined;
  try {
    mkdirSync(roles);
    models = nativeModels(lab.center);
    const cli = join(lab.center, ".local/bin/claude");
    renameSync(cli, cli + ".model");
    // Only hold our own explicit status request. The adapter's --json
    // probes keep running independently and must finish as usual.
    writeFileSync(hold, "");
    writeFileSync(cli, `#!/bin/sh
if [ "$*" = "auth status" ]; then
  echo "$$" > "$HOME/status-pid"
  while [ -e "$HOME/hold-status" ]; do sleep 0.05; done
fi
exec "$0.model" "$@"
`, { mode: 0o700 });
    const marker = crypto.randomUUID(), file = join(w.work, "executions");
    writeFileSync(join(w.work, "marker"), marker);
    const probe = models.start("cc", marker, w.work);
    const peer = await w.open("cc", id => {
      requests.push(id);
      return decision.promise;
    });
    const { sessionId } = await peer.call("session/new", { cwd: w.work, mcpServers: [] });
    const turn = peer.call("session/prompt", { sessionId, prompt: [{ type: "text", text: probe.prompt }] });
    void turn.catch(() => {});
    await until("manual approval", () => requests.length > 0);
    expect(requests).toEqual([sessionId]);
    await until("project only", async () => (await lab.status()).instances.length === 1 &&
      connections().join() === "worker");
    const [project] = (await lab.status()).instances;
    expect(project!.workerId).toBeTruthy();
    helper = Bun.spawn([...entry, "cc", "--host", w.env.CLI_REMOTE_HOST, "--helper", "auth", "status"],
      { cwd: w.work, env: w.env, stdio: ["ignore", "ignore", "ignore"] });
    await until("helper started", async () => existsSync(pid) && !!readFileSync(pid, "utf8").trim() &&
      (await lab.status()).instances.length === 2 && connections().join() === "helper,worker");
    const helperPid = Number(readFileSync(pid, "utf8"));
    const assertPair = async () => {
      const { instances } = await lab.status();
      expect(instances).toHaveLength(2);
      expect(instances.find(i => i.workerId)).toMatchObject({ id: project!.id, pid: project!.pid, state: "running" });
      expect(instances.find(i => !i.workerId)).toMatchObject({ pid: helperPid, state: "running" });
      expect(connections()).toEqual(["helper", "worker"]);
    };
    await assertPair();
    expect(existsSync(file)).toBeFalse();
    decision.resolve(true);
    await until("worker append", () => existsSync(file) && readFileSync(file, "utf8").length > 0);
    await w.cut();
    await until("project reattached", () => w.connection()?.state === "connected");
    expect(w.connection()?.reconnects).toBe(1);
    expect((await turn).stopReason).toBe("end_turn");
    expect(peer.messages.filter(m => m === marker)).toHaveLength(1);
    expect(probe.verified()).toBeTrue();
    expect(requests).toEqual([sessionId]);
    expect(readFileSync(file, "utf8")).toBe(w.work + "\n");
    expect(existsSync(join(project!.cwd, "executions"))).toBeFalse();
    await assertPair();
    rmSync(hold);
    expect(await helper.exited).toBe(0);
    await until("helper released", () => connections().join() === "worker");
    expect((await lab.status()).instances.map(i => i.id)).toEqual([project!.id]);
    await peer.close();
    await until("project released", async () => !(await lab.status()).instances.length && !connections().length);
    expect(models.ok()).toBeTrue();
  } finally {
    decision.resolve(false);
    rmSync(hold, { force: true });
    if (helper) await helper.exited;
    try { await lab.close(); }
    finally { models?.close(); }
  }
}, 30_000);
