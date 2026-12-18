import { runtimeIdentity } from "../claude/runtime";
import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { Readable, Writable } from "node:stream";
import {
  ClientApp, ndJsonStream, PROTOCOL_VERSION, RequestError, type SessionConfigOption,
} from "@agentclientprotocol/sdk";
import { modeOption } from "../worker-acp/permissions";
import { grokProfile, requireGrok } from "../grok/capabilities";
import { selfCmd } from "../platform";
import { prepareCatalog } from "../claude/catalog";
import { scopeSchema, type Scope } from "../claude/model-settings";
import { classify, failure } from "./errors";
import { cachedQuery, target, type Target } from "./query";

function selection(options: SessionConfigOption[], id: string) {
  const opt = options.find(o => o.id === id);
  if (opt?.type !== "select") return;
  const rows = opt.options.flatMap(o => "options" in o ? o.options : [o]);
  return {
    current: opt.currentValue,
    choices: rows.map(o => ({ id: o.value, label: o.name, description: o.description ?? undefined })),
  };
}

async function probe({ binary, env }: Target, signal: AbortSignal, cwd: string, cc: boolean) {
  const [cmd, ...args] = cc ? [...selfCmd(), "--cc-catalog-acp"] : [binary, "agent", "--no-leader", "stdio"];
  const child = spawn(cmd!, args, {
    env: cc ? { ...env, CLI_REMOTE_PIN: "1", CLAUDE_CODE_EXECUTABLE: binary } : env,
    cwd, stdio: ["pipe", "pipe", "pipe"], signal, killSignal: "SIGKILL",
  });
  let diagnostic = "";
  child.stderr.on("data", bytes => { diagnostic = (diagnostic + bytes).slice(-4096); });
  const client = new ClientApp();
  client.onRequest("session/request_permission", () => ({ outcome: { outcome: "cancelled" as const } }));
  client.onRequest("*", () => ({ decision: "deny" }));
  client.onNotification("*", () => {});
  const conn = client.connect(ndJsonStream(Writable.toWeb(child.stdin),
    Readable.toWeb(child.stdout) as unknown as ReadableStream<Uint8Array>));
  child.on("error", () => conn.close());
  child.stdin.on("error", () => conn.close());
  try {
    const { agent } = conn;
    const init = await agent.request("initialize", { protocolVersion: PROTOCOL_VERSION, clientCapabilities: {} });
    if (!cc) requireGrok(init, cwd);
    const session = await agent.request("session/new", {
      cwd, mcpServers: [], _meta: cc ? undefined : grokProfile("Model discovery only. No tools or prompts.", true),
    });
    const options = session.configOptions ?? [];
    const initial = selection(options, "model");
    if (!initial?.choices.some(m => m.id === initial.current)) return failure("protocol");
    const models = [];
    // All switches operate on one disposable, center-local ACP session. Do
    // not send a prompt or touch the user's live sessions or workspaces.
    for (const model of initial.choices) {
      let config = options;
      if (model.id !== initial.current) {
        try {
          const result = await agent.request("session/set_config_option", {
            sessionId: session.sessionId, configId: "model", value: model.id,
          });
          config = result.configOptions;
        } catch (e) {
          // Claude returns an internal error for some listed but unavailable
          // models. Keep other models, just as the legacy Paseo probe does.
          if (e instanceof RequestError && (e.code === -32602 ||
              (cc && e.code === -32603 && classify(e.message) === "query_failed"))) continue;
          throw e;
        }
        if (selection(config, "model")?.current !== model.id) continue;
      }
      const effort = selection(config, cc ? "effort" : "reasoning_effort");
      models.push({ ...model, thinkingOptions: effort?.choices ?? [], defaultThinkingOptionId: effort?.current });
    }
    const mode = selection(cc ? options : [modeOption("auto", "grok")], "mode");
    if (!mode) return failure("protocol");
    return {
      status: "available" as const, observedAt: new Date().toISOString(), models,
      defaultModel: initial.current, modes: mode.choices, defaultMode: mode.current,
    };
  } catch (error) {
    if (signal.aborted) return failure("timeout");
    const kind = classify((error instanceof Error ? error.message : "") + " " + diagnostic);
    return failure(kind === "query_failed" ? "protocol" : kind);
  } finally {
    conn.close();
    child.stdin.end();
    child.kill();
    setTimeout(() => child.kill("SIGKILL"), 1500).unref();
  }
}

function catalog(dir: string, backend: "grok" | "cc", scope?: Scope) {
  return cachedQuery(async (t, signal) => {
    const cwd = await mkdtemp(join(dir, backend + "-catalog-"));
    try {
      if (backend === "cc") prepareCatalog(cwd, scope);
      return await probe(t, signal, cwd, backend === "cc");
    } finally { await rm(cwd, { recursive: true, force: true }); }
  }, 5 * 60_000, 20_000, undefined, () => target(backend));
}

export function catalogService(dir: string) {
  const grok = catalog(dir, "grok");
  const projects = new Map<string, ReturnType<typeof catalog>>();
  return {
    async query(backend: "cc" | "grok", refresh: boolean, input?: unknown) {
      if (backend === "grok") return grok.query(refresh);
      const scope = input === undefined ? undefined : scopeSchema.parse(input);
      const key = JSON.stringify(scope ?? null);
      let service = projects.get(key);
      if (!service) {
        if (projects.size >= 32) {
          const idle = [...projects].find(([, entry]) => !entry.busy());
          if (!idle) return failure("upstream");
          projects.delete(idle[0]);
        }
        service = catalog(dir, "cc", scope);
      }
      projects.delete(key);
      projects.set(key, service);
      const runtime = runtimeIdentity();
      const result = await service.query(refresh);
      return runtimeIdentity() === runtime ? result : failure("query_failed");
    },
    stop() {
      grok.stop();
      for (const entry of projects.values()) entry.stop();
    },
  };
}
