import { afterAll, describe, expect, test } from "bun:test";
import type { PermissionMode } from "@anthropic-ai/claude-agent-sdk";
import { SessionModeManager, startModeUnderPolicy } from "@agentclientprotocol/claude-agent-acp";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cli } from "../../src/compatibility";
import { remote } from "../../src/claude/options";
import { invalidateProbeCache, probeHost } from "../../src/claude/ssh";

const dir = mkdtempSync(join(tmpdir(), "cli-remote-probe-"));
const wsDir = join(dir, "ws");
const localHome = join(dir, "local-home");
mkdirSync(wsDir, { recursive: true });
mkdirSync(localHome, { recursive: true });
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const quoteSh = (s: string) => `'${s.replaceAll("'", `'\\''`)}'`;

type MockSshOpts = {
  uid?: number;
  sandbox?: string;
  daemonVersion?: string;
  claudeVersion?: string;
  exitCode?: number;
  rawOutput?: string;
  sleepSec?: number;
  logCmds?: boolean;
};

function makeMockSsh(name: string, opts: MockSshOpts = {}) {
  const base = join(dir, name);
  const fakeHome = join(base, "home");
  const binDir = join(base, "bin");
  mkdirSync(join(fakeHome, ".local/bin"), { recursive: true });
  mkdirSync(binDir, { recursive: true });

  const cmdLog = opts.logCmds ? join(base, "cmds.log") : undefined;
  const sshPath = join(base, "mockssh");

  const writeExec = (path: string, content: string) => {
    writeFileSync(path, content);
    chmodSync(path, 0o755);
  };

  if (opts.sleepSec !== undefined) {
    writeExec(sshPath, `#!/bin/sh\nexec sleep ${opts.sleepSec}\n`);
  } else if (opts.exitCode !== undefined) {
    const log = cmdLog ? `printf '%s\\n' "$3" >> ${quoteSh(cmdLog)}\n` : "";
    writeExec(sshPath, `#!/bin/sh\n${log}exit ${opts.exitCode}\n`);
  } else if (opts.rawOutput !== undefined) {
    const rawFile = join(base, "raw.out");
    writeFileSync(rawFile, opts.rawOutput);
    const log = cmdLog ? `printf '%s\\n' "$3" >> ${quoteSh(cmdLog)}\n` : "";
    writeExec(sshPath, `#!/bin/sh\n${log}cat ${quoteSh(rawFile)}\n`);
  } else {
    writeExec(join(binDir, "id"), `#!/bin/sh\necho ${opts.uid ?? 1000}\n`);
    if (opts.daemonVersion) {
      writeExec(
        join(fakeHome, ".local/bin/cli-remoted"),
        `#!/bin/sh\nif [ "$1" = "version" ]; then echo ${quoteSh(opts.daemonVersion)}; elif [ "$1" = "attach" ]; then echo '{"type":"error","code":"refused","message":"fixture unavailable"}'; fi\n`,
      );
    }
    if (opts.claudeVersion) {
      writeExec(
        join(binDir, "claude"),
        `#!/bin/sh\nif [ "$1" = "--version" ]; then echo ${quoteSh(opts.claudeVersion)}; fi\n`,
      );
    }
    const log = cmdLog ? `printf '%s\\n' "$3" >> ${quoteSh(cmdLog)}\n` : "";
    const sandboxLine = opts.sandbox !== undefined ? `export IS_SANDBOX=${quoteSh(opts.sandbox)}` : "unset IS_SANDBOX";
    writeExec(
      sshPath,
      `#!/bin/sh\n${log}export HOME=${quoteSh(fakeHome)}\nexport PATH=${quoteSh(`${binDir}:/usr/bin:/bin`)}\n${sandboxLine}\nexec sh -c "$3"\n`,
    );
  }

  return {
    sshPath,
    readCmds: () => (cmdLog && existsSync(cmdLog) ? readFileSync(cmdLog, "utf8").trimEnd().split("\n").filter(Boolean) : []),
  };
}

