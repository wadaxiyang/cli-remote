// Inspect installed adapter entry points without executing candidate packages.
import { appendFileSync, existsSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

const acp = "@agentclientprotocol/sdk";
const claude = "@anthropic-ai/claude-agent-sdk";
const codex = "@openai/codex";
const adapters = {
  "@agentclientprotocol/claude-agent-acp": [acp, claude],
  "@agentclientprotocol/codex-acp": [acp, codex],
};

type Manifest = { name: string; version: string; dependencies?: Record<string, string> };
const read = (path: string): Manifest => JSON.parse(readFileSync(path, "utf8"));

function installed(name: string, from: string) {
  // Codex is a bin-only package. SDKs can hide package.json behind exports.
  const entry = realpathSync(Bun.resolveSync(name === codex ? name + "/package.json" : name, from));
  for (let dir = dirname(entry); dir !== dirname(dir); dir = dirname(dir)) {
    const file = join(dir, "package.json");
    if (!existsSync(file)) continue;
    const pkg = read(file);
    if (pkg.name === name) return { ...pkg, dir, entry };
  }
  throw new Error("Cannot locate manifest for " + name);
}

export function checkDependencies(root = resolve(import.meta.dir, "..")) {
  const pins = read(join(root, "package.json")).dependencies!;
  const lock = Bun.JSONC.parse(readFileSync(join(root, "bun.lock"), "utf8")) as {
    packages: Record<string, [string, ...unknown[]]>;
  };
  const rows: string[] = [], errors: string[] = [];
  const direct = (name: string) => {
    const pkg = installed(name, root);
    if (pkg.version !== pins[name] || lock.packages[name]?.[0] !== name + "@" + pins[name]) {
      errors.push(name + " root pin " + pins[name] + ", installed " + pkg.version + ", lock " + lock.packages[name]?.[0]);
    }
    return pkg;
  };
  const shared = new Map([acp, claude, codex].map(name => [name, direct(name)]));
  for (const [name, deps] of Object.entries(adapters)) {
    const adapter = direct(name);
    for (const dep of deps) {
      const range = adapter.dependencies?.[dep];
      const expected = shared.get(dep)!;
      const actual = installed(dep, dirname(adapter.entry));
      const row = name + "@" + adapter.version + " → " + dep + " " + (range ?? "undeclared") +
        " · resolved " + actual.version + " · root " + expected.version;
      rows.push(row);
      if (!range || !Bun.semver.satisfies(actual.version, range)) errors.push("Unsatisfied dependency: " + row);
      if (actual.dir !== expected.dir) errors.push("Separate installation: " + row);
    }
  }
  // Include nested copies outside the two direct adapter edges, even when
  // the current platform would not install them.
  for (const [path, [spec]] of Object.entries(lock.packages)) {
    for (const dep of shared.keys()) {
      if (path.endsWith("/" + dep)) errors.push("Duplicate in bun.lock: " + path + " → " + spec);
    }
  }
  return { rows, errors };
}

if (import.meta.main) {
  const { rows, errors } = checkDependencies();
  const report = ["### Adapter dependencies", ...rows.map(row => "- " + row),
    ...errors.map(error => "- **FAIL** " + error)].join("\n") + "\n";
  process.stdout.write(report);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, report);
  if (errors.length) process.exitCode = 1;
}
