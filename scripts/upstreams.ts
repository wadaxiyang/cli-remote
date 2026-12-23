// Discovery only uses public version metadata. Never run this in the CLI.
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import baseline from "../compatibility.json";
import pkg from "../package.json";

const { cli, sources, bundled, paseo } = baseline;
const upstreams = {
  ...bundled,
  [cli.cc.npm]: cli.cc.tested,
  [cli.codex.npm]: cli.codex.tested,
  "@getpaseo/plugin": paseo.tested,
  "@getpaseo/cli": paseo.tested,
  grok: cli.grok.public,
  [cli.dsh.npm]: cli.dsh.tested,
  ...sources,
};
const groups = {
  // A pending SDK mismatch must not prevent checking a new center CLI.
  claude: [cli.cc.npm],
  "claude-adapter": ["@anthropic-ai/claude-agent-sdk", "@agentclientprotocol/claude-agent-acp"],
  codex: [cli.codex.npm, "@agentclientprotocol/codex-acp"],
  acp: ["@agentclientprotocol/sdk"],
  dsh: [cli.dsh.npm],
  grok: ["grok", "xai-org/grok-build"],
  paseo: ["@getpaseo/plugin", "@getpaseo/cli"],
  transport: ["AkaraChen/cc-remote"],
};
const semver = /^\d+\.\d+\.\d+$/;
const dshVersion = /^\d+\.\d+\.\d+(?:-(?:alpha|beta|rc)\.\d+)?$/;
const sha = /^[a-f0-9]{40}$/;
type Versions = Record<string, string>;

function valid(name: string, version: string) {
  if (typeof version !== "string" || !(Object.hasOwn(sources, name) ? sha : name === cli.dsh.npm ? dshVersion : semver).test(version)) {
    throw new Error("invalid upstream version for " + name);
  }
  return version;
}

async function latest(name: string) {
  const github = Object.hasOwn(sources, name);
  const url = github ? `https://api.github.com/repos/${name}/commits/HEAD`
    : name === "grok" ? cli.grok.channel : `https://registry.npmjs.org/${name}/latest`;
  for (let n = 0; ; n++) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(20000),
        headers: github && process.env.GH_TOKEN ? { authorization: "Bearer " + process.env.GH_TOKEN } : {} });
      if (!res.ok) throw new Error(name + " HTTP " + res.status);
      const value = name === "grok" ? (await res.text()).trim() :
        (await res.json() as Versions)[github ? "sha" : "version"];
      return valid(name, value);
    } catch (error) {
      if (n >= 2) throw new Error("lookup failed for " + name, { cause: error });
      await Bun.sleep(1000 * (n + 1));
    }
  }
}

const claudeAcp = "@agentclientprotocol/claude-agent-acp";
const codexAcp = "@agentclientprotocol/codex-acp";
const sdk = "@agentclientprotocol/sdk";
const agent = "@anthropic-ai/claude-agent-sdk";
const codex = cli.codex.npm;
const joint = [claudeAcp, codexAcp, sdk, agent, codex];
type Ranges = Record<string, Versions>;

export function compatible(available: string[], ranges: string[], floor: string) {
  if (!ranges.every(range => typeof range === "string" && range.length)) return;
  return available.filter(v => semver.test(v) && Bun.semver.order(v, floor) >= 0 &&
    ranges.every(range => Bun.semver.satisfies(v, range))).sort((a, b) => Bun.semver.order(b, a))[0];
}

async function metadata(name: string, version?: string) {
  const res = await fetch("https://registry.npmjs.org/" + name + (version ? "/" + valid(name, version) : ""), {
    signal: AbortSignal.timeout(20000), headers: { accept: version ? "application/json" : "application/vnd.npm.install-v1+json" },
  });
  if (!res.ok) throw new Error("registry HTTP " + res.status);
  return await res.json() as { dependencies: Versions; versions: Record<string, unknown> };
}

// Start from the release baseline, never lower a pin to satisfy a candidate.
// Independent probes still run when the adapters have no common SDK.
export async function jointCandidates(found: Versions, adapters: Ranges,
  releases = async (name: string) => Object.keys((await metadata(name)).versions)) {
  const selected: Versions = { [claudeAcp]: found[claudeAcp], [codexAcp]: found[codexAcp], [cli.cc.npm]: cli.cc.tested };
  const notes: string[] = [];
  for (const dep of [sdk, agent, codex]) {
    const required = dep === agent ? [claudeAcp] : dep === codex ? [codexAcp] : [claudeAcp, codexAcp];
    const ranges = required.map(name => adapters[name][dep]);
    const floor = (upstreams as Versions)[dep];
    let version = compatible([found[dep]], ranges, floor);
    if (!version) {
      const exact = ranges.find(range => semver.test(range));
      version = compatible(exact ? [exact] : await releases(dep), ranges, floor);
      if (!version) return { notes: [...notes, dep + " has no common version at or above " + floor], selected: undefined };
      notes.push(dep + " latest " + found[dep] + " blocked by " + required.join(", ") + ", using " + version);
    }
    selected[dep] = valid(dep, version);
  }
  return { selected, notes };
}