async function withEnv(
  vars: { CLI_REMOTE_SSH?: string; CLI_REMOTE_DAEMON?: string; CLI_REMOTE_CACHE_DIR?: string },
  fn: () => Promise<void>,
) {
  const prevSsh = Bun.env.CLI_REMOTE_SSH;
  const prevDaemon = Bun.env.CLI_REMOTE_DAEMON;
  const prevLegacy = Bun.env.CC_REMOTE_DAEMON;
  const prevCache = Bun.env.CLI_REMOTE_CACHE_DIR;
  try {
    if (vars.CLI_REMOTE_SSH === undefined) delete Bun.env.CLI_REMOTE_SSH;
    else Bun.env.CLI_REMOTE_SSH = vars.CLI_REMOTE_SSH;
    delete Bun.env.CC_REMOTE_DAEMON;
    if (vars.CLI_REMOTE_DAEMON === undefined) delete Bun.env.CLI_REMOTE_DAEMON;
    else Bun.env.CLI_REMOTE_DAEMON = vars.CLI_REMOTE_DAEMON;
    if (vars.CLI_REMOTE_CACHE_DIR === undefined) delete Bun.env.CLI_REMOTE_CACHE_DIR;
    else Bun.env.CLI_REMOTE_CACHE_DIR = vars.CLI_REMOTE_CACHE_DIR;
    await fn();
  } finally {
    if (prevSsh === undefined) delete Bun.env.CLI_REMOTE_SSH;
    else Bun.env.CLI_REMOTE_SSH = prevSsh;
    if (prevLegacy !== undefined) Bun.env.CC_REMOTE_DAEMON = prevLegacy;
    if (prevDaemon === undefined) delete Bun.env.CLI_REMOTE_DAEMON;
    else Bun.env.CLI_REMOTE_DAEMON = prevDaemon;
    if (prevCache === undefined) delete Bun.env.CLI_REMOTE_CACHE_DIR;
    else Bun.env.CLI_REMOTE_CACHE_DIR = prevCache;
  }
}

