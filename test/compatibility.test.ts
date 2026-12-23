import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PROTOCOL_VERSION } from "@agentclientprotocol/sdk";
import baseline from "../compatibility.json";
import historyWeb from "../history-web/package.json";
import pkg from "../package.json";
import plugin from "../paseo-plugin/paseo-plugin.json";
import pluginPackage from "../paseo-plugin/package.json";
import pluginLock from "../paseo-plugin/package-lock.json";
import { candidates, compatible, jointCandidates, scan } from "../scripts/upstreams";
import { assess, parseVersion, versionService, workerCodex } from "../src/compatibility";
import { requireGrok } from "../src/grok/capabilities";

const { cli, bundled, sources, paseo } = baseline;

test("CLI stays on 0.x.x and the independently versioned Paseo plugin stays on 1.x.x", () => {
  expect(pkg.version).toMatch(/^0\.\d+\.\d+$/);
  expect(historyWeb.version).toBe(pkg.version);
  expect(pluginPackage.version).toMatch(/^1\.\d+\.\d+$/);
  expect(pluginLock.version).toBe(pluginPackage.version);
  expect(pluginLock.packages[""].version).toBe(pluginPackage.version);
});

test("release dependencies and ACP patches track the compatibility manifest", () => {
  const candidate = JSON.parse(process.env.CANDIDATE_VERSIONS || "{}");
  for (const [name, version] of Object.entries(bundled)) {
    expect((pkg.dependencies as Record<string, string>)[name]).toBe(candidate[name] ?? version);
  }
  expect(workerCodex).toBe(candidate[cli.codex.npm] ?? cli.codex.tested);
  for (const acp of ["@agentclientprotocol/claude-agent-acp", "@agentclientprotocol/codex-acp"] as const)
    expect(Object.keys(pkg.patchedDependencies)).toContain(acp + "@" + pkg.dependencies[acp]);
  expect(plugin.requirements.paseo).toBe(">=" + paseo.minimum);
  const pluginSdk = candidate["@getpaseo/plugin"] ?? paseo.tested;
  expect(pluginPackage.devDependencies["@getpaseo/plugin"]).toBe(pluginSdk);
  expect(pluginLock.packages["node_modules/@getpaseo/plugin"].version).toBe(pluginSdk);
});

test("classify a known mismatch independently from failed probes and untested versions", () => {
  expect(parseVersion("2.1.340 (Claude Code)")).toBe("2.1.340");
  expect(parseVersion("cli-remote/0.177.4 (Linux)")).toBe("0.177.4");
  expect(parseVersion("v1.2.3-beta.1")).toBe("1.2.3-beta.1");
  expect(parseVersion("unavailable")).toBeUndefined();
  expect(assess("cc", { version: cli.cc.tested }).status).toBe("verified");
  expect(assess("cc", { version: "2.1.347" }, true).status).toBe("untested");
  expect(assess("cc", { version: "3.0.0" }).status).toBe("untested");
  expect(assess("cc", { version: "3.0.0" }, true).status).toBe("untested");
  expect(assess("codex", { version: "0.1.0" }, true).status).toBe("incompatible");
  expect(assess("codex", { version: workerCodex }, true).status).not.toBe("incompatible");
  expect(assess("grok", { version: cli.grok.tested }, false).status).toBe("incompatible");
  expect(assess("grok", { missing: true }).status).toBe("incompatible");
  expect(assess("grok", {}, true).status).toBe("untested");
});

