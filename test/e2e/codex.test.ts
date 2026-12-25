import { expect, test } from "bun:test";
import { daemonControl, requestReload } from "./daemon";
import { binary, client, connections, entry } from "./client";
import { target } from "../../src/distribution/files";
import { codexBinary, codexPackage } from "../../src/distribution/runtime";
import { symlinkSync, readlinkSync, copyFileSync, mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { quote } from "../../src/wire";
import { workspaceId } from "../../src/platform";
import { historyFixture } from "./history";
import { loopback } from "./loopback";

const root = join(import.meta.dir, "../..");

// Reuse the real worker MCP in the interrupted run. The model can only
// request a role. The worker maps it to the hidden upstream tool exactly once.
const leadEnv = {
  CLI_REMOTE_SESSION_POLICY: JSON.stringify({
    instructions: "TEAM_LEAD_ONLY",
    delegation: { server: "fixture", tool: "identify", taskField: "task", choices: [
      { role: "Review", args: { marker: "worker-only-choice" } },
    ] },
  }),
};

for (const reconnect of [false, true]) test(reconnect
  ? "Codex daemon resumes exec and MCP after SSH loss during a turn"
  : "Codex direct SSH with approvals, MCP, transcript and resume", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cli-remote-test-"));
  const work = join(dir, "worker project"), home = join(dir, "worker");
  const host = join(dir, "host");
  for (const path of [work, home, host]) mkdirSync(path, { recursive: true });
  writeFileSync(join(work, "AGENTS.md"), "CODEX_WORKER_RULE");
  let initialRules = 0;
  const env = {
    CLI_REMOTE_DOWNLOAD: "ssh", PASEO_AGENT_ID: "codex-agent", PASEO_WORKSPACE_ID: "test-workspace",
    HOME: home, CODEX_HOME: home, SIDE: "worker", SHELL: "/bin/bash",
    PATH: binary ? "/usr/bin:/bin" : join(root, "node_modules/.bin") + ":" + process.env.PATH,
    CLI_REMOTE_HOST: process.env.CLI_REMOTE_TEST_SSH === "1" ? "127.0.0.1" : "fakehost",
    CLI_REMOTE_SSH: `"${import.meta.dir}/fakessh"`,
    FAKE_HOST_HOME: host, ...(reconnect ? {} : { CLI_REMOTE_DAEMON: "off" }),
  };
  const pidFile = join(dir, "ssh.pid");
  const outage = join(dir, "outage");
  let interrupted: { state: string; nextAttemptAt?: number } | undefined;
  let retry: { attempt: number; retryAt: number } | undefined;
  let first = true;
  const recovery: string[] = [];
  const busy = Promise.withResolvers<void>();
  let reloaded: (() => Promise<void>) | undefined;
  let dropped: number | undefined;
  let duringTurn: { workers: unknown[]; links: unknown[] } | undefined;
  const team: boolean[][] = [];
  const reply = "done\n\n```mermaid\nflowchart LR\nA --> B\n```\n\n[试听](./sample.wav)";
  const prompts: string[][] = [];
  const inputs: any[] = [];
  let reviewStart = Infinity;
  let reviewLink: unknown;
  let onPrompt: (() => void) | undefined;
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(req) {
      if (!req.url.endsWith("/responses")) return new Response(null, { status: 404 });
      const body = await req.json() as any;
      // The official App Server emits willRetry and a separate backoff diagnostic.
      if (first) {
        first = false;
        const response = { id: "resp_retry", status: "failed", error: { code: "server_error", message: "MOCK_RETRY_DETAIL" } };
        return new Response("data: " + JSON.stringify({ type: "response.failed", response }) + "\n\n",
          { headers: { "Content-Type": "text/event-stream" } });
      }
      if (!inputs.length) retry = connections(work, env)[0]?.upstreamRetry;
      const last = body.input.at(-1);
      const marker = JSON.stringify(last).match(/TEST_RECOVERY_([A-Z]+)/)?.[1];
      if (marker) {
        recovery.push(marker);
        if (marker === "QUOTA") {
          return Response.json({ error: { type: "usage_limit_reached", message: "Usage limit reached", plan_type: "plus",
            resets_at: Math.floor(Date.now() / 1000) + 300 } }, { status: 429, headers: { "x-should-retry": "false" } });
        }
        if (marker === "BUSY") {
          busy.resolve();
          return new Response(new ReadableStream(), { headers: { "Content-Type": "text/event-stream" } });
        }
      }
      prompts.push(JSON.stringify(body).match(/PASEO_(NEW|LOAD)/g) ?? []);
      team.push([JSON.stringify(body).includes("TEAM_LEAD_ONLY"), JSON.stringify(body).includes("worker-only-choice"),
        body.tools.some((t: any) => ["spawn_agent", "spawn_agents_on_csv"].includes(t.name))]);
      if (!inputs.length) initialRules = JSON.stringify(body).split("CODEX_WORKER_RULE").length - 1;
      inputs.push(last);
      if (onPrompt) {
        onPrompt();
        return new Response(new ReadableStream(), { headers: { "Content-Type": "text/event-stream" } });
      }
      const id = inputs.length;
      if (reconnect && id === 1) {
        // Interrupt the transport after the model received the prompt and
        // before it sends back the write. No retry should reissue the turn.
        dropped = Number(readFileSync(pidFile, "utf8"));
        if (dropped > 1) process.kill(dropped, "SIGTERM");
        await Bun.sleep(120);
        interrupted = connections(work, env)[0];
        reloaded = await requestReload(host);
        await Bun.sleep(3000); // worker reconnects during the silent turn
      }
      // Take the live snapshot while the model is still holding the turn.
      // After the final reply the daemon can legitimately drain and exec
      // before several signed CLI invocations have finished verifying Lite.
      if (reconnect && (id === 1 || id === 4)) {
        const status = Bun.spawnSync([...entry, "workers", "--json"], { cwd: host, env: { HOME: host, PATH: env.PATH } });
        duringTurn = { workers: JSON.parse(status.stdout.toString()).workers, links: connections(work, env) };
      }
      const step = id - reviewStart;
      if (step === 2) {
        // Hold the Guardian response until the worker has observed the start.
        await Bun.sleep(350);
        reviewLink = connections(work, env)[0];
      }
      const item = marker
        ? { type: "message", role: "assistant", id: "msg_" + id, content: [{ type: "output_text",
          text: JSON.stringify(body.input).includes("approved.txt") ? "continued" : "lost history" }] }
        : step === 1
        ? { type: "function_call", name: "exec_command", id: "fc_review", call_id: "review_" + id,
          arguments: JSON.stringify({ cmd: "echo once >> approved.txt", sandbox_permissions: "require_escalated",
            justification: "Test automatic approval" }) }
        : step === 2
        ? { type: "message", role: "assistant", id: "decision", content: [{ type: "output_text", text: '{"outcome":"allow"}' }] }
        : id === 6 || id === 8
        ? { type: "function_call", name: "exec_command", id: "fc_" + id, call_id: "c" + id,
          arguments: JSON.stringify({ cmd: id === 6 ? "pwd > full-access-worker.txt"
            : "readlink /proc/self/ns/net > sandbox-worker.txt" }) }
        : id === 2
        ? { type: "function_call", namespace: "mcp__fixture", name: reconnect ? "delegate" : "identify", id: "fc_2", call_id: "c2",
          arguments: reconnect ? JSON.stringify({ role: "Review", task: "inspect" }) : "{}" }
        : last.type === "function_call_output"
        ? { type: "message", role: "assistant", id: "msg_" + id, content: [{ type: "output_text", text: reply }] }
        : { type: "function_call", name: "exec_command", id: "fc_" + id, call_id: "c" + id,
          arguments: JSON.stringify({ cmd: "apply_patch <<'PATCH'\n*** Begin Patch\n*** Add File: edit-" + id +
            ".txt\n+created by Codex\n*** End Patch\nPATCH" }) };
      const response = { id: "resp_" + id, model: body.model, status: "completed", output: [item] };
      const events = [
        { type: "response.created", response: { ...response, status: "in_progress", output: [] } },
        { type: "response.output_item.added", output_index: 0, item },
        { type: "response.output_item.done", output_index: 0, item },
        { type: "response.completed", response },
      ];
      return new Response(events.map(e => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(""), {
        headers: { "Content-Type": "text/event-stream" },
      });
    },
  });
  writeFileSync(join(host, "config.toml"), `model="gpt-5.4"
model_provider="mock"
[auto_review]
timeout_ms=50
[model_providers.mock]
name="mock"
base_url="http://127.0.0.1:${server.port}/v1"
wire_api="responses"
`);
  let ssh: Awaited<ReturnType<typeof loopback>> | undefined;
  try {
    if (binary) {
      mkdirSync(join(host, ".local/bin"), { recursive: true });
      symlinkSync(codexBinary(), join(host, ".local/bin/codex"));
      const archive = process.env.CLI_REMOTE_TEST_ARCHIVE;
      if (archive) {
        const cache = join(host, ".cli-remote/packages");
        mkdirSync(cache, { recursive: true });
        copyFileSync(archive, join(cache, codexPackage(target()).name));
      }
    }
    if (!reconnect) expect(daemonControl(host, env.PATH, "install").exitCode).toBe(0);
    if (env.CLI_REMOTE_HOST === "127.0.0.1") {
      ssh = await loopback(dir, host, env.PATH);
      env.CLI_REMOTE_SSH = ssh.ssh;
    }
    if (reconnect) {
      if (!binary) {
        // Use the real app-server for the relay, and a fixture for billing.
        mkdirSync(join(host, ".local/bin"), { recursive: true });
        writeFileSync(join(host, ".local/bin/codex"), `#!/bin/sh
if [ "$CODEX_EXEC_SERVER_URL" = none ] || [ "$1" = --version ]; then exec "${codexBinary()}" "$@"; fi
exec "${process.execPath}" --no-env-file "${import.meta.dir}/usage-vendor.ts" "$@"
`, { mode: 0o700 });
      }
      const result = daemonControl(host, env.PATH, "install");
      expect(result.exitCode, result.stderr.toString()).toBe(0);
      for (const path of [home, host]) mkdirSync(join(path, ".config/cli-remote"), { recursive: true });
      writeFileSync(join(host, ".config/cli-remote/machine.json"), JSON.stringify({ role: "center" }));
      writeFileSync(join(home, ".config/cli-remote/machine.json"),
        JSON.stringify({ role: "worker", host: env.CLI_REMOTE_HOST, lazy: false }));
      const wrapper = join(dir, "transport");
      writeFileSync(wrapper, `#!/bin/sh
case "$*" in
  *"cli-remoted attach"*)
    [ ! -f ${quote(outage)} ] || exit 255
    echo $$ > ${quote(pidFile)} ;;
  *"cli-remoted kill"*) [ ! -f ${quote(outage)} ] || exit 255 ;;
esac
exec ${env.CLI_REMOTE_SSH} "$@"
`, { mode: 0o700 });
      env.CLI_REMOTE_SSH = wrapper;
    }
    const archive = reconnect ? historyFixture(host, home, env.CLI_REMOTE_HOST, work) : undefined;
    const args = ["codex", "doctor", reconnect ? "--daemon" : "--direct"];
    if (binary) {
      mkdirSync(join(host, ".config/cli-remote"), { recursive: true });
      writeFileSync(join(host, ".config/cli-remote/machine.json"), JSON.stringify({ role: "center" }));
      const pending = Bun.spawnSync([...entry, ...args], { cwd: work, env, timeout: 30_000 });
      expect(pending.success, pending.stderr.toString()).toBeTrue();
      expect(pending.stdout.toString()).toContain("worker runtime: missing");
      expect(pending.stderr.toString()).not.toContain("fetching");
      expect(existsSync(join(home, ".local/share/cli-remote/runtimes"))).toBeFalse();
      // First actual ACP launch installs the runtime without a model turn.
      const first = client("codex", work, env, false);
      try {
        await first.call("initialize", { protocolVersion: 1, clientCapabilities: {} });
      } finally { await first.close(); }
    }
    const doctor = Bun.spawn([...entry, ...args], {
      cwd: work, env: { ...env, CLI_REMOTE_DAEMON: "off" }, stdout: "pipe", stderr: "pipe",
    });
    const [report, diagnostics, code] = await Promise.all([
      new Response(doctor.stdout).text(), new Response(doctor.stderr).text(), doctor.exited,
    ]);
    // Restricted Linux CI can reject user namespaces. Require doctor to
    // agree with an independent invocation of the pinned official binary.
    const sandbox = process.platform !== "linux" || Bun.spawnSync([codexBinary(), "sandbox", "--", "/bin/echo", "ok"], { env, cwd: work }).success;
    expect(code, diagnostics).toBe(sandbox ? 0 : 1);
    if (!sandbox) expect(diagnostics).toContain("worker sandbox failed");
    else if (process.platform === "linux") expect(report).toContain("worker sandbox: ok");
    expect(report).toContain("worker full access: ok");
    expect(report).toContain("worker mode: upstream");
    const unrestricted = Bun.spawnSync([...entry, ...args, "--full-access"], { cwd: work, env, timeout: 30_000 });
    expect(unrestricted.success, unrestricted.stderr.toString()).toBeTrue();
    expect(unrestricted.stdout.toString()).toContain("worker mode: full-access");
    expect(unrestricted.stdout.toString()).toContain("worker sandbox: " + (sandbox ? "ok" : "failed"));
    expect(report).toContain("exec-server: authenticated, " + work);
    expect(report).toContain("account: custom provider");
    if (reconnect) expect(report).toContain("cli-remoted");
    if (binary) {
      expect(diagnostics).not.toContain("fetching");
      if (process.env.CLI_REMOTE_TEST_RELEASE) {
        const signed = JSON.parse(readFileSync(join(process.env.CLI_REMOTE_TEST_RELEASE, "release.json"), "utf8"));
        const hash = JSON.parse(signed.payload).files[target()];
        expect(existsSync(join(home, ".local/share/cli-remote/releases", hash))).toBeTrue();
      }
      // A second start must use the worker cache, even without a network
      // source. Break the center archive and check it stays untouched.
      const packageFile = join(host, ".cli-remote/packages", codexPackage(target()).name);
      writeFileSync(packageFile, "not an archive");
    }
    if (reconnect && !binary) {
      for (const full of [false, true]) {
        const diagnosis = Bun.spawnSync([...entry, "doctor", "--backend", "codex", "--json", ...(full ? ["--full-access"] : [])],
          { cwd: work, env, timeout: 30_000 });
        const data = JSON.parse(diagnosis.stdout.toString());
        expect(data.codexMode).toBe(full ? "full-access" : "upstream");
        expect(data.checks).toContainEqual(expect.objectContaining({ name: "codex full access", result: "ok" }));
        expect(data.checks).toContainEqual(expect.objectContaining({ name: "codex sandbox", result: sandbox ? "ok" : full ? "warn" : "fail" }));
        expect(data.ok, JSON.stringify(data.checks)).toBe(sandbox || full);
        expect(diagnosis.success).toBe(data.ok);
      }
    }
    expect(inputs).toBeEmpty();
    archive?.empty();
    let sessionId = "";
    for (const approve of [true, false]) {
      const acp = client("codex", work, reconnect ? { ...env, ...leadEnv } : env, approve);
      try {
        const init = await acp.call("initialize", { protocolVersion: 1, clientCapabilities: {} });
        expect(init.agentCapabilities._meta?.cliRemoteSessionPolicy).toBe(reconnect ? 1 : undefined);
        expect(init.agentCapabilities._meta?.cliRemoteAppendPrompt).toBe(1);
        expect(init.agentCapabilities.sessionCapabilities.fork).toBeUndefined();
        expect(init.agentCapabilities.sessionCapabilities.rewind).toBeUndefined();
        await expect(acp.call("_session/rewind")).rejects.toThrow("Unsupported session operation");
        expect(init.authMethods).toEqual([]);
        const params = { cwd: work, ...(!reconnect && { _meta: { cliRemoteAppendPrompt: approve ? "PASEO_NEW" : "PASEO_LOAD" } }),
          mcpServers: [{name: "fixture", command: process.execPath,
          args: ["--no-env-file", join(import.meta.dir, "worker-mcp.ts")], env: [{name:"FIXTURE_ID", value:"worker-only"}]}] };
        if (approve) {
          sessionId = (await acp.call("session/new", params)).sessionId;
          expect(sessionId).toBeTruthy();
        } else {
          const list = await acp.call("session/list", { cwd: work });
          expect(list.sessions.map((s: any) => s.sessionId)).toEqual([sessionId]);
          await acp.call("session/load", { ...params, sessionId });
        }
        if (reconnect) {
          const check = Bun.spawnSync([...entry, "codex", "recovery", sessionId, "--json"],
            { cwd: work, env, timeout: 20_000 });
          expect(check.exitCode, check.stderr.toString()).toBe(0);
          const state = JSON.parse(check.stdout.toString());
          expect(state.state).toBe("connected");
          expect(state.confirm).toBeUndefined();
        }
        // A workspace-write sandbox can apply this patch without asking.
        // Require approval for the write even on hosts with working user namespaces.
        await acp.call("session/set_mode", { sessionId, modeId: "read-only" });
        const r = await acp.call("session/prompt", { sessionId, prompt: [{ type: "text", text: "make a patch" }] });
        archive?.check("codex", sessionId, approve ? 1 : 2);
        expect(reconnect ? duringTurn?.links : connections(work, env)).toMatchObject([{
          agentId: "codex-agent", workspaceId: "test-workspace", backend: "codex",
          transport: reconnect ? "daemon" : "ssh", state: "connected", reconnects: approve && reconnect ? 1 : 0,
        }]);
        expect(connections(home, env)).toEqual([]);
        expect(connections(work, env, "wrong-host")).toEqual([]);
        if (reconnect) {
          const id = readFileSync(join(home, ".config/cli-remote/node-id"), "utf8").trim();
          expect(duringTurn?.workers).toMatchObject([{ id, active: 1, detached: 0 }]);
          if (approve) expect(duringTurn?.links).toMatchObject([{ activity: "running", reloadPending: true }]);
          duringTurn = undefined;
        }
        if (reconnect) expect(team.at(-1)).toEqual([true, false, false]);
        else expect(prompts.at(-1)).toEqual(approve ? ["PASEO_NEW"] : ["PASEO_NEW", "PASEO_LOAD"]);
        if (approve) {
          expect(retry).toMatchObject({ attempt: 1, retryAt: expect.any(Number) });
          expect(JSON.stringify(retry)).not.toContain("MOCK_RETRY_DETAIL");
          expect(connections(work, env)[0]?.upstreamRetry).toBeUndefined();
          expect(acp.messages.join("")).toContain(reply);
        }
        expect(acp.events).toContain("session/request_permission");
        expect(r.stopReason).toBe(approve ? "end_turn" : "cancelled");
        if (approve && reconnect) {
          expect(dropped).toBeGreaterThan(1);
          expect(interrupted).toMatchObject({ state: "reconnecting", nextAttemptAt: expect.any(Number) });
          await reloaded!();
          expect(Number(readFileSync(pidFile, "utf8"))).not.toBe(dropped);
        }
        if (!approve) {
          expect(inputs).toHaveLength(4);
          onPrompt = () => acp.send({ method: "session/cancel", params: { sessionId } });
          const cancelled = await acp.call("session/prompt", { sessionId, prompt: [{ type: "text", text: "wait" }] });
          expect(cancelled.stopReason).toBe("cancelled");
        }
      } finally {
        await acp.close();
      }
      expect(readFileSync(join(work, "edit-1.txt"), "utf8")).toContain("created by Codex");
      expect(existsSync(join(host, "edit-1.txt"))).toBe(false);
    }
    if (binary) expect(readFileSync(join(host, ".cli-remote/packages", codexPackage(target()).name), "utf8")).toBe("not an archive");
    expect(inputs).toHaveLength(5);
    expect(initialRules).toBe(1);
    expect(JSON.stringify(inputs[2])).toContain("worker/worker-only/");
    expect(readFileSync(join(work, "mcp-calls.txt"), "utf8")).toBe(`worker/worker-only/${work}\n`);
    expect(existsSync(join(work, "edit-4.txt"))).toBe(false);
    onPrompt = undefined;
    const full = client("codex", work, env, false, ["--full-access"]);
    try {
      await full.call("initialize", { protocolVersion: 1, clientCapabilities: {} });
      const session = await full.call("session/new", { cwd: work, mcpServers: [] });
      expect(session.modes.currentModeId).toBe("agent-full-access");
      const result = await full.call("session/prompt", { sessionId: session.sessionId, prompt: [{ type: "text", text: "record cwd" }] });
      expect(result.stopReason).toBe("end_turn");
      expect(inputs).toHaveLength(7);
      expect(full.events).not.toContain("session/request_permission");
      expect(readFileSync(join(work, "full-access-worker.txt"), "utf8").trim()).toBe(work);
      expect(existsSync(join(host, "full-access-worker.txt"))).toBeFalse();
    } finally { await full.close(); }
    // Simulate an upgrade with only the UUID + SSH name index left on the worker.
    const state = join(home, ".local/state/cli-remote/codex");
    const worker = readFileSync(join(home, ".config/cli-remote/node-id"), "utf8").trim();
    const center = readFileSync(join(host, ".config/cli-remote/node-id"), "utf8").trim();
    const original = join(state, workspaceId(env.CLI_REMOTE_HOST, worker, work, center), sessionId + ".jsonl");
    const legacyDir = join(state, workspaceId(env.CLI_REMOTE_HOST, worker, work, ""));
    const legacy = join(legacyDir, sessionId + ".jsonl");
    const history = readFileSync(original, "utf8");
    mkdirSync(legacyDir, { recursive: true });
    writeFileSync(legacy, history, { mode: 0o600 });
    const missing = crypto.randomUUID();
    writeFileSync(join(legacyDir, missing + ".jsonl"), JSON.stringify({ type: "thread", id: missing, cwd: work }) + "\n");
    rmSync(original);
    const limited = client("codex", work, { ...env, INITIAL_AGENT_MODE: "agent-full-access" }, false, ["--mode", "read-only"]);
    try {
      await limited.call("initialize", { protocolVersion: 1, clientCapabilities: {} });
      const unknown = crypto.randomUUID();
      await expect(limited.call("session/load", { sessionId: unknown, cwd: work, mcpServers: [] }))
        .rejects.toThrow("Codex session is not registered");
      await expect(limited.call("session/load", { sessionId: missing, cwd: work, mcpServers: [] }))
        .rejects.toThrow("center could not confirm");
      expect(existsSync(join(state, workspaceId(env.CLI_REMOTE_HOST, worker, work, center), missing + ".jsonl"))).toBeFalse();
      expect(existsSync(original)).toBeFalse();
      const loaded = await limited.call("session/load", { sessionId, cwd: work, mcpServers: [] });
      expect(readFileSync(original, "utf8")).toBe(history);
      expect(readFileSync(legacy, "utf8")).toBe(history);
      expect(inputs).toHaveLength(7);
      expect(loaded.modes.currentModeId).toBe("read-only");
      const before = inputs.length;
      await limited.call("session/set_mode", { sessionId, modeId: "agent-full-access" });
      await limited.call("session/set_mode", { sessionId, modeId: "workspace-write" });
      expect(inputs).toHaveLength(before);
      if (process.platform === "linux" && sandbox) {
        // Exercise the resumed worker's default network isolation without escalating.
        const result = await limited.call("session/prompt", { sessionId, prompt: [{ type: "text", text: "record network namespace" }] });
        expect(result.stopReason).toBe("end_turn");
        expect(limited.events).not.toContain("session/request_permission");
        const net = readFileSync(join(work, "sandbox-worker.txt"), "utf8").trim();
        expect(net).toMatch(/^net:\[\d+\]$/);
        expect(net).not.toBe(readlinkSync("/proc/self/ns/net"));
        expect(existsSync(join(host, "sandbox-worker.txt"))).toBeFalse();
      }
    } finally { await limited.close(); }
    // A resumed thread must get the worker override too. The center's own
    // 50 ms deadline would time out both calls before the mock responds.
    let reviewed = "";
    for (const timeoutMs of [600_000, 12_000]) {
      const reviewEnv = reviewed ? { ...env, CLI_REMOTE_CODEX_AUTO_REVIEW_TIMEOUT_MS: String(timeoutMs) } : env;
      const acp = client("codex", work, reviewEnv, false, ["--mode", "agent"]);
      try {
        await acp.call("initialize", { protocolVersion: 1, clientCapabilities: {} });
        const params = { cwd: work, mcpServers: [] };
        if (reviewed) await acp.call("session/load", { ...params, sessionId: reviewed });
        else reviewed = (await acp.call("session/new", params)).sessionId;
        reviewStart = inputs.length;
        reviewLink = undefined;
        await acp.call("session/prompt", { sessionId: reviewed, prompt: [{ type: "text", text: "review" }] });
        expect(reviewLink).toMatchObject({ autoReview: { count: 1, timeoutMs }, activity: "approval" });
        expect(JSON.stringify(reviewLink)).not.toContain("approved.txt");
        const link = connections(work, env)[0];
        expect(link?.autoReview).toBeUndefined();
        expect(link?.lastAutoReview).toBe("approved");
        expect(acp.events).not.toContain("session/request_permission");
        expect(readFileSync(join(work, "approved.txt"), "utf8")).toBe(timeoutMs === 600_000 ? "once\n" : "once\nonce\n");
        expect(existsSync(join(host, "approved.txt"))).toBeFalse();
      } finally { await acp.close(); }
    }
    if (reconnect) {
      const acp = client("codex", work, env, false);
      try {
        await acp.call("initialize", { protocolVersion: 1, clientCapabilities: {} });
        await acp.call("session/load", { cwd: work, sessionId: reviewed, mcpServers: [] });
        const prompt = (task: string) => acp.call("session/prompt", { sessionId: reviewed,
          prompt: [{ type: "text", text: "TEST_RECOVERY_" + task }] });
        acp.messages.length = 0;
        await expect(prompt("QUOTA")).rejects.toThrow(/usage limit/i);
        expect(acp.messages.join("")).not.toMatch(/usage limit/i);
        // The official ACP adapter restarts the app-server and resumes the
        // same thread lazily. Never issue an extra prompt on its behalf.
        expect(daemonControl(host, env.PATH, "install").success).toBeTrue();
        // Submit while reattachment is pending, before the old relay reports gone.
        acp.messages.length = 0;
        expect((await prompt("NEW")).stopReason).toBe("end_turn");
        expect(connections(work, env)[0]?.state).toBe("connected");
        const pending = prompt("BUSY").then(() => false, () => true);
        await busy.promise;
        expect(daemonControl(host, env.PATH, "install").success).toBeTrue();
        expect(await pending).toBeTrue();
        expect((await prompt("NEXT")).stopReason).toBe("end_turn");
        expect(recovery).toEqual(["QUOTA", "NEW", "BUSY", "NEXT"]);
        expect(acp.messages.join("").match(/continued/g)).toHaveLength(2);
        expect(readFileSync(join(work, "approved.txt"), "utf8")).toBe("once\nonce\n");
      } finally { await acp.close(); }
    }
    if (reconnect) {
      // Leave a real writer detached. During the outage the dying client
      // cannot reattach or reach the auxiliary SSH cleanup command.
      const before = inputs.length;
      const params = { cwd: work, sessionId: reviewed, mcpServers: [] };
      const old = client("codex", work, env, false);
      try {
        await old.call("initialize", { protocolVersion: 1, clientCapabilities: {} });
        await old.call("session/load", params);
        const pid = Number(readFileSync(pidFile, "utf8"));
        expect(pid).toBeGreaterThan(1);
        writeFileSync(outage, "offline");
        process.kill(pid, "SIGTERM");
        await Bun.sleep(250);
      } finally { await old.close(); }
      const check = (code?: string) => {
        const result = Bun.spawnSync([...entry, "codex", "recovery", reviewed, "--json", ...(code ? ["--release"] : [])],
          { cwd: work, env, stdin: code ? Buffer.from(code + "\n") : "ignore", timeout: 20_000 });
        expect(result.exitCode, result.stderr.toString()).toBe(0);
        return JSON.parse(result.stdout.toString());
      };
      const preview = check();
      expect(preview.state).toBe("detached");
      expect(check(preview.confirm)).toEqual({ state: "released" });
      rmSync(outage);
      const resumed = client("codex", work, env, false);
      try {
        await resumed.call("initialize", { protocolVersion: 1, clientCapabilities: {} });
        await resumed.call("session/load", params);
        expect(check().state).toBe("connected");
        expect(inputs.length).toBe(before);
        expect(readFileSync(join(work, "approved.txt"), "utf8")).toBe("once\nonce\n");
      } finally { await resumed.close(); }
    }
    const listing = Bun.spawnSync([...entry, "sessions", "--all", "--backend", "codex", "--json"], { cwd: home, env });
    expect(JSON.parse(listing.stdout.toString()).sessions).toContainEqual(expect.objectContaining({ sessionId, cwd: work }));
    const files = [...new Bun.Glob("**/*.jsonl").scanSync({ cwd: home, absolute: true, dot: true })];
    const transcript = files.find(f => f.endsWith(sessionId + ".jsonl"))!;
    expect(readFileSync(transcript, "utf8")).toContain("done");
  } finally {
    daemonControl(host, env.PATH, "stop");
    await ssh?.stop();
    server.stop(true);
    rmSync(dir, { recursive: true, force: true });
  }
}, binary ? 165_000 : 75_000);