export async function scan(lookup = latest, read = metadata) {
  const names = Object.keys(upstreams);
  const results = await Promise.allSettled(names.map(name => lookup(name)));
  const found: Versions = { ...upstreams };
  const failures: string[] = [], notes: string[] = [];
  results.forEach((r, i) => {
    const name = names[i];
    if (r.status === "rejected") return void failures.push(name);
    const candidate = valid(name, r.value);
    if (!Object.hasOwn(sources, name) && Bun.semver.order(candidate, found[name]) < 0) {
      notes.push(name + " latest " + candidate + " is behind the tested version " + found[name]);
      return;
    }
    found[name] = candidate;
  });
  const rows = candidates(found);
  const matrix = rows.filter(row => !["claude-adapter", "codex", "acp"].includes(row.group));
  if (rows.length !== matrix.length) {
    try {
      const ranges: Ranges = {};
      for (const name of [claudeAcp, codexAcp]) ranges[name] = (await read(name, found[name])).dependencies;
      const { selected, notes: reasons } = await jointCandidates(found, ranges);
      notes.push(...reasons);
      for (const row of rows) {
        if (!["claude-adapter", "codex", "acp"].includes(row.group)) continue;
        const pins = { ...upstreams, ...row.versions } as Versions;
        const accepts = (name: string, dep: string) => Bun.semver.satisfies(pins[dep], ranges[name][dep]);
        const supported = (row.group === "claude-adapter" && accepts(claudeAcp, agent) && accepts(claudeAcp, sdk)) ||
          (row.group === "codex" && accepts(codexAcp, codex) && accepts(codexAcp, sdk)) ||
          (row.group === "acp" && found[claudeAcp] === bundled[claudeAcp] && found[codexAcp] === bundled[codexAcp] &&
            accepts(claudeAcp, sdk) && accepts(codexAcp, sdk));
        if (supported) matrix.push(row);
        else notes.push("Standalone candidate held · " + row.changes);
      }
      if (selected) {
        const updates = joint.filter(name => selected[name] !== (upstreams as Versions)[name]);
        if (updates.length && !matrix.some(row => updates.every(name => row.versions[name] === selected[name]))) {
          matrix.push({ group: "joint", changes: joint.map(name => name + " " + selected[name]).join(", "), versions: selected });
        }
      }
    } catch {
      failures.push("adapter metadata");
      matrix.push(...rows.filter(row => !matrix.includes(row)));
    }
  }
  return { matrix, notes, failures };
}

export function candidates(versions: Versions) {
  return Object.entries(groups).flatMap(([group, names]) => {
    const updates = names.filter(name => valid(name, versions[name]) !== (upstreams as Versions)[name]);
    if (!updates.length) return [];
    const changes = updates.map(name => name + " " + (upstreams as Versions)[name] + " → " + versions[name]).join(", ");
    const selected = Object.fromEntries(names.map(n => [n, versions[n]]));
    if (group === "claude-adapter") selected[cli.cc.npm] = cli.cc.tested;
    return [{ group, changes, versions: selected }];
  });
}

// Only called in the disposable Actions checkout. The release job always uses
// the frozen lockfile. Retarget both ACP patches to catch patch drift.
export function stage(group: string, versions: Versions) {
  if (group !== "joint" && !Object.hasOwn(groups, group)) throw new Error("unknown candidate group");
  const names = group === "joint" ? joint : groups[group as keyof typeof groups];
  for (const name of names) valid(name, versions[name]);
  if (group === "paseo") {
    const file = "paseo-plugin/package.json";
    const plugin = JSON.parse(readFileSync(file, "utf8"));
    for (const n of names) plugin.devDependencies[n] = versions[n];
    writeFileSync(file, JSON.stringify(plugin, null, 2));
    return;
  }
  const candidate = structuredClone(pkg);
  for (const n of names) if (Object.hasOwn(candidate.dependencies, n)) {
    (candidate.dependencies as Versions)[n] = versions[n];
  }
  candidate.patchedDependencies = Object.fromEntries(Object.entries(pkg.patchedDependencies).map(([key, path]) => {
    const name = key.slice(0, key.lastIndexOf("@")) as keyof typeof pkg.dependencies;
    return [name + "@" + candidate.dependencies[name], path];
  })) as typeof pkg.patchedDependencies;
  writeFileSync("package.json", JSON.stringify(candidate, null, 2));
}

if (import.meta.main) {
  if (process.argv[2] === "stage") {
    stage(process.argv[3], JSON.parse(process.env.CANDIDATE_VERSIONS!));
  } else {
    const { matrix, notes, failures } = await scan();
    const summary = [...matrix.map(row => "- " + row.group + " · " + row.changes),
      ...notes.map(reason => "- " + reason), ...failures.map(name => "- Lookup failed · " + name)].join("\n") || "No upstream changes.";
    if (failures.length === Object.keys(upstreams).length) process.exitCode = 1;
    if (failures.length) console.warn("::warning::Partial upstream scan: " + failures.join(", "));
    console.log(summary);
    if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT,
      "matrix=" + JSON.stringify({ include: matrix }) + "\nchanged=" + (matrix.length > 0) + "\n");
    if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary + "\n");
  }
}
