import { consumePolicy, policy } from "../session-policy";
import type { HookCallbackMatcher, Options } from "@anthropic-ai/claude-agent-sdk";
import { bridgeAll } from "../mcp/bridge";
import { workspaceGuard } from "../platform";
import { modelSettings } from "./model-settings";
import { localMcpServers } from "./mcp";
import { LOCAL, PREFIX, READS, REMOVED, widenMatcher } from "./names";
import { environment } from "./prompt";
import { localTranscript, mirror, mirrorRoot } from "./sessions";
import { daemonEnabled, probeHost, rsh, spawner, uploadTranscript, useDaemon } from "./ssh";
import { localTools, type ToolStash } from "./tools";

type SystemPrompt = Options["systemPrompt"];
const joinParts = (...parts: (string | undefined)[]) => parts.filter(Boolean).join("\n\n");

// Claude Code otherwise reuses the original system prompt on resume, even
// when the worker has changed or removed its project instructions.
function withEnvironment(prompt: SystemPrompt, env: string, resumed: boolean): SystemPrompt {
  const snapshot = resumed ? { snapshot: false } : {};
  if (prompt === undefined) return { type: "preset", preset: "claude_code", ...snapshot, excludeDynamicSections: true, append: env };
  if (typeof prompt === "string" || Array.isArray(prompt)) {
    const value = typeof prompt === "string" ? joinParts(prompt, env) : [...prompt, env];
    return resumed ? { type: "custom", prompt: value, ...snapshot } : value;
  }
  if (prompt.type === "preset") return { ...prompt, ...snapshot, excludeDynamicSections: true, append: joinParts(prompt.append, env) };
  return { ...prompt, ...snapshot, prompt: Array.isArray(prompt.prompt) ? [...prompt.prompt, env] : joinParts(prompt.prompt, env) };
}

const widenHooks = (hooks: Options["hooks"]): Options["hooks"] => hooks && Object.fromEntries(
  Object.entries(hooks).map(([event, matchers]) => [
    event, (matchers as HookCallbackMatcher[]).map((m) => ({ ...m, matcher: widenMatcher(m.matcher) })),
  ]),
);

/** Moves every query() session onto the host over ssh while running local tools and MCP servers here. */
export function remote(host: string) {
  consumePolicy();
  return async (options: Options): Promise<Options> => {
    const cwd = options.cwd ?? process.cwd();
    // The SDK runs worker tools in this process, including after an
    // asynchronous permission round trip or a wait for the project lock.
    const root = mirrorRoot();
    const present = root && workspaceGuard("cc", root, cwd);
    const signal = options.abortController?.signal ?? new AbortController().signal;
    const check = () => {
      signal.throwIfAborted();
      if (present && !present()) throw new Error("Claude workspace changed");
      return signal;
    };
    check();
    const needProbe = daemonEnabled() || options.allowDangerouslySkipPermissions !== false;
    // Discovery queries intentionally leave hooks and MCP disabled upstream.
    // Keep the remote launcher but do not instantiate project integrations.
    const discovery = options.persistSession === false && options.strictMcpConfig === true &&
      typeof options.settings === "object" && options.settings?.disableAllHooks === true;
    const resume = options.resume, transcript = resume ? localTranscript(resume, cwd) : undefined;
    const [env, local, probe, preferences] = await Promise.all([
      environment(cwd, options.additionalDirectories ?? []),
      discovery ? {} : localMcpServers(cwd),
      needProbe ? probeHost(host) : undefined,
      resume || options.continue || typeof options.settings === "string" ? undefined : modelSettings(cwd),
    ]);
    check();
    const viaDaemon = useDaemon(probe);
    if (!process.env.CLI_REMOTE_CC_RUNTIME && transcript && resume) await uploadTranscript([...rsh(), "-T", host], resume, cwd, transcript, options.abortController?.signal);
    const forbidBypass = Boolean(probe?.root && !probe.sandbox);
    const stash: ToolStash = new Map();
    // The official CLI cannot read the worker's .claude directory. Give
    // new sessions the same model defaults the catalog saw. Leave explicit
    // ACP overrides, permissions and resumed transcripts to the adapter.
    const { model, effortLevel, maxEffortLevel, modelSettings: perModel } = preferences ?? {};
    const defaults = { ...(model && { model }), ...(effortLevel && { effortLevel }),
      ...(maxEffortLevel && { maxEffortLevel }), ...(perModel && { modelSettings: perModel }) };
    return {
      ...options,
      ...(Object.keys(defaults).length && typeof options.settings !== "string" ?
        { settings: { ...defaults, ...options.settings } } : {}),
      ...(forbidBypass ? {
        allowDangerouslySkipPermissions: false,
        ...(options.permissionMode === "bypassPermissions" ? { permissionMode: "default" as const } : {}),
      } : {}),
      pathToClaudeCodeExecutable: "claude",
      spawnClaudeCodeProcess: spawner(host, cwd, { CLAUDE_CODE_DISABLE_CLAUDE_MDS: "1" }, viaDaemon, transcript ? resume : undefined, stash),
      additionalDirectories: [],
      systemPrompt: withEnvironment(options.systemPrompt, joinParts(env, policy?.instructions), !!(resume || options.continue)),
      mcpServers: discovery ? {} : {
        ...bridgeAll({ ...local, ...options.mcpServers }, cwd, signal, check),
        cc: localTools(cwd, stash, check),
      },
      toolAliases: { ...options.toolAliases, ...Object.fromEntries(LOCAL.map((t) => [t, PREFIX + t])) },
      disallowedTools: [...(options.disallowedTools ?? []), ...REMOVED, ...(policy ? ["Agent", "Task", "TeamCreate", "SendMessage"] : [])],
      allowedTools: [...(options.allowedTools ?? []), ...READS.map((t) => PREFIX + t)],
      hooks: widenHooks(options.hooks),
      ...(options.persistSession === false ? {} : { sessionStore: mirror }),
    };
  };
}