describe("probeHost", () => {
  test("detects non-root user without daemon", async () => {
    const mock = makeMockSsh("nonroot-nodaemon", { uid: 1000 });
    await withEnv({ CLI_REMOTE_SSH: mock.sshPath }, async () => {
      const res = await probeHost("nonroot-host", true);
      expect(res.root).toBe(false);
      expect(res.sandbox).toBe(false);
      expect(res.version).toBeUndefined();
      expect(res.ms).toBeGreaterThanOrEqual(0);
    });
  });

  test("detects root user without sandbox or daemon", async () => {
    const mock = makeMockSsh("root-nosandbox-nodaemon", { uid: 0 });
    await withEnv({ CLI_REMOTE_SSH: mock.sshPath }, async () => {
      const res = await probeHost("root-host", true);
      expect(res.root).toBe(true);
      expect(res.sandbox).toBe(false);
      expect(res.version).toBeUndefined();
    });
  });

  test("detects root user with IS_SANDBOX=1 and treats non-1 as unsandboxed", async () => {
    const sandboxed = makeMockSsh("root-sandbox-1", { uid: 0, sandbox: "1" });
    await withEnv({ CLI_REMOTE_SSH: sandboxed.sshPath }, async () => {
      const res = await probeHost("root-sandbox", true);
      expect(res.root).toBe(true);
      expect(res.sandbox).toBe(true);
      expect(res.version).toBeUndefined();
    });

    const unsandboxed = makeMockSsh("root-sandbox-0", { uid: 0, sandbox: "0" });
    await withEnv({ CLI_REMOTE_SSH: unsandboxed.sshPath }, async () => {
      const res = await probeHost("root-sandbox-zero", true);
      expect(res.root).toBe(true);
      expect(res.sandbox).toBe(false);
    });
  });

  test("detects root user together with daemon version in one probe", async () => {
    const mock = makeMockSsh("root-daemon", { uid: 0, daemonVersion: "0.1.0 (protocol 1)", logCmds: true });
    await withEnv({ CLI_REMOTE_SSH: mock.sshPath }, async () => {
      const res = await probeHost("root-daemon-host", true);
      expect(res.root).toBe(true);
      expect(res.sandbox).toBe(false);
      expect(res.version).toBe("0.1.0 (protocol 1)");
      expect(mock.readCmds()).toHaveLength(1);
    });
  });

  test("returns root: undefined on SSH error, malformed output, or timeout", async () => {
    const failMock = makeMockSsh("ssh-fail", { exitCode: 255 });
    await withEnv({ CLI_REMOTE_SSH: failMock.sshPath }, async () => {
      const res = await probeHost("fail-host", true);
      expect(res.root).toBeUndefined();
      expect(res.sandbox).toBeUndefined();
      expect(res.version).toBeUndefined();
    });

    const badMock1 = makeMockSsh("bad-out-1", { rawOutput: "garbage\n" });
    await withEnv({ CLI_REMOTE_SSH: badMock1.sshPath }, async () => {
      const res = await probeHost("bad-host-1", true);
      expect(res.root).toBeUndefined();
      expect(res.sandbox).toBeUndefined();
    });

    const badMock2 = makeMockSsh("bad-out-2", { rawOutput: "notanumber\t1\t0.1.0\n" });
    await withEnv({ CLI_REMOTE_SSH: badMock2.sshPath }, async () => {
      const res = await probeHost("bad-host-2", true);
      expect(res.root).toBeUndefined();
      expect(res.sandbox).toBeUndefined();
    });

    const timeoutMock = makeMockSsh("ssh-timeout", { sleepSec: 10 });
    await withEnv({ CLI_REMOTE_SSH: timeoutMock.sshPath }, async () => {
      const res = await probeHost("timeout-host", true, 150);
      expect(res.root).toBeUndefined();
      expect(res.sandbox).toBeUndefined();
      expect(res.version).toBeUndefined();
      expect(res.ms).toBeLessThan(1500);
    });
  });

  test("the default mode detects installation immediately after a missing daemon", async () => {
    const mock = makeMockSsh("late-install");
    await withEnv({ CLI_REMOTE_SSH: mock.sshPath, CLI_REMOTE_CACHE_DIR: dir }, async () => {
      expect((await probeHost("late-install")).version).toBeUndefined();
      makeMockSsh("late-install", { daemonVersion: "0.1.0 (protocol 2)" });
      expect((await probeHost("late-install")).version).toBe("0.1.0 (protocol 2)");
    });
  });

  test("CLI_REMOTE_DAEMON=off does not pollute daemon-enabled cache", async () => {
    const mock = makeMockSsh("cache-isolation", { uid: 0, daemonVersion: "0.1.0 (protocol 1)", logCmds: true });

    await withEnv({ CLI_REMOTE_SSH: mock.sshPath, CLI_REMOTE_DAEMON: "off" }, async () => {
      const firstOff = await probeHost("cache-iso-host", false);
      expect(firstOff.root).toBe(true);
      expect(firstOff.sandbox).toBe(false);
      expect(firstOff.version).toBeUndefined();

      const secondOff = await probeHost("cache-iso-host", false);
      expect(secondOff.root).toBe(true);
      expect(secondOff.version).toBeUndefined();
      expect(mock.readCmds()).toHaveLength(1);
      expect(mock.readCmds()[0]).not.toContain("cli-remoted");
    });

    await withEnv({ CLI_REMOTE_SSH: mock.sshPath }, async () => {
      const firstOn = await probeHost("cache-iso-host", false);
      expect(firstOn.root).toBe(true);
      expect(firstOn.sandbox).toBe(false);
      expect(firstOn.version).toBe("0.1.0 (protocol 1)");

      const secondOn = await probeHost("cache-iso-host", false);
      expect(secondOn.version).toBe("0.1.0 (protocol 1)");
      expect(mock.readCmds()).toHaveLength(2);
      expect(mock.readCmds()[1]).toContain("cli-remoted version");
    });
  });

  test("reads wrapper header line 2 without executing cli-remoted", async () => {
    const mock = makeMockSsh("wrapper-header", { uid: 0 });
    const marker = join(dir, "wrapper-header/executed.marker");
    const wrapper = join(dir, "wrapper-header/home/.local/bin/cli-remoted");
    writeFileSync(wrapper, `#!/bin/sh\n# cli-remoted 0.1.0 protocol=2\ntouch ${quoteSh(marker)}\nexit 99\n`);
    chmodSync(wrapper, 0o755);

    await withEnv({ CLI_REMOTE_SSH: mock.sshPath }, async () => {
      const res = await probeHost("header-host", true);
      expect(res.root).toBe(true);
      expect(res.version).toBe("0.1.0 (protocol 2)");
      expect(existsSync(marker)).toBe(false);
    });
  });

  test("persists disk cache across processes and clears via invalidateProbeCache", async () => {
    const cacheDir = mkdtempSync(join(dir, "probe-cache-"));
    const mock = makeMockSsh("disk-cache", { uid: 1000, daemonVersion: "0.1.0 (protocol 2)", logCmds: true });

    await withEnv({ CLI_REMOTE_SSH: mock.sshPath, CLI_REMOTE_CACHE_DIR: cacheDir }, async () => {
      const first = await probeHost("disk-host", false);
      expect(first.version).toBe("0.1.0 (protocol 2)");
      expect(mock.readCmds()).toHaveLength(1);

      const env: Record<string, string | undefined> = {
        ...process.env,
        CLI_REMOTE_SSH: mock.sshPath,
        CLI_REMOTE_CACHE_DIR: cacheDir,
      };
      delete env.CLI_REMOTE_DAEMON;
      const proc = Bun.spawn(
        [process.execPath, "-e", 'import { probeHost } from "./src/claude/ssh.ts"; console.log(JSON.stringify(await probeHost("disk-host", false)));'],
        { cwd: join(import.meta.dir, "../.."), env, stdout: "pipe", stderr: "pipe", stdin: "ignore" },
      );
      const [code, stdout] = await Promise.all([proc.exited, new Response(proc.stdout).text()]);
      expect(code).toBe(0);
      expect(JSON.parse(stdout).version).toBe("0.1.0 (protocol 2)");
      expect(mock.readCmds()).toHaveLength(1);

      invalidateProbeCache("disk-host");
      const after = await probeHost("disk-host", false);
      expect(after.version).toBe("0.1.0 (protocol 2)");
      expect(mock.readCmds()).toHaveLength(2);
    });
  });
});