test("daemon coalesces version reads, detects upgraded binaries and retries failed reads", async () => {
  const dir = mkdtempSync(join(tmpdir(), "version-check-"));
  try {
    const version = versionService({ PATH: dir }, dir);
    const install = (statement: string) => writeFileSync(join(dir, "claude"),
      '#!/bin/sh\n[ "$1" = --version ] || exit 1\necho probe >> calls\n' + statement + '\n', { mode: 0o700 });
    expect(await version("cc")).toEqual({ missing: true });
    install("echo 2.1.340");
    await Promise.all([version("cc"), version("cc")]);
    expect(await version("cc")).toEqual({ version: "2.1.340" });
    install("echo v2.1.346");
    expect(await version("cc")).toEqual({ version: "2.1.346" });
    install("exit 1");
    expect((await version("cc")).version).toBeUndefined();
    expect((await version("cc")).version).toBeUndefined();
    expect(await Bun.file(join(dir, "calls")).text()).toBe("probe\n".repeat(4));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("Grok requires both a blocking deny hook and session recovery", () => {
  const reply = { protocolVersion: PROTOCOL_VERSION, _meta: { currentWorkingDirectory: "/center" },
    agentCapabilities: { loadSession: true, mcpCapabilities: { http: true }, _meta: {
      "x.ai/hooks": { blockingEvents: ["pre_tool_use"], decisions: ["deny"] },
    } } };
  requireGrok(reply, "/center");
  expect(() => requireGrok(reply, "/other")).toThrow();
  reply.agentCapabilities.loadSession = false;
  expect(() => requireGrok(reply, "/center")).toThrow();
  reply.agentCapabilities.loadSession = true;
  reply.agentCapabilities._meta["x.ai/hooks"].decisions = ["allow"];
  expect(() => requireGrok(reply, "/center")).toThrow();
});

test("monitor only stages changed groups and rejects unexpected upstream metadata", () => {
  const versions = { ...bundled, ...sources, grok: cli.grok.public, [cli.dsh.npm]: cli.dsh.tested, [cli.cc.npm]: cli.cc.tested,
    [cli.codex.npm]: cli.codex.tested, "@getpaseo/plugin": paseo.tested, "@getpaseo/cli": paseo.tested };
  expect(candidates(versions)).toEqual([]);
  expect(candidates({ ...versions, [cli.dsh.npm]: "0.3.0-rc.3" }).map(g => g.group)).toEqual(["dsh"]);
  expect(candidates({ ...versions, [cli.cc.npm]: "9.1.1", grok: "3.1.1" }).map(g => g.group)).toEqual(["claude", "grok"]);
  const sdk = "@anthropic-ai/claude-agent-sdk";
  const updates = candidates({ ...versions, [cli.cc.npm]: "9.1.1", [sdk]: "9.1.2" });
  expect(updates.map(row => row.group)).toEqual(["claude", "claude-adapter"]);
  expect(updates[0].versions).toEqual({ [cli.cc.npm]: "9.1.1" });
  expect(updates[1].versions).toMatchObject({ [cli.cc.npm]: cli.cc.tested, [sdk]: "9.1.2" });
  expect(() => candidates({ ...versions, grok: "1.2.3\nfoo" })).toThrow();
  expect(() => candidates({ ...versions, "AkaraChen/cc-remote": "main" })).toThrow();
});

test("joint candidates respect both SDK ranges, exact pins and the tested floor", async () => {
  const claude = "@agentclientprotocol/claude-agent-acp", codex = "@agentclientprotocol/codex-acp";
  const sdk = "@agentclientprotocol/sdk", agent = "@anthropic-ai/claude-agent-sdk";
  const pinnedAgent = bundled[agent];
  const newerAgent = pinnedAgent.replace(/\d+$/, patch => String(Number(patch) + 1));
  const found = { ...bundled, [claude]: "0.120.0", [codex]: "2.17.0", [sdk]: "2.17.0", [agent]: newerAgent, [cli.codex.npm]: "0.179.0" };
  const ranges = { [claude]: { [sdk]: "2.16.0", [agent]: pinnedAgent },
    [codex]: { [sdk]: "~2.16.0", [cli.codex.npm]: "^0.178.0" } };
  const result = await jointCandidates(found, ranges, async () => ["0.178.0", "0.178.1", "0.178.2-beta.1"]);
  expect(result.selected).toMatchObject({ [sdk]: "2.16.0", [agent]: pinnedAgent, [cli.codex.npm]: "0.178.1" });
  expect(compatible(["2.14.0"], ["^2.0.0"], "2.15.0")).toBeUndefined();
  ranges[codex][sdk] = "~2.17.0";
  expect((await jointCandidates(found, ranges)).selected).toBeUndefined();
});

test("a failed lookup leaves unrelated candidates and compatible joint upgrades available", async () => {
  const sdk = "@agentclientprotocol/sdk", agent = "@anthropic-ai/claude-agent-sdk";
  const pins: Record<string, string> = { ...bundled, ...sources, grok: cli.grok.public,
    [cli.cc.npm]: "2.1.399", [cli.codex.npm]: cli.codex.tested, "@getpaseo/plugin": paseo.tested, "@getpaseo/cli": paseo.tested,
    "@agentclientprotocol/claude-agent-acp": "0.120.0", "@agentclientprotocol/codex-acp": "2.17.0", [sdk]: "2.16.0" };
  const result = await scan(async name => {
    if (name === cli.dsh.npm) throw new Error("offline");
    if (name === "@getpaseo/cli") return "0.1.0";
    return pins[name];
  }, async () => ({ dependencies: { [sdk]: "2.16.0", [agent]: bundled[agent], [cli.codex.npm]: cli.codex.tested }, versions: {} }));
  expect(result.failures).toEqual([cli.dsh.npm]);
  expect(result.notes.join(" ")).toContain("@getpaseo/cli latest 0.1.0 is behind");
  expect(result.matrix.map(item => item.group)).toEqual(["claude", "joint"]);
});
