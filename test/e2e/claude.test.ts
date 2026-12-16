// Based on cc-remote/test/e2e/acp-parity.ts (MIT). Use the real SDK binary
// with an isolated home and a loopback-only Anthropic Messages fixture.
import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseVersion } from "../../src/compatibility";
import { quote } from "../../src/wire";
import { loopback } from "./loopback";
import { daemonControl, requestReload } from "./daemon";
import { binary, client, connections, entry, memberEnv } from "./client";

function stream(model: string, tool?: { name: string; input: object }) {
  const start = tool ? { type: "tool_use", id: "tool_" + crypto.randomUUID(), name: tool.name, input: {} } : { type: "text", text: "" };
  const delta = tool ? { type: "input_json_delta", partial_json: JSON.stringify(tool.input) } : { type: "text_delta", text: "completed" };
  const events = [
    { type: "message_start", message: { type: "message", id: "msg_" + crypto.randomUUID(), role: "assistant", model,
      content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 0 } } },
    { type: "content_block_start", index: 0, content_block: start },
    { type: "content_block_delta", index: 0, delta },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: tool ? "tool_use" : "end_turn", stop_sequence: null }, usage: { output_tokens: 1 } },
    { type: "message_stop" },
  ];
  return new Response(events.map(e => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(""),
    { headers: { "Content-Type": "text/event-stream" } });
}