describe("remote(host)", () => {
  test("disables allowDangerouslySkipPermissions and downgrades bypassPermissions on remote root without sandbox", async () => {
    const mock = makeMockSsh("remote-root", { uid: 0, daemonVersion: "0.1.0 (protocol 2)" });
    await withEnv({ CLI_REMOTE_SSH: mock.sshPath }, async () => {
      const transform = remote("remote-root-host");

      const bypassed = await transform({
        cwd: wsDir,
        allowDangerouslySkipPermissions: true,
        permissionMode: "bypassPermissions",
      });
      expect(bypassed.allowDangerouslySkipPermissions).toBe(false);
      expect(bypassed.permissionMode).toBe("default");
      expect(bypassed.env?.IS_SANDBOX).toBeUndefined();

      for (const mode of ["acceptEdits", "plan", "dontAsk", "auto", "default"] as const) {
        const res = await transform({
          cwd: wsDir,
          allowDangerouslySkipPermissions: true,
          permissionMode: mode,
        });
        expect(res.allowDangerouslySkipPermissions).toBe(false);
        expect(res.permissionMode).toBe(mode);
      }
    });
  });

  test("still disables allowDangerouslySkipPermissions on remote root when CLI_REMOTE_DAEMON=off", async () => {
    const mock = makeMockSsh("remote-root-daemon-off", { uid: 0 });
    await withEnv({ CLI_REMOTE_SSH: mock.sshPath, CLI_REMOTE_DAEMON: "off" }, async () => {
      const res = await remote("remote-root-off-host")({
        cwd: wsDir,
        allowDangerouslySkipPermissions: true,
        permissionMode: "bypassPermissions",
      });
      expect(res.allowDangerouslySkipPermissions).toBe(false);
      expect(res.permissionMode).toBe("default");
    });
  });

  test("preserves bypass options for non-root or IS_SANDBOX=1", async () => {
    const nonRoot = makeMockSsh("remote-nonroot", { uid: 1000, daemonVersion: "0.1.0 (protocol 2)" });
    await withEnv({ CLI_REMOTE_SSH: nonRoot.sshPath }, async () => {
      const res = await remote("remote-nonroot-host")({
        cwd: wsDir,
        allowDangerouslySkipPermissions: true,
        permissionMode: "bypassPermissions",
      });
      expect(res.allowDangerouslySkipPermissions).toBe(true);
      expect(res.permissionMode).toBe("bypassPermissions");
    });

    const sandboxedRoot = makeMockSsh("remote-root-sandboxed", { uid: 0, sandbox: "1", daemonVersion: "0.1.0 (protocol 2)" });
    await withEnv({ CLI_REMOTE_SSH: sandboxedRoot.sshPath }, async () => {
      const res = await remote("remote-root-sandboxed-host")({
        cwd: wsDir,
        allowDangerouslySkipPermissions: true,
        permissionMode: "bypassPermissions",
      });
      expect(res.allowDangerouslySkipPermissions).toBe(true);
      expect(res.permissionMode).toBe("bypassPermissions");
    });
  });

  test("rejects a failed probe by default and preserves direct mode with daemon off", async () => {
    const failedProbe = makeMockSsh("remote-fail", { exitCode: 255 });
    await withEnv({ CLI_REMOTE_SSH: failedProbe.sshPath }, async () => {
      await expect(remote("remote-fail-host")({ cwd: wsDir })).rejects.toThrow("cli-remoted required");
    });
    await withEnv({ CLI_REMOTE_SSH: failedProbe.sshPath, CLI_REMOTE_DAEMON: "off" }, async () => {
      const res = await remote("remote-fail-host")({
        cwd: wsDir,
        allowDangerouslySkipPermissions: true,
        permissionMode: "bypassPermissions",
      });
      expect(res.allowDangerouslySkipPermissions).toBe(true);
      expect(res.permissionMode).toBe("bypassPermissions");
    });
  });

  test("skips SSH probe when CLI_REMOTE_DAEMON=off and allowDangerouslySkipPermissions is already false", async () => {
    const mock = makeMockSsh("remote-skip-probe", { uid: 0, logCmds: true });
    await withEnv({ CLI_REMOTE_SSH: mock.sshPath, CLI_REMOTE_DAEMON: "off" }, async () => {
      const res = await remote("remote-skip-host")({
        cwd: wsDir,
        allowDangerouslySkipPermissions: false,
        permissionMode: "default",
      });
      expect(res.allowDangerouslySkipPermissions).toBe(false);
      expect(mock.readCmds()).toHaveLength(0);
    });
  });
});

