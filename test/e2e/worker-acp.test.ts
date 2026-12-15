import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { quote } from "../../src/wire";
import { client, connections, entry } from "./client";
import { daemonControl } from "./daemon";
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
    writeFileSync(join(work, "marker"), "worker-data");
    writeFileSync(join(center, ".local/bin", backend), `#!/bin/sh
if [ "${backend}" = dsh ]; then
  if [ "$1" = --version ]; then echo "0.3.0-rc.2"; exit 0; fi
  [ "$1 $2 $3" = "--profile acp --patch" ] || exit 1
  if [ "$5" = --dump-config ]; then
    cat "$4"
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
    const env = { CLI_REMOTE_DOWNLOAD: "ssh", HOME: work, PATH: path, SIDE: "worker", FAKE_HOST_HOME: center,
      CLI_REMOTE_HOST: real ? "127.0.0.1" : "fakehost", CLI_REMOTE_SSH: ssh?.ssh ?? join(import.meta.dir, "fakessh") };
    if (backend === "dsh") {
      const probe = () => Bun.spawnSync([...entry, "dsh", "doctor"], { cwd: work, env, timeout: 25000 });
      writeFileSync(join(center, "bad-profile"), "");
      const denied = probe();
      expect(denied.success).toBeFalse();
      expect(denied.stderr.toString()).toContain("DSH profile check failed");
      rmSync(join(center, "bad-profile"));
      const result = probe();
      expect(result.success).toBeTrue();
      expect(result.stdout.toString()).toContain("remote: DeepSeek Harness 0.3.0-rc.2");
    }
    const pid = join(dir, "ssh.pid");
    const wrapper = join(dir, "transport");
    writeFileSync(wrapper, `#!/bin/sh\necho $$ > ${quote(pid)}\nexec ${env.CLI_REMOTE_SSH} "$@"\n`, { mode: 0o700 });
    env.CLI_REMOTE_SSH = wrapper;
    const open = async (root: string, approve: boolean) => {
      await peer?.close();
      peer = client(backend, root, env, approve);
      await peer.call("initialize", { protocolVersion: 1, clientCapabilities: {} });
      return peer;
    };
    const params = { cwd: work, _meta: { yoloMode: true }, mcpServers: [{ name: "test", command: process.execPath,
      args: ["--no-env-file", join(import.meta.dir, "worker-mcp.ts")], env: [{ name: "FIXTURE_ID", value: "only-on-worker" }] }] };
    const first = await open(work, true);
    expect((await first.call("session/list", { cwd: work })).sessions).toEqual([]);
    const { sessionId, configOptions } = await first.call("session/new", params);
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
    expect(first.events).toContain("session/update");
    expect(first.events.filter(e => e === "session/request_permission")).toHaveLength(4);
    expect(readFileSync(join(work, "output.txt"), "utf8")).toBe("hello");
    expect(readFileSync(join(work, "cwd.txt"), "utf8").trim()).toBe(work);
    expect(readFileSync(join(work, "mcp-calls.txt"), "utf8").trim()).toBe("worker/only-on-worker/" + work);
    rmSync(join(work, "output.txt"));
    const wrong = await open(other, true);
    expect((await wrong.call("session/list", { cwd: other })).sessions).toEqual([]);
    await expect(wrong.call("session/load", { ...params, sessionId, cwd: other })).rejects.toThrow("unknown " + (backend === "grok" ? "Grok" : "DSH"));
    await expect(wrong.call("session/new", params)).rejects.toThrow("unknown " + (backend === "grok" ? "Grok" : "DSH"));
    const next = await open(work, false);
    expect((await next.call("session/list", { cwd: work })).sessions[0].sessionId).toBe(sessionId);
    await next.call("session/load", { ...params, sessionId });
    expect((await next.call("session/prompt", prompt("run"))).stopReason).toBe("cancelled");
    expect(existsSync(join(work, "output.txt"))).toBe(false);
    const pending = next.call("session/prompt", prompt("wait"));
    for (let i = 0; i < 100 && !existsSync(join(center, "waiting")); i++) await Bun.sleep(30);
    next.send({ method: "session/cancel", params: { sessionId } });
    expect((await pending).stopReason).toBe("cancelled");
    if (backend === "dsh") {
      const resumed = await open(work, false);
      const result = await resumed.call("session/resume", { ...params, sessionId });
      expect(result.configOptions).toEqual(configOptions);
    }
  } finally {
    try { await peer?.close(); } finally {
      daemonControl(center, path, "stop");
      await ssh?.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  }
}, 60000);