for (const shared of [false, true]) test(`Claude ACP via ${shared ? "cli-remoted" : "direct SSH"} with workspace tools and resume`, async () => {
  const cli = process.env.CLI_REMOTE_TEST_CLAUDE_BIN || require.resolve(`@anthropic-ai/claude-agent-sdk-${process.platform}-${process.arch}/claude`);
  const dir = mkdtempSync(join(tmpdir(), "cli-remote-cc-test-"));
  const home = join(dir, "worker"), work = join(dir, "project with spaces"), host = join(dir, "center");
  const target = "cc-" + crypto.randomUUID();
  let daemon: Awaited<ReturnType<typeof loopback>> | undefined;
  const ssh = join(dir, "ssh-test");
  const marker = crypto.randomUUID();
  let workerShell = false;
  let calls = 0, messages = 0;
  const team: boolean[][] = [];
  const rules: number[][] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(req) {
      if (!new URL(req.url).pathname.endsWith("/messages")) return Response.json({});
      messages++;
      const body: any = await req.json();
      if (!body.stream) return Response.json({ id: "msg_aux", type: "message", role: "assistant", model: body.model,
        content: [{ type: "text", text: "Fixture" }], stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 } });
      if (!body.tools?.length || body.output_config?.format) return stream(body.model);
      const system = JSON.stringify(body.system ?? "");
      team.push([system.includes("TEAM_MEMBER_ONLY"), body.tools.some((t: any) => ["Agent", "Task", "TeamCreate"].includes(t.name))]);
      rules.push(["COMMON_WORKER_RULE", "CLAUDE_WORKER_RULE", "NEW_WORKER_RULE", "CENTER_ONLY_RULE"]
        .map(rule => system.split(rule).length - 1));
      if (++calls === 2) return stream(body.model, {
        name: "mcp__cc__Bash", input: { command: 'printf "%s" "$WORKER_TEST_MARKER"' },
      });
      if (calls === 3) workerShell = body.messages.some((m: any) => Array.isArray(m.content) &&
        m.content.some((b: any) => b.type === "tool_result" && JSON.stringify(b.content).includes(marker)));
      if (calls === 1 || calls === 4) return stream(body.model, {
        name: "mcp__cc__Write", input: { file_path: calls === 1 ? "worker.txt" : "denied.txt", content: "local write" },
      });
      return stream(body.model);
    },
  });
  try {
    for (const path of [home, work, join(host, ".local/bin")]) mkdirSync(path, { recursive: true });
    writeFileSync(join(work, "AGENTS.md"), "COMMON_WORKER_RULE");
    if (shared) writeFileSync(join(work, "CLAUDE.md"), "@AGENTS.md\nCOMMON_WORKER_RULE\n\nCLAUDE_WORKER_RULE");
    writeFileSync(join(host, "AGENTS.md"), "CENTER_ONLY_RULE");
    writeFileSync(ssh, `#!/bin/sh
if [ "$1" = "-o" ] && [ "$2" = "BatchMode=yes" ]; then shift 2; fi
[ "$1" = "-T" ] && [ "$2" = ${quote(target)} ] || exit 42
cd ${quote(host)} || exit 1
exec env -i HOME="$PWD" PATH="$PATH" SHELL=/bin/bash sh -c "$3"
`, { mode: 0o700 });
    writeFileSync(join(host, ".local/bin/claude"), `#!/bin/sh
echo "$PPID" >> "$HOME/claude-parents"
if [ -n "$SSH_CONNECTION$SSH_CLIENT$SSH_TTY$SSH_AUTH_SOCK" ]; then
  touch "$HOME/inherited-login"
fi
export ANTHROPIC_BASE_URL=http://127.0.0.1:${server.port}
export ANTHROPIC_API_KEY=mock CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1 CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION=false
exec ${quote(cli)} "$@"
`, { mode: 0o700 });
    const env = { CLI_REMOTE_DOWNLOAD: "ssh", PATH: binary ? "/usr/bin:/bin" : process.env.PATH, HOME: home, SHELL: "/bin/bash",
      ...(shared ? memberEnv : {}), WORKER_TEST_MARKER: marker, CLI_REMOTE_HOST: target, CLI_REMOTE_SSH: ssh, ...(shared ? {} : { CLI_REMOTE_DAEMON: "off" }) };
    if (process.env.CLI_REMOTE_TEST_SSH === "1") {
      daemon = await loopback(dir, host, process.env.PATH!);
      env.CLI_REMOTE_SSH = daemon.ssh + " -S none -o HostName=127.0.0.1";
    }
    if (!shared) {
      // Direct SSH bypasses the daemon, but still negotiates the center Lite release.
      mkdirSync(join(host, ".config/cli-remote"), { recursive: true });
      writeFileSync(join(host, ".config/cli-remote/machine.json"), JSON.stringify({ role: "center" }));
      writeFileSync(join(host, ".local/bin/cli-remoted"), `#!/bin/sh\nexec ${entry.map(quote).join(" ")} daemon "$@"\n`, { mode: 0o700 });
    }
    if (shared) {
      const install = daemonControl(host, env.PATH!, "install");
      expect(install.exitCode, install.stderr.toString()).toBe(0);
    }
    const doctor = Bun.spawnSync([...entry, "claude", "doctor"], {
      cwd: work, env,
    });
    expect(doctor.stdout.toString()).toContain("AGENTS.md");
    expect(doctor.stdout.toString()).not.toContain("COMMON_WORKER_RULE");
    expect(doctor.exitCode, doctor.stderr.toString()).toBe(0);
    // CI supplies the release pin. A local SDK smoke test uses its bundled
    // executable, whose version may differ from the supported center CLI.
    const expected = process.env.CLI_REMOTE_TEST_CLAUDE_VERSION ?? parseVersion(
      Bun.spawnSync([cli, "--version"], { cwd: host, env: { HOME: host, PATH: env.PATH } }).stdout.toString());
    expect(expected).toBeTruthy();
    expect(doctor.stdout.toString()).toContain("remote claude: " + expected);
    expect(doctor.stdout.toString()).toContain(shared ? "transport: cli-remoted" : "transport: direct SSH");
    let sessionId: string;
    const acp = client("cc", work, env, true, shared ? ["--mode", "acceptEdits"] : []);
    try {
      const init = await acp.call("initialize", { protocolVersion: 1, clientCapabilities: {} });
      expect(init.agentCapabilities?._meta?.cliRemoteSessionPolicy).toBe(shared ? 1 : undefined);
      expect(init.agentCapabilities?.sessionCapabilities?.rewind).toBeUndefined();
      await expect(acp.call("session/rewind")).rejects.toThrow("Unsupported session operation");
      const opened = await acp.call("session/new", { cwd: work, mcpServers: [] });
      sessionId = opened.sessionId;
      if (shared) {
        expect(opened.configOptions.find((o: any) => o.category === "mode").currentValue).toBe("acceptEdits");
        await acp.call("session/set_config_option", { sessionId, configId: "mode", value: "default" });
      }
      if (shared) expect(daemonControl(host, env.PATH!, "status").stdout.toString()).toContain("running");
      const result = await acp.call("session/prompt", { sessionId, prompt: [{ type: "text", text: "write worker.txt" }] });
      expect(result.stopReason).toBe("end_turn");
      expect(connections(work, env)).toMatchObject([{ backend: "cc", state: "connected", transport: shared ? "daemon" : "ssh" }]);
      expect(calls).toBe(3);
      if (shared) expect(team[0]).toEqual([true, false]);
      expect(rules[0]).toEqual([1, Number(shared), 0, 0]);
      expect(workerShell).toBeTrue();
      expect(acp.events).toContain("session/request_permission");
      expect(readFileSync(join(work, "worker.txt"), "utf8")).toBe("local write");
      const records = [...new Bun.Glob(`**/${sessionId}.jsonl`).scanSync({ cwd: home, absolute: true, dot: true })];
      expect(records.length).toBe(1);
    } finally {
      await acp.close();
    }
    const other = client("cc", home, env, false);
    try {
      await other.call("initialize", { protocolVersion: 1, clientCapabilities: {} });
      const list = await other.call("session/list");
      expect(list.sessions).toBeEmpty();
      for (const method of ["session/load", "session/resume", "session/fork", "session/delete"]) {
        await expect(other.call(method, { sessionId, cwd: home, mcpServers: [] })).rejects.toThrow("unknown session");
      }
      await expect(other.call("session/new", { cwd: work, mcpServers: [] })).rejects.toThrow("wrong project");
    } finally {
      await other.close();
    }
    writeFileSync(join(work, "AGENTS.md"), "COMMON_WORKER_RULE\n\nNEW_WORKER_RULE");
    if (shared) writeFileSync(join(work, "CLAUDE.md"), "@AGENTS.md\nCLAUDE_WORKER_RULE");
    const listing = Bun.spawnSync([...entry, "sessions", "--backend", "cc", "--all", "--json"], { env, cwd: home });
    expect(JSON.parse(listing.stdout.toString()).sessions).toContainEqual(expect.objectContaining({ sessionId, cwd: work }));
    const resumed = client("cc", work, env, false);
    try {
      await resumed.call("initialize", { protocolVersion: 1, clientCapabilities: {} });
      const list = await resumed.call("session/list", { cwd: work });
      expect(list.sessions.map((s: any) => s.sessionId)).toContain(sessionId);
      await resumed.call("session/load", { sessionId, cwd: work, mcpServers: [] });
      await resumed.call("session/prompt", { sessionId, prompt: [{ type: "text", text: "write denied.txt" }] });
      if (shared) expect(team[3]).toEqual([true, false]);
      expect(rules[3]).toEqual([1, Number(shared), 1, 0]);
      expect(resumed.events).toContain("session/request_permission");
      expect(existsSync(join(work, "denied.txt"))).toBeFalse();
      if (shared) await (await requestReload(host))();
    } finally {
      await resumed.close();
    }
    if (shared) {
      const pid = readFileSync(join(host, ".cli-remote/daemon.pid"), "utf8").trim();
      const parents = readFileSync(join(host, "claude-parents"), "utf8").trim().split("\n");
      expect(parents.length).toBeGreaterThanOrEqual(3);
      expect([...new Set(parents)]).toEqual([pid]);
      expect(existsSync(join(host, "inherited-login"))).toBeFalse();

      mkdirSync(join(host, ".config/cli-remote"), { recursive: true });
      writeFileSync(join(host, ".config/cli-remote/machine.json"), JSON.stringify({ role: "center" }));
      const catalog = async (cwd: string, ...args: string[]) => {
        const proc = Bun.spawn([...entry, "models", "cc", "--json", ...args], { cwd, env, stdout: "pipe", stderr: "pipe" });
        const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
        expect(out + err).not.toContain("private-value");
        expect(code, err + out.slice(0, 128)).toBe(0);
        return JSON.parse(out);
      };
      const before = messages;
      const settings = join(work, ".claude");
      mkdirSync(settings, { recursive: true });
      writeFileSync(join(settings, "settings.json"), JSON.stringify({
        model: "sonnet", availableModels: ["sonnet", "opus"], effortLevel: "low",
        env: { ANTHROPIC_API_KEY: "private-value" }, apiKeyHelper: "private-value",
      }));
      const local = join(settings, "settings.local.json");
      writeFileSync(local, JSON.stringify({ model: "opus", effortLevel: "high" }));
      const [a, b] = await Promise.all([catalog(work), catalog(work)]);
      expect(a).toEqual(b);
      expect(a.defaultModel).toBe("opus");
      expect(a.models.find((m: any) => m.id === "opus").defaultThinkingOptionId).toBe("high");
      expect(await catalog(work)).toEqual(a);
      rmSync(local);
      const changed = await catalog(work);
      expect(changed.defaultModel).toBe("sonnet");
      expect(changed.models.find((m: any) => m.id === "sonnet").defaultThinkingOptionId).toBe("low");
      expect(messages).toBe(before);
      expect(existsSync(join(host, "inherited-login"))).toBeFalse();
    }
  } finally {
    if (shared) daemonControl(host, process.env.PATH!, "stop");
    await daemon?.stop();
    server.stop(true);
    rmSync(dir, { recursive: true, force: true });
  }
}, 45000);
