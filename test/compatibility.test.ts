import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PROTOCOL_VERSION } from "@agentclientprotocol/sdk";
import baseline from "../compatibility.json";
import pkg from "../package.json";
import plugin from "../paseo-plugin/paseo-plugin.json";
import pluginPackage from "../paseo-plugin/package.json";
import pluginLock from "../paseo-plugin/package-lock.json";
import { candidates } from "../scripts/upstreams";
import { assess, parseVersion, versionService, workerCodex } from "../src/compatibility";
import { requireGrok } from "../src/grok/capabilities";

const { cli, bundled, sources, paseo } = baseline;

test("CLI stays on 0.x.x and the independently versioned Paseo plugin stays on 1.x.x", () => {
  expect(pkg.version).toMatch(/^0\.\d+\.\d+$/);
  expect(pluginPackage.version).toMatch(/^1\.\d+\.\d+$/);
  expect(pluginLock.version).toBe(pluginPackage.version);
  expect(pluginLock.packages[""].version).toBe(pluginPackage.version);
});

test("release dependencies and Claude patch track the compatibility manifest", () => {
  const candidate = JSON.parse(process.env.CANDIDATE_VERSIONS || "{}");
  for (const [name, version] of Object.entries(bundled)) {
    expect((pkg.dependencies as Record<string, string>)[name]).toBe(candidate[name] ?? version);
  }
  expect(workerCodex).toBe(candidate[cli.codex.npm] ?? cli.codex.tested);
  const acp = "@agentclientprotocol/claude-agent-acp";
  expect(Object.keys(pkg.patchedDependencies)).toContain(acp + "@" + pkg.dependencies[acp]);
  expect(plugin.requirements.paseo).toBe(">=" + paseo.minimum);
});

test("classify a known mismatch independently from failed probes and untested versions", () => {
  expect(parseVersion("2.1.340 (Claude Code)")).toBe("2.1.340");
  expect(parseVersion("cli-remote/0.177.4 (Linux)")).toBe("0.177.4");
  expect(parseVersion("v1.2.3-beta.1")).toBe("1.2.3-beta.1");
  expect(parseVersion("unavailable")).toBeUndefined();
  expect(assess("cc", { version: cli.cc.tested }).status).toBe("verified");
  expect(assess("cc", { version: "2.1.247" }, true).status).toBe("incompatible");
  expect(assess("cc", { version: "3.0.0" }).status).toBe("untested");
  expect(assess("cc", { version: "3.0.0" }, true).status).toBe("compatible");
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