describe("patched claude-agent-acp", () => {
  test("remote discovery keeps upstream hooks and MCP disabled", async () => {
    const mock = makeMockSsh("discovery", { daemonVersion: "1.0" });
    await withEnv({ CLI_REMOTE_SSH: mock.sshPath }, async () => {
      const probe = await remote("probe-only")({ cwd: wsDir, persistSession: false, strictMcpConfig: true,
        settings: { disableAllHooks: true }, mcpServers: {} });
      expect(probe.mcpServers).toEqual({});
      expect(probe.hooks).toBeUndefined();
      expect(probe.spawnClaudeCodeProcess).toBeFunction();
    });
  });

  test("patched ACP probes keep upstream credential helper restrictions", async () => {
    const entry = join(import.meta.dir, "../../node_modules/@agentclientprotocol/claude-agent-acp/dist/claude-cli.js");
    const { cliProbeOptions } = await import(entry);
    const opts = cliProbeOptions(undefined, undefined, { apiKeyHelper: "user-helper" });
    expect(opts.settings).toMatchObject({
      apiKeyHelper: "user-helper", customHeadersHelper: "", proxyAuthHelper: "",
      awsCredentialExport: "", awsAuthRefresh: "", gcpAuthRefresh: "", otelHeadersHelper: "",
      disableAllHooks: true,
    });
    expect(cliProbeOptions().settings.apiKeyHelper).toBe("");
    expect(opts.managedSettings.allowManagedHooksOnly).toBeTrue();
  });

  test("intercepts v1, v2, and known-models query() calls before writer tracking and forwards effective mode/bypass", () => {
    const pkgRoot = join(import.meta.dir, "../../node_modules/@agentclientprotocol/claude-agent-acp");
    const cliSrc = readFileSync(join(pkgRoot, "dist/claude-cli.js"), "utf8");
    expect(cliSrc).toContain("export function setQueryOptionsTransform(transform)");
    expect(cliSrc).toContain("export async function transformQueryOptions(options)");

    const v1Src = readFileSync(join(pkgRoot, "dist/v1/acp-agent.js"), "utf8");
    const v1TransformIdx = v1Src.indexOf("const effectiveOptions = await transformQueryOptions(options);");
    const v1TrackIdx = v1Src.indexOf("this.sessionWriters.trackProcesses(effectiveOptions)");
    expect(v1TransformIdx).toBeGreaterThan(-1);
    expect(v1TrackIdx).toBeGreaterThan(v1TransformIdx);
    expect(v1Src).toContain("options: effectiveOptions,");
    expect(v1Src).toContain("const effectiveMode = effectiveOptions.permissionMode ?? initialPermissionMode;");
    expect(v1Src).toContain("const effectiveAllowBypass = allowBypass && effectiveOptions.allowDangerouslySkipPermissions !== false;");
    expect(v1Src).toContain("allowBypass: effectiveAllowBypass,");
    expect(v1Src).toContain("mode: effectiveMode,");
    expect(v1Src).toContain("startedIn: effectiveMode,");

    const v2Src = readFileSync(join(pkgRoot, "dist/v2/agent.js"), "utf8");
    expect(v2Src).toContain("const effectiveOptions = await transformQueryOptions(options);");
    expect(v2Src).toContain("q = query({ prompt: input, options: effectiveOptions });");
    expect(v2Src).toContain("const effectiveMode = effectiveOptions.permissionMode ?? mode;");
    expect(v2Src).toContain("const effectiveAllowBypass = allowBypass && effectiveOptions.allowDangerouslySkipPermissions !== false;");
    expect(v2Src).toContain("startModeUnderPolicy({ allowBypass: effectiveAllowBypass, allowAuto, mode: effectiveMode, builtInDefault }");
    expect(v2Src).toContain("SessionConfig.start(sessionId, q, { ...startMode, startedIn: effectiveMode }");

    const modelsSrc = readFileSync(join(pkgRoot, "dist/known-models.js"), "utf8");
    expect(modelsSrc).toContain("const probeOptions = await transformQueryOptions({");
  });

  test("SessionModeManager and startModeUnderPolicy keep bypassPermissions disabled when allowBypass is false", async () => {
    const manager = new SessionModeManager({
      getSession: () => undefined,
      sessionEndedMessage: "ended",
      updateConfigOption: async () => {},
      sessionUpdate: async () => {},
      logError: () => {},
    });

    const syncedModes: PermissionMode[] = [];
    const query = {
      setPermissionMode: async (mode: PermissionMode) => {
        syncedModes.push(mode);
        return { mode };
      },
    };

    const disabledDefault = await manager.initialize({
      query,
      requestedMode: "default",
      currentModelId: "claude-sonnet-4-5",
      allowBypass: false,
      allowAuto: true,
    });
    expect(disabledDefault.modes.currentModeId).toBe("default");
    expect(disabledDefault.modes.availableModes.map((m) => m.id)).toEqual(["default", "acceptEdits", "plan", "auto"]);
    expect(syncedModes).toEqual([]);

    const disabledBypass = await manager.initialize({
      query,
      requestedMode: "bypassPermissions",
      currentModelId: "claude-sonnet-4-5",
      allowBypass: false,
      allowAuto: true,
    });
    expect(disabledBypass.modes.currentModeId).toBe("default");
    expect(disabledBypass.modes.availableModes.map((m) => m.id)).not.toContain("bypassPermissions");
    expect(syncedModes).toEqual(["default"]);

    const enabled = await manager.initialize({
      query,
      requestedMode: "default",
      currentModelId: "claude-sonnet-4-5",
      allowBypass: true,
      allowAuto: true,
    });
    expect(enabled.modes.availableModes.map((m) => m.id)).toContain("bypassPermissions");

    const unchangedPolicy = startModeUnderPolicy(
      { allowBypass: false, allowAuto: true, mode: "default", builtInDefault: false },
      { explicit: "bypassPermissions" },
      { atStart: {}, withPolicy: {} },
      { error: () => {} },
    );
    expect(unchangedPolicy).toEqual({ allowBypass: false, allowAuto: true, mode: "default", builtInDefault: false });

    const updatedPolicy = startModeUnderPolicy(
      { allowBypass: false, allowAuto: true, mode: "default", builtInDefault: false },
      { explicit: "bypassPermissions" },
      { atStart: {}, withPolicy: { permissions: { defaultMode: "acceptEdits" }, disableAutoMode: "disable" } },
      { error: () => {} },
    );
    expect(updatedPolicy).toEqual({ allowBypass: false, allowAuto: false, mode: "default", builtInDefault: false });
  });
});

