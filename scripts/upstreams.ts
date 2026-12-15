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
// the frozen lockfile. Retarget the existing ACP patch to catch patch drift.
export function stage(group: string, versions: Versions) {
  if (!Object.hasOwn(groups, group)) throw new Error("unknown candidate group");
  const names = groups[group as keyof typeof groups];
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
  const acp = "@agentclientprotocol/claude-agent-acp";
  const path = Object.values(pkg.patchedDependencies)[0];
  candidate.patchedDependencies = { [acp + "@" + candidate.dependencies[acp]]: path } as typeof pkg.patchedDependencies;
  writeFileSync("package.json", JSON.stringify(candidate, null, 2));
}

if (import.meta.main) {
  if (process.argv[2] === "stage") {
    stage(process.argv[3], JSON.parse(process.env.CANDIDATE_VERSIONS!));
  } else {
    const found = await Promise.all(Object.keys(upstreams).map(async name => [name, await latest(name)]));
    const matrix = candidates(Object.fromEntries(found));
    const summary = matrix.map(row => "- " + row.group + " · " + row.changes).join("\n") || "No upstream changes.";
    console.log(summary);
    if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT,
      "matrix=" + JSON.stringify({ include: matrix }) + "\nchanged=" + (matrix.length > 0) + "\n");
    if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary + "\n");
  }
}
