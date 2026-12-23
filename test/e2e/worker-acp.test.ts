import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cli } from "../../src/compatibility";
import { quote } from "../../src/wire";
import { binary, client, connections, entry, memberEnv } from "./client";
import { daemonControl, requestReload } from "./daemon";
import { historyFixture } from "./history";
import { loopback } from "./loopback";

for (const backend of ["grok", "dsh"] as const)
test(backend + " uses worker MCP, guards center tools, scopes history, forwards denial and cancel", async () => {
  const dir = mkdtempSync(join(tmpdir(), backend + "-e2e-"));
  const center = join(dir, "host"), work = join(dir, "worker"), other = join(dir, "other");
  const path = process.env.PATH!;
  const real = process.env.CLI_REMOTE_TEST_SSH === "1";
  let ssh: Awaited<ReturnType<typeof loopback>> | undefined;
  let peer: ReturnType<typeof client> | undefined;
  try {
    mkdirSync(join(center, ".local/bin"), { recursive: true });
    mkdirSync(work);
    mkdirSync(other);
    writeFileSync(join(work, "AGENTS.md"), "WORKER_RULE_V1");
    writeFileSync(join(center, "AGENTS.md"), "CENTER_ONLY_RULE");
    const counts = () => readFileSync(join(center, "rule-counts"), "utf8").trim().split("\n").map(row => JSON.parse(row));
    writeFileSync(join(work, "marker"), "worker-data");
    writeFileSync(join(center, ".local/bin", backend), `#!/bin/sh
if [ "${backend}" = dsh ]; then
  if [ "$1" = --version ]; then echo "${cli.dsh.tested}"; exit 0; fi
  [ "$1 $2 $3" = "--profile acp --patch" ] || exit 1
  if [ "$5" = --dump-config ]; then
    sed -e '/^- insert:/d' -e 's/^    - id:/- id:/' -e 's/^      name:/  name:/' "$4"
    if [ -e "$HOME/bad-profile" ]; then echo "- id: tool-new"; fi
    exit 0
  fi
else
  [ "$*" = "agent --no-leader stdio" ] || exit 1
fi
exec "${process.execPath}" --no-env-file "${import.meta.dir}/worker-acp-agent.ts" "${backend}"
`, { mode: 0o700 });
    if (real) ssh = await loopback(dir, center, path);
    expect(daemonControl(center, path, "install").success).toBe(true);
    const env = { PASEO_WORKSPACE_ID: "test-workspace", CLI_REMOTE_DOWNLOAD: "ssh", HOME: work, PATH: path, SIDE: "worker", FAKE_HOST_HOME: center,
      CLI_REMOTE_HOST: real ? "127.0.0.1" : "fakehost", CLI_REMOTE_SSH: ssh?.ssh ?? join(import.meta.dir, "fakessh") };
    const history = historyFixture(center, work, env.CLI_REMOTE_HOST, work);
    if (backend === "dsh") {
      const probe = () => Bun.spawnSync([...entry, "dsh", "doctor"], { cwd: work, env, timeout: 25000 });
      writeFileSync(join(center, "bad-profile"), "");
      const denied = probe();
      expect(denied.success).toBeFalse();
      expect(denied.stderr.toString()).toContain("DSH profile check failed");
      rmSync(join(center, "bad-profile"));
      const result = probe();
      expect(result.success).toBeTrue();
      expect(result.stdout.toString()).toContain("remote: DeepSeek Harness " + cli.dsh.tested);
    }
    const pid = join(dir, "ssh.pid");
    const wrapper = join(dir, "transport");
    writeFileSync(wrapper, `#!/bin/sh\necho $$ > ${quote(pid)}\nexec ${env.CLI_REMOTE_SSH} "$@"\n`, { mode: 0o700 });
    env.CLI_REMOTE_SSH = wrapper;
    const open = async (root: string, approve: boolean, args: string[] = []) => {
      await peer?.close();
      peer = client(backend, root, { ...env, ...memberEnv }, approve, args);
      const init = await peer.call("initialize", { protocolVersion: 1, clientCapabilities: {} });
      expect(init.agentInfo.version).toBe(backend === "dsh" ? cli.dsh.tested : cli.grok.public);
      expect(init.agentCapabilities._meta.cliRemoteSessionPolicy).toBe(1);
      expect(init.agentCapabilities._meta.cliRemoteAppendPrompt).toBe(1);
      return peer;
    };
    const params = { cwd: work, _meta: { yoloMode: true }, mcpServers: [{ name: "test", command: process.execPath,
      args: ["--no-env-file", join(import.meta.dir, "worker-mcp.ts")], env: [{ name: "FIXTURE_ID", value: "only-on-worker" }] }] };
    history.empty();
    const first = await open(work, true, ["--mode", "manual"]);
    expect((await first.call("session/list", { cwd: work })).sessions).toEqual([]);
    const { sessionId, configOptions } = await first.call("session/new", { ...params,
      _meta: { ...params._meta, cliRemoteAppendPrompt: "PASEO_NEW" } });
    const mode = configOptions.find((o: any) => o.category === "mode");
    expect(mode.currentValue).toBe("manual");
    expect(mode.options.map((o: any) => o.value)).toEqual(["manual", "accept-edits", "auto", "full-access"]);
    if (backend === "dsh") {
      const value = JSON.stringify(["deepseek-account", "deepseek-flash"]);
      expect(configOptions[0].options).toEqual([{ name: "Flash", value }]);
      const change = (value: string) => first.call("session/set_config_option", { sessionId, configId: "model", value });
      await expect(change(JSON.stringify(["deepseek-official", "deepseek-flash"]))).rejects.toThrow("account model");
      expect((await change(value)).configOptions).toEqual(configOptions);
    }
    expect(connections(work, env)).toMatchObject([{ backend, state: "connected", transport: "daemon" }]);
    const prompt = (text: string) => ({ sessionId, prompt: [{ type: "text", text }] });
    const running = first.call("session/prompt", prompt("run"));
    for (let i = 0; i < 200 && !existsSync(join(work, "cwd.txt")); i++) await Bun.sleep(20);
    expect(existsSync(join(work, "cwd.txt"))).toBe(true);
    const dropped = Number(readFileSync(pid, "utf8"));
    expect(dropped).toBeGreaterThan(1);
    process.kill(dropped, "SIGTERM");
    expect((await running).stopReason).toBe("end_turn");
    expect(Number(readFileSync(pid, "utf8"))).not.toBe(dropped);
    history.check(backend, sessionId, 1);
    expect(first.events).toContain("session/update");
    expect(first.events.filter(e => e === "session/request_permission")).toHaveLength(4);
    expect(readFileSync(join(work, "output.txt"), "utf8")).toBe("hello");
    expect(readFileSync(join(work, "cwd.txt"), "utf8").trim()).toBe(work);
    expect(readFileSync(join(work, "mcp-calls.txt"), "utf8").trim()).toBe("worker/only-on-worker/" + work);
    expect(readFileSync(join(center, "roles"), "utf8")).toBe("1");
    expect(counts()).toEqual([[1, 0, 0, 0]]);
    await first.call("session/prompt", prompt("inspect"));
    expect(counts().at(-1)).toEqual([0, 0, 0, 0]);
    rmSync(join(work, "output.txt"));
    const wrong = await open(other, true);
    expect((await wrong.call("session/list", { cwd: other })).sessions).toEqual([]);
    await expect(wrong.call("session/load", { ...params, sessionId, cwd: other })).rejects.toThrow("unknown " + (backend === "grok" ? "Grok" : "DSH"));
    await expect(wrong.call("session/new", params)).rejects.toThrow("unknown " + (backend === "grok" ? "Grok" : "DSH"));
    const next = await open(work, false);
    const item = (await next.call("session/list", { cwd: work })).sessions[0];
    expect(item).toMatchObject({ sessionId, title: "run", cwd: work });
    expect(Date.parse(item.updatedAt)).toBeGreaterThan(0);
    const listing = Bun.spawnSync([...entry, "sessions", "--all", "--json", "--backend", backend], { env, cwd: other });
    expect(JSON.parse(listing.stdout.toString()).sessions).toEqual([{ ...item, backend }]);
    expect((await next.call("session/load", { ...params, sessionId,
      _meta: { cliRemoteAppendPrompt: "PASEO_LOAD" } })).configOptions.at(-1).currentValue).toBe("manual");
    if (backend === "dsh") expect(next.messages).toEqual(["run", "complete", "inspect"]);
    expect((await next.call("session/prompt", prompt("run"))).stopReason).toBe("cancelled");
    history.check(backend, sessionId, 2);
    expect(counts().at(-1)).toEqual([0, 0, 0, 0]);
    expect(readFileSync(join(center, "roles"), "utf8")).toBe("101");
    expect(readFileSync(join(center, "client-prompts"), "utf8")).toBe("PASEO_NEW\n\nPASEO_LOAD\n");
    expect(existsSync(join(work, "output.txt"))).toBe(false);
    const pending = next.call("session/prompt", prompt("wait"));
    for (let i = 0; i < 100 && !existsSync(join(center, "waiting")); i++) await Bun.sleep(30);
    await expect(next.call("session/set_mode", { sessionId, modeId: "full-access" })).rejects.toThrow("between turns");
    const reloaded = await requestReload(center);
    await Bun.sleep(2400); // long enough to drain if cancellation or silence were treated as idle
    expect(connections(work, env)).toContainEqual(expect.objectContaining({
      backend, activity: "running", reloadPending: true, lastContact: expect.any(Number), replayBytes: expect.any(Number),
    }));
    next.send({ method: "session/cancel", params: { sessionId } });
    expect((await pending).stopReason).toBe("cancelled");
    await reloaded();
    writeFileSync(join(work, "AGENTS.md"), "WORKER_RULE_V2");
    const resumed = await open(work, false);
    const result = await resumed.call(backend === "dsh" ? "session/resume" : "session/load", { ...params, sessionId });
    expect(result.configOptions).toEqual(configOptions);
    if (backend === "dsh") expect(resumed.messages).toEqual([]);
    await resumed.call("session/prompt", prompt("inspect"));
    expect(counts().at(-1)).toEqual([0, 1, 0, 1]);
    rmSync(join(work, "AGENTS.md"));
    const cleared = await open(work, false);
    await cleared.call("session/load", { ...params, sessionId });
    await cleared.call("session/prompt", prompt("inspect"));
    expect(counts().at(-1)).toEqual([0, 0, 0, 1]);
    const change = (value: string) => cleared.call("session/set_config_option", { sessionId, configId: "mode", value });
    await expect(change("invalid")).rejects.toThrow("unsupported");
    const enabled = await change("full-access");
    expect(enabled.configOptions.at(-1).currentValue).toBe("full-access");
    expect((await cleared.call("session/prompt", prompt("run"))).stopReason).toBe("end_turn");
    expect(cleared.events).not.toContain("session/request_permission");
    // Both import and native resume use the session's last selection, even
    // before another turn has run and despite a different startup preference.
    const load = async (expected: string) => {
      const peer = await open(work, false, ["--mode", "accept-edits"]);
      const result = await peer.call(backend === "dsh" ? "session/resume" : "session/load", { ...params, sessionId });
      expect(result.configOptions.at(-1).currentValue).toBe(expected);
      return peer;
    };
    const full = await load("full-access");
    await full.call("session/set_mode", { sessionId, modeId: "manual" });
    const manual = await load("manual");
    expect((await manual.call("session/prompt", prompt("run"))).stopReason).toBe("cancelled");
    expect(manual.events).toContain("session/request_permission");
    const metadata = [...new Bun.Glob(".local/state/cli-remote/" + backend + "/*/meta/" + sessionId + ".json")
      .scanSync({ cwd: work, absolute: true, dot: true })];
    expect(metadata).toHaveLength(1);
    rmSync(metadata[0]);
    await load("auto");
    const auto = await open(work, false);
    const fresh = await auto.call("session/new", params);
    expect(fresh.configOptions.at(-1).currentValue).toBe("auto");
    if (backend === "grok") {
      expect(mode.options[2].name).toBe("Auto review (Grok)");
      const run = async (text: string, expected: string, count: number, id = sessionId) => {
        const offset = auto.events.length;
        const result = await auto.call("session/prompt", { ...prompt(text), sessionId: id });
        expect(result.stopReason).toBe(expected);
        expect(auto.events.slice(offset).filter(e => e === "session/request_permission")).toHaveLength(count);
      };
      await run("auto-read", "end_turn", 0);
      for (const task of ["auto-ask", "auto-repeat", "auto-changed", "auto-truncated", "auto-disabled", "auto-failed"]) {
        await run(task, "cancelled", 1);
      }
      writeFileSync(join(center, "second"), "");
      const second = await auto.call("session/new", params);
      expect(second.sessionId).not.toBe(sessionId);
      await auto.call("session/set_mode", { sessionId, modeId: "manual" });
      // Reopen the second session first. Neither one may inherit the
      // other session's permission mode or its worker tool grants.
      expect(daemonControl(center, path, "install").success).toBeTrue();
      await run("auto-read", "end_turn", 0, second.sessionId);
      await run("auto-read", "cancelled", 1);
      await run("auto-read", "end_turn", 0, second.sessionId);
      await auto.call("session/set_config_option", { sessionId, configId: "mode", value: "auto" });
      await run("auto-read", "end_turn", 0);
      rmSync(join(center, "second"));
      // Both Grok relay connections must drain before the daemon switches.
      const drained = await requestReload(center);
      await drained();
      const again = await open(work, true, ["--mode", "auto"]);
      const restored = await again.call("session/load", { ...params, sessionId });
      expect(restored.configOptions.at(-1).currentValue).toBe("auto");
      expect((await again.call("session/prompt", prompt("auto-read"))).stopReason).toBe("end_turn");
      expect(again.events).not.toContain("session/request_permission");
      expect((await again.call("session/prompt", prompt("auto-ask"))).stopReason).toBe("end_turn");
      expect(again.events.filter(e => e === "session/request_permission")).toHaveLength(1);
    }
    const recovering = await open(work, true);
    await recovering.call("session/load", { ...params, sessionId });
    await recovering.call("session/set_mode", { sessionId, modeId: "manual" });
    const trace = join(center, "recovery");
    writeFileSync(trace, "");
    recovering.messages.length = 0;
    const send = (task: string) => recovering.call("session/prompt", prompt(task));
    await expect(send("quota")).rejects.toThrow(/Usage limit reached.*resets 6am/);
    expect(recovering.messages).toEqual([]);
    expect((await send("explain")).stopReason).toBe("end_turn");
    expect(recovering.messages.join("")).toBe("Usage limit reached · resets 6am");
    recovering.messages.length = 0;
    const restart = () => expect(daemonControl(center, path, "install").success).toBeTrue();
    restart();
    expect((await send("run")).stopReason).toBe("end_turn");
    expect(recovering.events.filter(e => e === "session/request_permission")).toHaveLength(4);
    expect(recovering.messages).toEqual(["complete"]);
    expect(connections(work, env)[0]?.state).toBe("connected");
    rmSync(join(center, "waiting"));
    const interrupted = send("wait").catch((e: Error) => e.message);
    for (let i = 0; i < 100 && !existsSync(join(center, "waiting")); i++) await Bun.sleep(30);
    expect(existsSync(join(center, "waiting"))).toBeTrue();
    restart();
    expect(await interrupted).toContain("not resent");
    const record = metadata[0].replace("/meta/" + sessionId + ".json", "/" + sessionId + ".jsonl");
    renameSync(record, record + ".hidden");
    await expect(send("run")).rejects.toThrow("unknown " + (backend === "grok" ? "Grok" : "DSH"));
    renameSync(record + ".hidden", record);
    expect((await send("inspect")).stopReason).toBe("end_turn");
    expect(readFileSync(trace, "utf8")).toBe("quota\nexplain\nrun\nwait\ninspect\n");
    expect(recovering.messages).toEqual(["complete"]);
  } finally {
    try { await peer?.close(); } finally {
      daemonControl(center, path, "stop");
      await ssh?.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  }
}, binary ? 150_000 : 60_000);
