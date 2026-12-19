import review from "./review.mjs" with { type: "text" };
import { execFile } from "node:child_process";
import { join } from "node:path";
import { promisify } from "node:util";
import { parseVersion } from "../compatibility";
import { atomicWrite } from "../distribution/files";

const disabled = [
  "tool-bash", "tool-pwsh", "tool-jobs", "tool-fs", "tool-fs-search", "tool-workflow",
  "tool-subagent", "tool-subagent-fork", "tool-agent-team", "tool-subagent-control",
  "tool-skill", "tool-plugin-manager", "skill-filesystem", "agent-instructions",
  "session-title-llm", "llm-deepseek",
];
const config = { provider: "deepseek-account", model: "deepseek-flash" };
const overlay = [...disabled.map(id => ({ id, disabled: true })), { id: "acp", config }];

type Entry = { id: string; name?: string; disabled?: unknown; config?: typeof config };

// Validate the composed profile, including the user's ACP layer. A renamed or
// newly enabled project tool must stop startup before any session is opened.
const allowed = new Set([
  "tool-call-timeout-policy", "tool-registry-native", "tool-web", "tool-todo", "tool-goal", "compaction-tool-result-pruner",
]);
function restricted(entries: Entry[]) {
  const byId = new Map(entries.map(e => [e.id, e]));
  const acp = byId.get("acp")?.config;
  return byId.size === entries.length && acp?.provider === config.provider && acp.model === config.model &&
    disabled.every(id => byId.get(id)?.disabled === true) &&
    entries.every(e => {
      if (e.disabled === true) return true;
      // The Web profile's desktop plugins do not use the tool- prefix.
      if (e.name?.startsWith("@deepseek-ai/dsh-cua") || e.name === "@deepseek-ai/dsh-computer-use") return false;
      if (!e.id.startsWith("tool-") && !e.name?.startsWith("@deepseek-ai/dsh-tool-")) return true;
      return !!e.name?.startsWith("@deepseek-ai/dsh-") && allowed.has(e.name.slice("@deepseek-ai/dsh-".length));
    });
}

export async function prepare(cwd = process.cwd(), env: NodeJS.ProcessEnv = process.env, bin = Bun.which("dsh")) {
  if (!bin) return { reason: "missing" } as const;
  const patch = join(cwd, "cli-remote.patch.yml");
  const args = ["--profile", "acp", "--patch", patch];
  const run = (args: string[]) => promisify(execFile)(bin, args, { cwd, env, timeout: 10000 });
  try {
    const version = parseVersion((await run(["--version"])).stdout);
    // This DSH distribution ships Auto Review but does not include it in
    // the ACP profile. Unknown versions keep the worker rules until verified.
    const adapter = join(cwd, "cli-remote-review.mjs");
    const enable = version === "0.3.0-rc.2" || version === "0.3.0-rc.4";
    if (enable) atomicWrite(adapter, review);
    const extra = enable ? [{ insert: [
      { id: "auto-review", name: "@deepseek-ai/dsh-experimental-auto-review" },
      { id: "cli-remote-review", name: adapter },
    ] }] : [];
    atomicWrite(patch, Bun.YAML.stringify([...overlay, ...extra], null, 2));
    const { stdout } = await run([...args, "--dump-config"]);
    const entries = Bun.YAML.parse(stdout) as Entry[];
    if (restricted(entries)) {
      const autoReview = enable && entries.some(e => e.id === "auto-review" &&
        e.name === "@deepseek-ai/dsh-experimental-auto-review" && !e.disabled);
      return { bin, args, version, autoReview };
    }
  } catch { /* The resolved profile and CLI errors may contain center secrets. */ }
  return { reason: "profile" } as const;
}
