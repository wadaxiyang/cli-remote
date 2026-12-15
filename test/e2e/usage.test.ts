import { test, expect } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { entry } from "./client";
import { daemonControl } from "./daemon";
import { loopback } from "./loopback";
import { claudeReport, codexReport, dshReport } from "../../src/usage/report";
import { codexPackage } from "../../src/distribution/runtime";
import { cli, workerCodex } from "../../src/compatibility";

test("missing or invalid limits never imply a full remaining allowance", () => {
  expect(claudeReport({ subscription_type: null, rate_limits_available: false, rate_limits: null }).status).toBe("unavailable");
  expect(codexReport({ rateLimits: { primary: { usedPercent: null }, secondary: { usedPercent: -1 } } }).status).toBe("unavailable");
});

test("worker and center share daemon quota readings, never prompts, credentials or raw errors", async () => {
  const dir = mkdtempSync(join(tmpdir(), "remote-usage-"));
  const host = join(dir, "center"), worker = join(dir, "worker");
  const path = process.env.PATH!;
  const real = process.env.CLI_REMOTE_TEST_SSH === "1";
  const target = real ? "127.0.0.1" : "fakehost";
  let ssh: Awaited<ReturnType<typeof loopback>> | undefined;
  try {
    mkdirSync(join(worker, ".config/cli-remote"), { recursive: true });
    writeFileSync(join(worker, ".config/cli-remote/machine.json"),
      JSON.stringify({ role: "worker", host: target, lazy: true }));
    mkdirSync(join(host, ".local/bin"), { recursive: true });
    for (const name of ["claude", "codex"]) {
      writeFileSync(join(host, ".local/bin", name),
        `#!/bin/sh
if [ "$1" = "--version" ]; then echo "${name === "claude" ? cli.cc.tested : workerCodex} (private-metadata)"; exit 0; fi
exec "${process.execPath}" --no-env-file "${import.meta.dir}/usage-vendor.ts" "$@"\n`, { mode: 0o700 });
    }
    writeFileSync(join(host, ".local/bin/dsh"), `#!/bin/sh
if [ "$1" = "--version" ]; then echo "${cli.dsh.tested}"; exit 0; fi
exec "${process.execPath}" --no-env-file "${import.meta.dir}/usage-vendor.ts" "$@"
`, { mode: 0o700 });
    writeFileSync(join(host, ".local/bin/grok"), `#!/bin/sh
if [ "$1" = "--version" ]; then echo "grok 99.1.0"; exit 0; fi
if [ "$1" = agent ]; then exec "${process.execPath}" --no-env-file "${import.meta.dir}/usage-vendor.ts" "$@"; fi
[ "$1 $2" = "usage --json" ] || exit 1
printf 1 >> "$HOME/grok-usage"
if [ -e "$HOME/network" ]; then echo "private-account ECONNRESET" >&2; exit 1; fi
if [ -e "$HOME/login" ]; then echo "private-account grok login" >&2; exit 1; fi
if [ -e "$HOME/malformed" ]; then echo "private-account"; exit 0; fi
echo '{"status":"ok","plan":"Premium","period":"weekly","usedPercent":43.369,"resetsAt":null,"account":"private-account"}'
`, { mode: 0o700 });
    if (real) ssh = await loopback(dir, host, path);
    const command = async (home: string, ...args: string[]) => {
      const child = Bun.spawn([...entry, ...args], {
        cwd: home, stdin: "ignore", stdout: "pipe", stderr: "pipe",
        env: { HOME: home, PATH: path, FAKE_HOST_HOME: host, CLI_REMOTE_SSH: ssh?.ssh ?? join(import.meta.dir, "fakessh") },
      });
      const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
      expect(out + err).not.toContain("private-");
      return { out, err, code };
    };
    const run = (home: string, ...args: string[]) => command(home, "usage", ...args);
    expect(daemonControl(host, path, "install").success).toBe(true);
    mkdirSync(join(host, ".config/cli-remote"), { recursive: true });
    writeFileSync(join(host, ".config/cli-remote/machine.json"), JSON.stringify({ role: "center" }));
    const result = await run(worker, "--json");
    expect(result.err).toBe("");
    expect(result.code).toBe(0);
    const workerId = readFileSync(join(worker, ".config/cli-remote/node-id"), "utf8").trim();
    const record = JSON.parse(readFileSync(join(host, ".cli-remote/workers", workerId + ".json"), "utf8"));
    expect(Object.keys(record).sort()).toEqual(["arch", "hostname", "id", "lastSeen", "version"]);
    const { cc, codex } = JSON.parse(result.out);
    expect(JSON.parse(result.out).grok.windows[0]).toMatchObject({ label: "Weekly", remainingPct: 56.63 });
    const { dsh } = JSON.parse(result.out);
    expect(dsh.windows).toEqual([]);
    expect(dsh.totals).toEqual([{ currency: "CNY", balance: "10.134", formatted: "¥10.13" }]);
    expect(dsh.balances).toEqual([
      { kind: "recharge", currency: "CNY", balance: "10.129", formatted: "¥10.12" },
      { kind: "bonus", currency: "CNY", balance: "5e-3", formatted: "<¥0.01" },
    ]);
    expect((await run(host, "dsh")).out).toContain("¥10.12 (CNY)");
    expect((await run(worker, "dsh")).out).toContain("<¥0.01 (CNY)");
    expect(readFileSync(join(host, "wallet-calls"), "utf8")).toBe("1");
    expect(cc.plan).toBe("max");
    expect(cc.windows.map((w: any) => w.remainingPct)).toEqual([79.8, 20, 0]);
    expect(codex.windows.map((w: any) => w.remainingPct)).toEqual([65, 0, 100]);
    expect(codex.windows[0].resetsAt).toBe(cc.windows[0].resetsAt);
    expect(codex.windows[1].durationSeconds).toBe(604800);
    expect((await run(host, "cc")).out).toContain("79.8% left");
    expect((await run(worker, "codex", "--host", target)).out).toContain("35% used");
    const calls = () => readFileSync(join(host, "calls"), "utf8").trimEnd().split("\n").map(s => s.trimEnd());
    const pid = readFileSync(join(host, ".cli-remote/daemon.pid"), "utf8");
    expect(calls().sort()).toEqual(["initialize", "get_usage true", "initialize", "initialized", "account/rateLimits/read"]
      .map(method => pid + " " + method).sort());
    await Promise.all([run(host, "codex", "--refresh"), run(host, "codex", "--refresh")]);
    expect(calls().filter(c => c.includes("rateLimits/read"))).toHaveLength(2);
    writeFileSync(join(host, "weekly"), "");
    const weekly = JSON.parse((await run(worker, "--refresh", "--json")).out);
    for (const backend of ["cc", "codex"]) {
      expect(weekly[backend].windows).toHaveLength(1);
      expect(weekly[backend].windows[0]).toMatchObject({ label: "Weekly", durationSeconds: 604800, summary: true });
      expect(weekly[backend].windows[0].id).toBe((backend === "cc" ? cc : codex).windows[1].id);
    }
    const text = (await run(worker)).out;
    expect(text).toContain("Weekly");
    expect(text).not.toContain("5h");
    // This center deliberately has no cached archives. Version and account
    // probes should still run independently and redact vendor output.
    const diagnostic = await command(host, "doctor", "--json");
    expect(diagnostic.code).toBe(0);
    const report = JSON.parse(diagnostic.out);
    expect(report.upstreams).toMatchObject([
      { backend: "cc", installed: cli.cc.tested, status: "verified" },
      { backend: "codex", installed: workerCodex },
      { backend: "grok", installed: "99.1.0", status: "untested" },
      { backend: "dsh", installed: cli.dsh.tested, status: "verified" },
    ]);
    expect(report.checks.find((c: any) => c.name === "linux-x64")).toMatchObject({
      result: "ok", detail: expect.stringContaining("not cached"),
    });
    const packages = join(host, ".cli-remote/packages");
    const file = join(packages, codexPackage("linux-x64").name);
    expect(existsSync(file)).toBeFalse();
    mkdirSync(packages, { recursive: true });
    writeFileSync(file, "corrupt");
    const broken = await command(host, "doctor", "--json");
    expect(broken.code).toBe(1);
    expect(JSON.parse(broken.out).checks.find((c: any) => c.name === "linux-x64").result).toBe("fail");
    expect(readFileSync(file, "utf8")).toBe("corrupt");
    if (process.env.CLI_REMOTE_TEST_BIN) {
      const pending = await command(worker, "doctor", "--backend", "codex", "--json");
      expect(pending.code, pending.err).toBe(0);
      const checks = JSON.parse(pending.out).checks;
      expect(checks).toContainEqual(expect.objectContaining({ name: "codex runtime", result: "warn" }));
      expect(checks).not.toContainEqual(expect.objectContaining({ name: "codex sandbox" }));
      expect(pending.err).not.toContain("fetching");
    }
    const project = await command(worker, "doctor", "--backend", "cc", "--json");
    expect(project.code, project.err).toBe(0);
    const single = JSON.parse(project.out);
    expect(single.upstreams.map((row: any) => row.backend)).toEqual(["cc"]);
    expect(single.checks.map((c: any) => c.name)).toEqual(["cc instructions", "ssh", "daemon", "cc", "cc account", "cc version"]);
    writeFileSync(join(host, "signed-out"), "");
    const logout = await run(worker, "dsh", "--refresh", "--json");
    expect(logout.code).toBe(1);
    expect(JSON.parse(logout.out).dsh).toEqual({ status: "unavailable", reason: "login" });
    writeFileSync(join(host, "fail"), "");
    const partial = await run(worker, "--refresh", "--json");
    expect(partial.code).toBe(0);
    expect(JSON.parse(partial.out).codex).toEqual({ status: "error", reason: "query_failed" });
    expect((await run(worker, "codex", "--json")).code).toBe(1);
    expect((await run(worker, "--host", "-option")).code).toBe(1);

    const models = (...extra: string[]) => command(worker, "models", "grok", "--json", ...extra);
    const [a, b] = await Promise.all([models(), models()]);
    expect(a.code).toBe(0);
    expect(a.out).toBe(b.out);
    const catalog = JSON.parse(a.out);
    expect(catalog.defaultModel).toBe("first");
    expect(catalog.models.map((m: any) => [m.id, m.thinkingOptions[0].id])).toEqual([
      ["default", "low"], ["first", "high"], ["second", "low"],
    ]);
    expect(catalog.modes.map((m: any) => m.id)).toEqual(["manual", "accept-edits", "auto", "full-access"]);
    expect((await models()).out).toBe(a.out);
    expect(readFileSync(join(host, "catalog-calls"), "utf8")).toBe("1");
    expect((await models("--refresh")).code).toBe(0);
    expect(readFileSync(join(host, "catalog-calls"), "utf8")).toBe("11");

    const refresh = async () => JSON.parse((await run(worker, "grok", "--refresh", "--json")).out).grok;
    const usageCalls = () => readFileSync(join(host, "grok-usage"), "utf8").length;
    const good = await refresh(), count = usageCalls();
    writeFileSync(join(host, "network"), "");
    expect(await refresh()).toEqual({ ...good, staleReason: "network" });
    expect(usageCalls()).toBe(count + 2);
    rmSync(join(host, "network"));
    writeFileSync(join(host, "login"), "");
    expect(await refresh()).toEqual({ status: "unavailable", reason: "login" });
    expect(usageCalls()).toBe(count + 3);
    rmSync(join(host, "login"));
    writeFileSync(join(host, "malformed"), "");
    expect(await refresh()).toEqual({ status: "error", reason: "protocol" });
    expect(usageCalls()).toBe(count + 4);
    expect(daemonControl(host, path, "stop").success).toBe(true);
    expect((await run(worker, "cc")).code).toBe(1);
  } finally {
    daemonControl(host, path, "stop");
    await ssh?.stop();
    rmSync(dir, { recursive: true, force: true });
  }
}, 30000);