describe("doctor", () => {
  const mainTs = join(import.meta.dir, "../../src/main.ts");

  async function runDoctor(sshPath: string, mode: "default" | "off" | "force" = "default") {
    const env: Record<string, string | undefined> = { ...process.env, HOME: localHome, CLI_REMOTE_SSH: sshPath };
    delete env.CC_REMOTE_DAEMON;
    if (mode === "default") delete env.CLI_REMOTE_DAEMON;
    else env.CLI_REMOTE_DAEMON = "off";
    const proc = Bun.spawn([process.execPath, mainTs, "cc", "--host", "doctor-host", ...(mode === "force" ? ["--daemon"] : []), "doctor"], {
      env,
      stdout: "pipe",
      stderr: "pipe",
      stdin: "ignore",
    });
    const [code, stdout, stderr] = await Promise.all([
      proc.exited,
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ]);
    return { code, stdout, stderr };
  }

  test("reports remote root with bypassPermissions disabled, IS_SANDBOX=1, and omits for non-root", async () => {
    const rootNoSandbox = makeMockSsh("doctor-root", { uid: 0, claudeVersion: cli.cc.tested + " (Claude Code)" });
    const r1 = await runDoctor(rootNoSandbox.sshPath, "off");
    expect(r1.code).toBe(0);
    expect(r1.stdout).toContain("remote user: root (bypassPermissions disabled)");
    expect(r1.stdout).toContain("daemon:");
    expect(r1.stdout).toContain("ok");

    const rootSandbox = makeMockSsh("doctor-root-sandbox", { uid: 0, sandbox: "1", claudeVersion: cli.cc.tested + " (Claude Code)" });
    const r2 = await runDoctor(rootSandbox.sshPath, "off");
    expect(r2.code).toBe(0);
    expect(r2.stdout).toContain("remote user: root (IS_SANDBOX=1)");
    expect(r2.stdout).toContain("daemon:");
    expect(r2.stdout).toContain("ok");

    const nonRoot = makeMockSsh("doctor-nonroot", { uid: 1000, claudeVersion: cli.cc.tested + " (Claude Code)" });
    const r3 = await runDoctor(nonRoot.sshPath, "off");
    expect(r3.code).toBe(0);
    expect(r3.stdout).not.toContain("remote user:");
    expect(r3.stdout).toContain("daemon:");
    expect(r3.stdout).toContain("ok");

    expect(r3.stdout).toContain("transport: direct SSH");
  });

  test("a missing daemon blocks Claude by default and --daemon overrides off", async () => {
    const missing = makeMockSsh("no-service", { claudeVersion: cli.cc.tested, logCmds: true });
    for (const mode of ["default", "force"] as const) {
      const result = await runDoctor(missing.sshPath, mode);
      expect(result.code).toBe(1);
      expect(result.stderr).toContain("cli-remoted required");
    }
    expect(missing.readCmds().join(" ")).not.toContain("claude --version");
    await withEnv({ CLI_REMOTE_SSH: missing.sshPath, CLI_REMOTE_CACHE_DIR: dir }, async () => {
      await expect(remote("missing-daemon")({ cwd: wsDir })).rejects.toThrow("cli-remoted required");
    });
  });

  test("doctor checks a real attach instead of trusting only a version banner", async () => {
    const broken = makeMockSsh("doctor-attach-error", {
      uid: 1000,
      daemonVersion: "0.1.0 (protocol 2)",
      claudeVersion: cli.cc.tested + " (Claude Code)",
      logCmds: true,
    });
    const result = await runDoctor(broken.sshPath);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("could not run claude via cli-remoted");
    expect(broken.readCmds().at(-1)).toContain("cli-remoted attach");
  });
});
