// Based on cc-remote/test/e2e/acp-parity.ts (MIT). Use the real SDK binary
// with an isolated home and a loopback-only Anthropic Messages fixture.
import { faultTransport, until } from "./transport";
import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseVersion } from "../../src/compatibility";
import { connect } from "node:net";
import { ask } from "../../src/daemon";
import { encodeMsg, PROTOCOL, quote, readLine } from "../../src/wire";
import { nativeFixture, parallelWorkers } from "./claude-native";
import { linuxFixture } from "../claude/linux-fixture";
import { historyFixture } from "./history";
import { loopback } from "./loopback";
import { daemonControl, requestReload } from "./daemon";
import { binary, client, connections, entry, memberEnv } from "./client";
import { stream } from "./claude-stream";

for (const mode of ["direct SSH", "cli-remoted", "linux runtime"]) test(`Claude ACP via ${mode} with workspace tools and resume`, async () => {
  const shared = mode !== "direct SSH";
  const nativeRoot = process.env.CLI_REMOTE_TEST_CC_NATIVE;
  const native = mode === "linux runtime" && nativeRoot ? nativeFixture(nativeRoot) : undefined;
  const workers = native ?? (mode === "linux runtime" ? parallelWorkers() : undefined);
  const cli = process.env.CLI_REMOTE_TEST_CLAUDE_BIN || require.resolve(`@anthropic-ai/claude-agent-sdk-${process.platform}-${process.arch}/claude`);
  const dir = mkdtempSync(join(tmpdir(), "cli-remote-cc-test-"));
  const home = join(dir, "worker"), work = join(dir, "project with spaces"), host = join(dir, "center");
  const target = "cc-" + crypto.randomUUID();
  let daemon: Awaited<ReturnType<typeof loopback>> | undefined;
  const ssh = join(dir, "ssh-test");
  const marker = crypto.randomUUID(), offline = join(dir, "offline");
  let transport: ReturnType<typeof faultTransport>;
  let workerShell = false;
  let calls = 0, messages = 0;
  const recovery: string[] = [];
  const inFlight = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const team: boolean[][] = [];
  const prompts: string[][] = [];
  const rules: number[][] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0, ...native?.listener,
    async fetch(req) {
      const path = new URL(req.url).pathname;
      if (native && path.endsWith("/oauth/token")) return native.exchange(req);
      if (!path.endsWith("/messages")) return Response.json({});
      native?.inspect(req);
      messages++;
      const body: any = await req.json();
      if (!body.stream) return Response.json({ id: "msg_aux", type: "message", role: "assistant", model: body.model,
        content: [{ type: "text", text: "Fixture" }], stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 } });
      if (!body.tools?.length || body.output_config?.format) return stream(body.model);
      // Claude can combine adjacent user turns in the model context. Count
      // requests by the newest marker, not mentions in the restored history.
      const turn = JSON.stringify(body.messages.findLast((m: any) => m.role === "user") ?? "").match(/TEST_RECOVERY_\w+/g)?.at(-1);
      if (turn) {
        recovery.push(turn);
        if (turn === "TEST_RECOVERY_QUOTA") return Response.json({
          type: "error", error: { type: "rate_limit_error", message: "You've hit your 5-hour limit · resets 6am" },
        }, { status: 429, headers: { "x-should-retry": "false" } });
        if (turn === "TEST_RECOVERY_BUSY") {
          inFlight.resolve();
          await release.promise;
        }
        const history = JSON.stringify(body.messages.slice(0, -1));
        return stream(body.model, undefined, history.includes("write worker.txt") ? "continued" : "lost history");
      }
      const reply = await workers?.parallel(body.messages);
      if (reply) return stream(body.model, undefined, reply);
      const system = JSON.stringify(body.system ?? "");
      prompts.push(system.match(/PASEO_(NEW|LOAD)/g) ?? []);
      team.push([system.includes("TEAM_MEMBER_ONLY"), body.tools.some((t: any) => ["Agent", "Task", "TeamCreate"].includes(t.name))]);
      rules.push(["COMMON_WORKER_RULE", "CLAUDE_WORKER_RULE", "NEW_WORKER_RULE", "CENTER_ONLY_RULE"]
        .map(rule => system.split(rule).length - 1));
      if (++calls === 1 && mode === "linux runtime") {
        // Drop SSH after the first prompt, before returning a tool request.
        await transport.cut();
        await Bun.sleep(250);
      }
      if (calls === 2) return stream(body.model, {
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
    // CI supplies the release pin. A local SDK smoke test uses its bundled
    // executable, whose version may differ from the supported center CLI.
    const expected = process.env.CLI_REMOTE_TEST_CLAUDE_VERSION ?? parseVersion(
      Bun.spawnSync([cli, "--version"], { cwd: host, env: { HOME: host, PATH: process.env.PATH } }).stdout.toString());
    expect(expected).toBeTruthy();
    const external = native ? native.install(host, cli, binary!, expected!) :
      mode === "linux runtime" ? linuxFixture(host, join(dir, "runtime"), expected!) : undefined;
    const launcher = process.env.CLI_REMOTE_TEST_CC_LAUNCHER;
    if (external && !native && launcher) {
      // Run the real unprivileged launcher against the loopback Messages
      // fixture. The disposable wrapper is the only file removed below.
      symlinkSync(realpathSync(cli), join(host, ".local/bin/claude"));
      writeFileSync(external.launcher, `#!/bin/sh
export ANTHROPIC_BASE_URL=http://127.0.0.1:${server.port}
export ANTHROPIC_API_KEY=mock CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1 CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION=false
exec ${quote(realpathSync(launcher))} "$@"
`);
    } else if (!native) writeFileSync(join(host, ".local/bin/claude"), `#!/bin/sh
echo "$PPID" >> "$HOME/claude-parents"
if [ -n "$SSH_CONNECTION$SSH_CLIENT$SSH_TTY$SSH_AUTH_SOCK" ]; then
  touch "$HOME/inherited-login"
fi
export ANTHROPIC_BASE_URL=http://127.0.0.1:${server.port}
export ANTHROPIC_API_KEY=mock CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1 CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION=false
exec ${quote(cli)} "$@"
`, { mode: 0o700 });
    const env = { PASEO_WORKSPACE_ID: "test-workspace", CLI_REMOTE_DOWNLOAD: "ssh", PATH: binary ? "/usr/bin:/bin" : process.env.PATH, HOME: home, SHELL: "/bin/bash",
      ...(shared ? memberEnv : {}), WORKER_TEST_MARKER: marker, CLI_REMOTE_HOST: target, CLI_REMOTE_SSH: ssh, ...(shared ? {} : { CLI_REMOTE_DAEMON: "off" }) };
    if (process.env.CLI_REMOTE_TEST_SSH === "1") {
      daemon = await loopback(dir, host, process.env.PATH!);
      env.CLI_REMOTE_SSH = daemon.ssh + " -S none -o HostName=127.0.0.1";
    }
    if (shared) {
      transport = faultTransport(dir, env.CLI_REMOTE_SSH);
      env.CLI_REMOTE_SSH = transport.wrapper;
    }
    if (!shared) {
      // Direct SSH bypasses the daemon, but still negotiates the center Lite release.
      mkdirSync(join(host, ".config/cli-remote"), { recursive: true });
      writeFileSync(join(host, ".config/cli-remote/machine.json"), JSON.stringify({ role: "center" }));
      writeFileSync(join(host, ".local/bin/cli-remoted"), `#!/bin/sh\nexec ${entry.map(quote).join(" ")} daemon "$@"\n`, { mode: 0o700 });
    }
    const daemonPids = new Set<string>();
    const start = () => {
      const install = daemonControl(host, env.PATH!, "install");
      expect(install.exitCode, install.stderr.toString()).toBe(0);
      daemonPids.add(readFileSync(join(host, ".cli-remote/daemon.pid"), "utf8").trim());
    };
    const restart = () => {
      writeFileSync(offline, "");
      start();
      rmSync(offline);
    };
    if (shared) start();
    const history = external ? historyFixture(host, home, target, work) : undefined;
    const doctor = Bun.spawnSync([...entry, "claude", "doctor"], {
      cwd: work, env,
    });
    if (external) {
      expect(doctor.stdout.toString(), doctor.stderr.toString()).toContain("runtime: linux");
      expect(doctor.stdout.toString()).toContain("project visibility verified");
      const report = Bun.spawnSync([...entry, "runtime", "check", "cc", "--json"], {
        cwd: host, env: { HOME: host, SHELL: "/bin/bash", PATH: env.PATH },
      });
      expect(report.exitCode, report.stdout.toString() + report.stderr.toString()).toBe(0);
      expect(JSON.parse(report.stdout.toString())).toMatchObject({ namespace: "verified", version: "verified", daemon: "ready" });
      const maintenance = (...args: string[]) => Bun.spawnSync([...entry, "cc", "--cli", ...args], { cwd: work, env });
      const auth = maintenance("auth", "status");
      expect(auth.success).toBeTrue();
      expect(JSON.parse(auth.stdout.toString()).configDirectory).toBe("/home/claude/.claude");
      expect(maintenance("--version").success).toBeFalse();
      expect(Bun.spawnSync([...entry, "cc", "doctor"], { cwd: work, env: { ...env, CLI_REMOTE_DAEMON: "off" } }).success).toBeFalse();
    }
    expect(doctor.stdout.toString()).toContain("AGENTS.md");
    expect(doctor.stdout.toString()).not.toContain("COMMON_WORKER_RULE");
    expect(doctor.exitCode, doctor.stderr.toString()).toBe(0);
    expect(doctor.stdout.toString()).toContain("remote claude: " + expected);
    expect(doctor.stdout.toString()).toContain(shared ? "transport: cli-remoted" : "transport: direct SSH");
    native?.expire();
    history?.empty();
    let sessionId: string;
    let approvalCut = false;
    const acp = client("cc", work, env, async () => {
      if (shared && !external && !approvalCut) {
        approvalCut = true;
        await transport.whileOffline(() =>
          until("Claude approval disconnect", () => connections(work, env)[0]?.state === "reconnecting"));
      }
      return true;
    }, shared ? ["--mode", "acceptEdits"] : []);
    try {
      const init = await acp.call("initialize", { protocolVersion: 1, clientCapabilities: {} });
      expect(init.agentCapabilities?._meta?.cliRemoteSessionPolicy).toBe(shared ? 1 : undefined);
      expect(init.agentCapabilities?._meta?.cliRemoteAppendPrompt).toBe(1);
      expect(init.agentCapabilities?.sessionCapabilities?.rewind).toBeUndefined();
      await expect(acp.call("session/rewind")).rejects.toThrow("Unsupported session operation");
      const opened = await acp.call("session/new", { cwd: work, mcpServers: [],
        ...(!shared && { _meta: { cliRemoteAppendPrompt: "PASEO_NEW" } }) });
      sessionId = opened.sessionId;
      if (shared) {
        expect(opened.configOptions.find((o: any) => o.category === "mode").currentValue).toBe("acceptEdits");
        await acp.call("session/set_config_option", { sessionId, configId: "mode", value: "default" });
      }
      if (shared) expect(daemonControl(host, env.PATH!, "status").stdout.toString()).toContain("running");
      const result = await acp.call("session/prompt", { sessionId, prompt: [{ type: "text", text: "write worker.txt" }] });
      expect(result.stopReason).toBe("end_turn");
      expect(connections(work, env)).toMatchObject([{ backend: "cc", state: "connected", transport: shared ? "daemon" : "ssh" }]);
      history?.check("cc", sessionId, 1);
      if (shared && !external) {
        expect(approvalCut).toBeTrue();
        expect(connections(work, env)[0].reconnects).toBe(1);
      }
      expect(calls).toBe(3);
      if (shared) expect(team[0]).toEqual([true, false]);
      else expect(prompts[0]).toEqual(["PASEO_NEW"]);
      expect(rules[0]).toEqual([1, Number(shared), 0, 0]);
      expect(workerShell).toBeTrue();
      expect(acp.events).toContain("session/request_permission");
      expect(readFileSync(join(work, "worker.txt"), "utf8")).toBe("local write");
      const records = [...new Bun.Glob(`**/${sessionId}.jsonl`).scanSync({ cwd: home, absolute: true, dot: true })];
      expect(records.length).toBe(1);
      if (external) {
        expect(connections(work, env)[0].reconnects).toBe(1);
        const daemonDir = join(host, ".cli-remote");
        const { instances } = await ask({ status: true }, daemonDir);
        expect(instances).toHaveLength(1);
        expect(instances[0]).not.toHaveProperty("attachKey");
        const socket = connect(join(daemonDir, "daemon.sock"));
        try {
          const reply = new Promise<any>((resolve, reject) => {
            socket.on("error", reject);
            readLine(socket, line => line ? resolve(JSON.parse(line)) : reject(new Error("no response")));
          });
          socket.write(encodeMsg({ type: "hello", protocol: PROTOCOL, id: instances[0].id, out: 0,
            centerId: readFileSync(join(host, ".config/cli-remote/node-id"), "utf8").trim(), steal: true }));
          expect(await reply).toMatchObject({ type: "error", code: "refused" });
        } finally { socket.destroy(); }
        // A different node ID with the identical absolute project path may
        // start its own conversation while the first writer is still live.
        const second = join(dir, "second-worker");
        mkdirSync(second);
        const peer = client("cc", work, { ...env, HOME: second }, false);
        try {
          await peer.call("initialize", { protocolVersion: 1, clientCapabilities: {} });
          expect((await peer.call("session/list", { cwd: work })).sessions).toBeEmpty();
          await expect(peer.call("session/load", { sessionId, cwd: work, mcpServers: [] })).rejects.toThrow(/unknown session/);
          await expect(peer.call("session/new", { cwd: work, mcpServers: [], _meta: {
            claudeCode: { options: { resume: sessionId } },
          } })).rejects.toThrow(/unsupported external/);
          const next = await peer.call("session/new", { cwd: work, mcpServers: [] });
          const owner = (id: string) => readFileSync(join(host, ".cli-remote/cc-owners", id), "utf8");
          expect(owner(next.sessionId)).not.toBe(owner(sessionId));
          if (workers) {
            const ids = [sessionId, next.sessionId];
            await Promise.all([acp, peer].map(async (worker, i) => {
              const turn = await worker.call("session/prompt", {
                sessionId: ids[i], prompt: [{ type: "text", text: workers.prompts[i] }],
              });
              expect(turn.stopReason).toBe("end_turn");
              expect(worker.messages.join("")).toContain(workers.replies[i]);
              expect(worker.messages.join("")).not.toContain(workers.replies[1-i]);
            }));
            workers.cancelWhenReceived(() => peer.send({ method: "session/cancel", params: { sessionId: next.sessionId } }));
            const cancelled = await peer.call("session/prompt", {
              sessionId: next.sessionId, prompt: [{ type: "text", text: workers.cancelPrompt }],
            });
            expect(cancelled.stopReason).toBe("cancelled");
            expect(peer.messages.join("")).not.toContain("unexpected completion");
          }
        } finally { await peer.close(); }
      }
      // A second client cannot restore (or upload over) a live writer. The
      // normal load below also checks that closing it releases ownership.
      const competitor = client("cc", work, env, false);
      try {
        await competitor.call("initialize", { protocolVersion: 1, clientCapabilities: {} });
        await expect(competitor.call("session/load", { sessionId, cwd: work, mcpServers: [] }))
          .rejects.toThrow(/session busy|lock unavailable|exited with code 75/i);
        expect(calls).toBe(3);
      } finally { await competitor.close(); }
      if (shared && !external) {
        // Never submit an offline prompt after the client has cancelled it.
        await transport!.whileOffline(async () => {
          await until("Claude offline", () => connections(work, env)[0]?.state === "reconnecting");
          const held = acp.call("session/prompt", { sessionId, prompt: [{ type: "text", text: "TEST_RECOVERY_HELD" }] });
          acp.send({ method: "session/cancel", params: { sessionId } });
          expect((await Promise.race([held, Bun.sleep(1200).then(() => ({ stopReason: "blocked" }))])).stopReason).toBe("cancelled");
        });
        await until("Claude back online", () => connections(work, env)[0]?.state === "connected");
        expect(recovery).toEqual([]);
        // No explicit session/load. A missing local mirror must block resume
        // even if the center knows this UUID. Never create an empty session.
        const prompt = () => acp.call("session/prompt", { sessionId, prompt: [{ type: "text", text: "TEST_RECOVERY_FIRST" }] });
        const file = records[0]!;
        restart();
        renameSync(file, file + ".hidden");
        await expect(prompt()).rejects.toThrow(/Cannot verify the original Claude session/);
        expect(recovery).toEqual([]);
        renameSync(file + ".hidden", file);
        acp.messages.length = 0;
        // Cancelling while the query is being restored must prevent delivery.
        // The same text submitted deliberately afterwards is a new turn.
        const cancelled = prompt();
        acp.send({ method: "session/cancel", params: { sessionId } });
        expect((await cancelled).stopReason).toBe("cancelled");
        expect(recovery).toEqual([]);
        expect((await prompt()).stopReason).toBe("end_turn");
        expect(recovery).toEqual(["TEST_RECOVERY_FIRST"]);
        expect(acp.messages).toEqual(["continued"]);
      }
    } finally {
      await acp.close();
    }
    if (!shared) {
      // SSH can close before the remote process has finished exiting. Check
      // the actual writer lock before testing a fresh client, without ever
      // removing it or retrying an ACP request.
      const lock = join(host, ".cli-remote/cc-locks", sessionId);
      expect(existsSync(lock)).toBeTrue();
      const released = Bun.spawn(["/usr/bin/flock", "-w", "5", lock, "/bin/true"]);
      expect(await released.exited).toBe(0);
    }
    const other = client("cc", home, env, false);
    try {
      await other.call("initialize", { protocolVersion: 1, clientCapabilities: {} });
      const list = await other.call("session/list");
      expect(list.sessions).toBeEmpty();
      for (const method of ["session/load", "session/resume", "session/fork", "session/delete"]) {
        await expect(other.call(method, { sessionId, cwd: home, mcpServers: [] })).rejects.toThrow(/unknown session|unsupported external Claude operation/);
      }
      await expect(other.call("session/new", { cwd: work, mcpServers: [] })).rejects.toThrow("wrong project");
      // ACP v1 also accepts a legacy resume request via session/new.
      await expect(other.call("session/new", { cwd: home, mcpServers: [],
        _meta: { claudeCode: { options: { resume: sessionId } } } }))
        .rejects.toThrow(/unknown session|unsupported external Claude operation/);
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
      await resumed.call("session/load", { sessionId, cwd: work, mcpServers: [],
        ...(!shared && { _meta: { cliRemoteAppendPrompt: "PASEO_LOAD" } }) });
      await resumed.call("session/prompt", { sessionId, prompt: [{ type: "text", text: "write denied.txt" }] });
      history?.check("cc", sessionId, 2);
      if (shared) expect(team[3]).toEqual([true, false]);
      else expect(prompts[3]).toEqual(["PASEO_LOAD"]);
      expect(rules[3]).toEqual([1, Number(shared), 1, 0]);
      expect(resumed.events).toContain("session/request_permission");
      expect(existsSync(join(work, "denied.txt"))).toBeFalse();
      if (external && !native) {
        const prompt = (text: string) => resumed.call("session/prompt", { sessionId, prompt: [{ type: "text", text }] });
        resumed.messages.length = 0;
        await expect(prompt("TEST_RECOVERY_QUOTA")).rejects.toThrow(/5-hour limit.*resets 6am/);
        expect(resumed.messages).toEqual([]);
        // Only the worker ACP process and the native history survive.
        restart();
        for (let i = 0; i < 60 && connections(work, env)[0]?.reason !== "gone"; i++) await Bun.sleep(75);
        expect(connections(work, env)[0]?.reason).toBe("gone");
        expect((await prompt("TEST_RECOVERY_NEW")).stopReason).toBe("end_turn");
        expect(resumed.messages).toEqual(["continued"]);
        expect(connections(work, env)[0]?.state).toBe("connected");
        const busy = prompt("TEST_RECOVERY_BUSY").catch((e: Error) => e.message);
        await inFlight.promise;
        restart();
        expect(await busy).toContain("not resent");
        release.resolve();
        expect((await prompt("TEST_RECOVERY_NEXT")).stopReason).toBe("end_turn");
        expect(recovery).toEqual(["TEST_RECOVERY_QUOTA", "TEST_RECOVERY_NEW", "TEST_RECOVERY_BUSY", "TEST_RECOVERY_NEXT"]);
        expect(resumed.messages).toEqual(["continued", "continued"]);
        history?.check("cc", sessionId, 4);
      }
      if (!shared) {
        const legacy = await resumed.call("session/new", { cwd: work, mcpServers: [],
          _meta: { cliRemoteAppendPrompt: "PASEO_LOAD", claudeCode: { options: { resume: sessionId } } } });
        expect(legacy.sessionId).toBe(sessionId);
      }
      if (shared) await (await requestReload(host))();
    } finally {
      await resumed.close();
    }
    if (external) {
      const transcripts = [...new Bun.Glob(`projects/*/${sessionId}.jsonl`).scanSync({ cwd: join(external.env, ".claude") })];
      expect(transcripts).toHaveLength(1);
      expect(transcripts[0]!.split("/")[1]).toMatch(/^[a-f0-9]{64}$/);
      expect(existsSync(join(host, ".claude/projects"))).toBeFalse();
      expect(existsSync(join(external.env, "inherited-login"))).toBeFalse();
      workers!.check();
    } else if (shared) {
      const parents = readFileSync(join(host, "claude-parents"), "utf8").trim().split("\n");
      expect(parents.length).toBeGreaterThanOrEqual(3);
      expect(new Set(parents)).toEqual(daemonPids);
      expect(existsSync(join(host, "inherited-login"))).toBeFalse();

    }
    if (shared) {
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
      // Older bundled SDK executables still resolve these aliases to 5.5.
      if (expected === "2.1.354") {
        expect(a.models).toContainEqual(expect.objectContaining({ id: "opus", label: "Opus 5.6" }));
        expect(a.models).toContainEqual(expect.objectContaining({ id: "sonnet", label: "Sonnet 5.6" }));
      }
      expect(a.models.find((m: any) => m.id === "opus").defaultThinkingOptionId).toBe("high");
      expect(await catalog(work)).toEqual(a);
      rmSync(local);
      const changed = await catalog(work);
      expect(changed.defaultModel).toBe("sonnet");
      expect(changed.models.find((m: any) => m.id === "sonnet").defaultThinkingOptionId).toBe("low");
      expect(messages).toBe(before);
      if (external) {
        rmSync(external.launcher);
        const stopped = Bun.spawnSync([...entry, "cc", "doctor"], { cwd: work, env });
        expect(stopped.exitCode).not.toBe(0);
        const inactive = Bun.spawnSync([...entry, "sessions", "--backend", "cc", "--all", "--json"], { cwd: work, env });
        expect(JSON.parse(inactive.stdout.toString()).sessions).toBeEmpty();
        await expect(catalog(work)).rejects.toThrow();
      }
      expect(existsSync(join(host, "inherited-login"))).toBeFalse();
    }
  } finally {
    release.resolve();
    if (shared) daemonControl(host, process.env.PATH!, "stop");
    await daemon?.stop();
    server.stop(true);
    rmSync(dir, { recursive: true, force: true });
  }
}, binary ? 150_000 : 60_000);