test("DSH preserves decimal strings, currency and signed balances without inventing a quota", () => {
  const read = (amount: string) => dshReport({ status: "ready", value: [{ currency: "USD", balance: amount }], bonusWallets: [] });
  for (const [amount, formatted] of [["0E-16", "$0.00"], ["-0.001", "-$0.01"], ["-1.239", "-$1.24"],
    ["1.239", "$1.23"], ["0.29999999999999999", "$0.29"], ["1e+3", "$1,000.00"]]) {
    expect(read(amount)).toMatchObject({ status: "available", windows: [], balances: [{ balance: amount, formatted }] });
  }
  expect(read("private-data")).toEqual({ status: "error", reason: "query_failed" });
  expect(dshReport({ status: "ready", value: [], bonusWallets: [] })).toEqual({ status: "unavailable", reason: "no_quota" });
  expect(dshReport({ status: "failed" })).toEqual({ status: "error", reason: "query_failed" });
});

test("DSH totals add before rounding and never mix currencies", () => {
  const data = dshReport({ status: "ready", value: [{ currency: "CNY", balance: "128.459" }],
    bonusWallets: [{ currency: "CNY", balance: "0.101" }, { currency: "USD", balance: "1e-3" }] });
  expect(data).toMatchObject({ status: "available", totals: [
    { currency: "CNY", balance: "128.56", formatted: "¥128.56" },
    { currency: "USD", balance: "0.001", formatted: "<$0.01" },
  ] });
});
