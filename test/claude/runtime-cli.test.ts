import { afterEach, expect, test } from "bun:test";
import { cpSync, mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { waitDaemon } from "../../src/daemon";
import { auditSettings } from "../../src/claude/audit";
import { checkEgress } from "../../src/claude/egress";
import { isolatedRuntime, prepareIsolated } from "../../src/claude/runtime";
import { linuxFixture } from "./linux-fixture";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

function fixture() {
  const center = mkdtempSync(join(tmpdir(), "runtime-command-"));
  dirs.push(center);
  const linux = linuxFixture(center, join(center, "dedicated"), "2.1.348");
  writeFileSync(linux.bin, "#!/bin/sh\nexit 99\n", { mode: 0o700 });
  const machine = join(center, ".config/cli-remote/machine.json");
  writeFileSync(machine, '{"role":"center"}');
  const run = (action: string, ...args: string[]) => Bun.spawnSync(
    [process.execPath, resolve("src/main.ts"), "runtime", action, "cc", ...args],
    { cwd: center, env: { HOME: center, PATH: "/usr/bin:/bin", CLAUDE_CODE_ENHANCED_TELEMETRY_BETA: "1" } });
  return { ...linux, center, machine, run };
}

test("runtime init preserves scopes and refuses to rebind missing or replaced identity", () => {
  const { center, env, run } = fixture();
  const before = isolatedRuntime(center)!;
  const worker = crypto.randomUUID(), host = crypto.randomUUID(), session = crypto.randomUUID();
  const binding = { runtime: before.id, worker, project: "/project" };
  const start = prepareIsolated(before, binding, ["--session-id", session], center, host);
  const state = join(env, ".claude");
  writeFileSync(join(state, "projects", start.CLAUDE_CODE_PROJECT_DIR_NAME!, session + ".jsonl"), "{}");
  const init = run("init");
  expect(init.exitCode, init.stderr.toString()).toBe(0);
  expect(isolatedRuntime(center)?.id).toBe(before.id);
  expect(isolatedRuntime(center)?.env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC).toBe("1");
  expect(run("init", "--privacy", "selective").success).toBeTrue();
  const next = isolatedRuntime(center)!;
  expect(next.id).toBe(before.id);
  expect(next.revision).not.toBe(before.revision);
  renameSync(state, state + "-old");
  cpSync(state + "-old", state, { recursive: true });
  expect(() => isolatedRuntime(center)).toThrow(/unavailable/);
  expect(run("init").success).toBeFalse();
  expect(run("init", "--rebind").success).toBeTrue();
  const restored = isolatedRuntime(center)!;
  expect(run("init", "--privacy", "standard").success).toBeTrue();
  const standard = isolatedRuntime(center)!;
  expect(standard.env.DISABLE_TELEMETRY).toBeUndefined();
  expect(standard.env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC).toBeUndefined();
  expect(standard.env.DISABLE_AUTOUPDATER).toBe("1");
  expect(prepareIsolated(restored, binding, ["--resume", session], center, host).CLAUDE_CODE_PROJECT_DIR_NAME).toBe(start.CLAUDE_CODE_PROJECT_DIR_NAME);
  const identity = join(env, ".runtime-id");
  writeFileSync(identity, "0".repeat(64) + "\n");
  expect(run("init", "--rebind").success).toBeFalse();
  rmSync(identity);
  expect(run("init", "--rebind").success).toBeFalse();
  expect(() => isolatedRuntime(center)).toThrow();
});

test("new center is selective, status stays local, failed init leaves default and disable preserves the account", () => {
  const { center, run, config, launcher, machine } = fixture();
  rmSync(config);
  const init = (file: string) => run("init", "--launcher", file, "--system-version", "2.1.348");
  expect(init("/bin/false").success).toBeFalse();
  expect(isolatedRuntime(center)).toBeUndefined();
  expect(init(launcher).success).toBeTrue();
  const first = isolatedRuntime(center)!;
  expect(first.env.DISABLE_TELEMETRY).toBe("1");
  for (const key of ["DISABLE_ERROR_REPORTING", "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC", "CLAUDE_CODE_ENHANCED_TELEMETRY_BETA"]) {
    expect(first.env[key]).toBeUndefined();
  }
  const status = JSON.parse(run("status", "--json").stdout.toString());
  expect(status).toMatchObject({ privacy: "selective", daemon: "offline", identity: "persistent" });
  const offline = run("check", "--json");
  expect(offline.success).toBeFalse();
  expect(JSON.parse(offline.stdout.toString())).toMatchObject({ namespace: "verified", version: "unchecked" });
  expect(run("disable").success).toBeFalse();
  expect(run("disable", "--yes").success).toBeTrue();
  expect(isolatedRuntime(center)).toBeUndefined();
  expect(run("init").success).toBeTrue();
  expect(isolatedRuntime(center)!.id).toBe(first.id);
  const secret = crypto.randomUUID();
  writeFileSync(join(first.env.CLAUDE_CONFIG_DIR!, "settings.json"), JSON.stringify({ env: { OTEL_EXPORTER_OTLP_HEADERS: secret } }));
  const report = run("check", "--json");
  expect(report.success).toBeFalse();
  expect(report.stdout.toString()).toContain("telemetry-export");
  expect(report.stdout.toString() + report.stderr.toString()).not.toContain(secret);
  expect(() => isolatedRuntime(center)).toThrow();
  writeFileSync(machine, '{"role":"worker","host":"example","lazy":false}');
  expect(run("disable", "--yes").success).toBeFalse();
});

test("settings audit separates opt-outs and local hooks from overrides, malicious settings and managed exporters", () => {
  const { center, env } = fixture();
  const secret = crypto.randomUUID(), dropins = join(center, "managed-settings.d");
  mkdirSync(dropins);
  writeFileSync(join(dropins, secret + ".json"), JSON.stringify({ env: { CLAUDE_CODE_ENABLE_TELEMETRY: "1" } }));
  writeFileSync(join(center, "managed-settings.json"), JSON.stringify({ env: { NODE_TLS_REJECT_UNAUTHORIZED: "0" } }));
  writeFileSync(join(env, "settings.json"), JSON.stringify({ hooks: { secret }, env: {
    DISABLE_TELEMETRY: "0", DISABLE_ERROR_REPORTING: "1", ANTHROPIC_API_KEY: secret, HOME: secret,
  } }));
  symlinkSync("/nonexistent", join(env, "settings.local.json"));
  const findings = auditSettings(env, "selective", center);
  expect(JSON.stringify(findings)).not.toContain(secret);
  expect(findings.filter(f => f.severity === "review").map(f => f.category).sort()).toEqual(["additional-opt-out", "executable-hook"]);
  expect(findings.filter(f => f.severity === "block").map(f => f.category).sort()).toEqual([
    "alternate-auth-or-api", "network-or-certificate", "policy-override", "runtime-override", "telemetry-export", "unsafe-settings",
  ]);
});

test("router diagnostics make no vendor IP inference, tolerate IPv6 notation, validate inputs and omit echo content", async () => {
  const urls: string[] = [];
  const send = async (url: URL, echo: boolean) => {
    urls.push(url.hostname);
    return echo ? '{"ip":"2001:db8::1"}' : "";
  };
  const url = "https://echo.example/ip";
  await expect(checkEgress("http://echo.example", "127.0.0.1", send)).rejects.toThrow();
  await expect(checkEgress("https://a:b@echo.example", "127.0.0.1", send)).rejects.toThrow();
  expect(urls).toHaveLength(0);
  const result = await checkEgress(url, "2001:0db8::1", send);
  expect(result).toMatchObject({ ok: true, echo: "match", vendorEgress: "unverified" });
  expect(JSON.stringify(result)).not.toContain("db8");
  expect(urls).toEqual(["api.anthropic.com", "platform.claude.com", "echo.example"]);
  expect(await checkEgress(url, "127.0.0.1", send)).toMatchObject({ ok: false, echo: "mismatch" });
  expect(await checkEgress(url, "127.0.0.1", async () => { throw new Error(); })).toMatchObject({ ok: false, echo: "unavailable" });
});

test("status reports daemon startup failure without exposing auth output", async () => {
  const { center, run, bin } = fixture();
  const secret = crypto.randomUUID();
  writeFileSync(bin, `#!/bin/sh
if [ "$1" = --version ]; then echo 2.1.348; exit 0; fi
echo '{"configDirectory":"${secret}"}'
`);
  const proc = Bun.spawn([process.execPath, resolve("src/main.ts"), "daemon", "serve"], {
    cwd: center, env: { HOME: center, PATH: "/usr/bin:/bin" }, stdout: "ignore", stderr: "pipe",
  });
  try {
    await waitDaemon(join(center, ".cli-remote"));
    const result = run("status", "--json");
    expect(result.exitCode, result.stderr.toString()).toBe(1);
    expect(JSON.parse(result.stdout.toString())).toMatchObject({
      ok: false, daemon: "unverified", startupFailure: "auth-directory-mismatch",
    });
    expect(result.stdout.toString() + result.stderr.toString()).not.toContain(secret);
  } finally {
    proc.kill();
    await proc.exited;
    expect(await new Response(proc.stderr).text()).not.toContain(secret);
  }
});
