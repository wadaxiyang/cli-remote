import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkDependencies } from "../scripts/check-dependencies";

const agent = "@anthropic-ai/claude-agent-sdk";
const protocol = "@agentclientprotocol/sdk";
const claude = "@agentclientprotocol/claude-agent-acp";
const codex = "@agentclientprotocol/codex-acp";
const cli = "@openai/codex";
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "cli-deps-"));
  dirs.push(root);
  const lock: Record<string, string[]> = {};
  const pins: Record<string, string> = {};
  function install(name: string, version: string, dependencies = {}, parent?: string) {
    const path = parent ? join(root, "node_modules", parent) : root;
    const dir = join(path, "node_modules", name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "package.json"), JSON.stringify({ name, version, dependencies, main: "entry.js" }));
    writeFileSync(join(dir, "entry.js"), 'throw new Error("do not execute modules")');
    if (!parent) pins[name] = version;
    lock[parent ? parent + "/" + name : name] = [name + "@" + version];
  }
  install(claude, "1.0.0", { [agent]: "0.3.341", [protocol]: "2.14.0" });
  install(codex, "2.15.0", { [cli]: "^0.177.4", [protocol]: "~2.14.0" });
  install(cli, "0.177.4");
  install(agent, "0.3.341");
  install(protocol, "2.14.0");
  return { install, lock, inspect() {
    writeFileSync(join(root, "package.json"), JSON.stringify({ dependencies: pins }));
    writeFileSync(join(root, "bun.lock"), JSON.stringify({ packages: lock }));
    return checkDependencies(root);
  } };
}

test("both installed adapters use the project's shared dependencies", () => {
  const report = checkDependencies();
  expect(report.rows).toHaveLength(4);
  expect(report.errors).toEqual([]);
});

test("a new root SDK does not count when Claude still loads its old nested SDK", () => {
  const project = fixture();
  project.install(agent, "0.3.346");
  project.install(agent, "0.3.341", {}, claude);
  const errors = project.inspect().errors.join("\n");
  expect(errors).toContain("Separate installation: " + claude);
  expect(errors).toContain("resolved 0.3.341 · root 0.3.346");
  expect(errors).toContain("Duplicate in bun.lock: " + claude + "/" + agent);
});

test("both adapter ranges reject an unsupported forced ACP upgrade", () => {
  const project = fixture();
  project.install(protocol, "2.15.0");
  const errors = project.inspect().errors;
  for (const name of [claude, codex]) expect(errors.join("\n")).toContain("Unsatisfied dependency: " + name);
});

test("detect equal-version copies, stale lock pins and indirect lock-only duplicates", () => {
  const project = fixture();
  project.install(protocol, "2.14.0", {}, codex);
  delete project.lock[codex + "/" + protocol];
  project.lock[cli] = [cli + "@0.177.3"];
  project.lock["other/child/" + agent] = [agent + "@0.3.339"];
  const errors = project.inspect().errors.join("\n");
  expect(errors).toContain("Separate installation: " + codex);
  expect(errors).toContain("lock " + cli + "@0.177.3");
  expect(errors).toContain("Duplicate in bun.lock: other/child/" + agent);
});
