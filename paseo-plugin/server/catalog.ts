import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import type {
  ProviderCatalog, ProviderConfigState, ProviderConnection, ProviderEvent, ProviderInput,
  ProviderLaunch, ProviderModel, ProviderRegistration,
} from "@getpaseo/plugin/server/provider";
import { launch, run, status } from "./launch";
import { z } from "zod";
import { providerError } from "./provider-error";
import type { Backend, Connection } from "../shared/settings";

// Paseo owns persistence, request coalescing and manual refresh. Distinguish
// local bindings even when the configured command is always /usr/bin/env.
export function catalogKey(backend: Backend, read: () => Promise<Connection>): NonNullable<ProviderRegistration["getCatalogCacheKey"]> {
  return async options => {
    const c = await read();
    if (!c[backend]) return undefined;
    const plan = launch(c, backend, options.launch?.env);
    const worker = await status(c, false, plan.env);
    // Avoid per-process variables in the SDK's default environment hash.
    // A daemon restart should reuse the same catalog for the same binding.
    const { command, args, env } = plan;
    const supported = worker.features?.includes(backend + "-catalog");
    let preferences: string | undefined;
    if (backend === "cc" && supported && options.scope === "workspace" && worker.host) {
      if (!isAbsolute(options.cwd)) throw new Error("Select a project directory on the worker.");
      const key = await run(launch(c, undefined, env), ["models", "cc", "--cache-key", "--host", worker.host],
        10_000, undefined, options.cwd);
      if (!key.ok || !/^[0-9a-f]{64}$/.test(key.output)) throw new Error("Cannot read Claude project settings.");
      preferences = key.output;
    }
    return createHash("sha256").update(JSON.stringify([
      supported ? "cli-remote/catalog/6" : "cli-remote/catalog/4", backend, command, args, c[`${backend}Mode`], worker.host, worker.workerId, worker.version,
      env.HOME, env.CLI_REMOTE_SSH, env.CLI_REMOTE_DAEMON, env.CLI_REMOTE_PIN,
      ...(backend === "cc" ? [env.CC_REMOTE_HOST, env.CC_REMOTE_SSH, preferences] : []),
      options.scope === "workspace" ? options.cwd : null,
    ])).digest("hex");
  };
}

type Probe = Extract<ProviderInput, { type: "session.open" | "session.configure" }>;

// Use Paseo's session API on a private connection. Its built-in
// perModelThinkingOptions aborts the entire catalog if one model rejects
// selection. Some Claude accounts list models which reject that request.
function configure(connection: ProviderConnection, input: Probe, signal: AbortSignal) {
  if (signal.aborted) throw new Error("Model discovery canceled");
  return new Promise<ProviderConfigState | undefined>((resolve, reject) => {
    let state: ProviderConfigState | undefined;
    const stop = () => { off(); signal.removeEventListener("abort", abort); };
    const abort = () => { stop(); reject(new Error("Model discovery canceled")); };
    const off = connection.onEvent(event => {
      if (event.type === "session.config") state = event.config;
      if (event.type === "session.runtime_failed" || event.type === "session.closed") {
        stop();
        reject(new Error("Model discovery session ended"));
      }
      if (!("requestId" in event) || event.requestId !== input.requestId) return;
      if (event.type === "session.ready" || event.type === "request.completed") {
        stop();
        resolve(state);
      } else if (event.type === "request.failed") {
        stop();
        if (input.type === "session.configure") resolve(undefined);
        else reject(new Error(event.error.message));
      }
    });
    signal.addEventListener("abort", abort, { once: true });
    connection.send(input).catch(error => { stop(); reject(error); });
  });
}

// Some agents start on a concrete ID. Mark that row in the new-session
// picker without inventing an ACP value. Grok's "default" ID means Auto,
// which is distinct from a configured startup model.
function startupLabels<T extends { id: string; label: string }>(rows: readonly T[], selected?: string): T[] {
  const native = rows.find(row => row.id === "default");
  if (!selected || selected === "default" || (native && native.label !== "Auto")) return [...rows];
  return rows.map(row => row.id === selected ? { ...row, label: `Default (${row.label})` } : row);
}

async function discover(connection: ProviderConnection, cwd: string, signal: AbortSignal): Promise<ProviderCatalog> {
  const sessionId = "catalog";
  const initial = await configure(connection, {
    type: "session.open", requestId: "open", sessionId, history: "skip",
    config: { cwd, env: {}, mcpServers: {}, settings: {}, persist: false },
  }, signal);
  if (!initial?.models.length) throw new Error("The remote agent returned no models.");
  const models: ProviderModel[] = [];
  const thinkingOptions = startupLabels(initial.thinkingOptions, initial.thinkingOption);
  for (const [index, model] of startupLabels(initial.models, initial.model).entries()) {
    const config = model.id === initial.model ? initial : await configure(connection, {
      type: "session.configure", requestId: "model-" + index, sessionId,
      changes: { model: model.id },
    }, signal);
    if (config?.model !== model.id) continue;
    // A model switch can inherit the preceding effort. Only the initial
    // selection is evidence of a concrete startup default.
    models.push({ ...model, thinkingOptions: config === initial ? thinkingOptions : [...config.thinkingOptions],
      defaultThinkingOptionId: config.thinkingOption });
  }
  if (!models.length) throw new Error("No selectable remote models.");
  if (initial.model && models.some(model => model.id !== initial.model)) {
    await configure(connection, {
      type: "session.configure", requestId: "restore", sessionId, changes: { model: initial.model },
    }, signal);
  }
  return { models, defaultModel: initial.model, modes: initial.modes, defaultMode: initial.mode,
    thinkingOptions, defaultThinkingOption: initial.thinkingOption };
}

const choice = z.object({ id: z.string().min(1), label: z.string(), description: z.string().optional() });
const snapshot = z.object({
  status: z.literal("available"), observedAt: z.iso.datetime(), staleReason: z.enum(["timeout", "network", "upstream"]).optional(),
  models: z.array(choice.extend({ thinkingOptions: z.array(choice), defaultThinkingOptionId: z.string().optional() })).min(1),
  defaultModel: z.string(), defaultMode: z.string().optional(), modes: z.array(choice),
});
class CatalogError extends Error {}

type Center = { backend: "cc" | "grok"; c: Connection };
async function centerCatalog({ backend, c }: Center, env: ProviderLaunch["env"], signal: AbortSignal, cwd?: string): Promise<ProviderCatalog | undefined> {
  const worker = await status(c, false, env);
  if (!worker.features?.includes(backend + "-catalog")) return; // Older worker, use ACP discovery.
  if (!worker.host) throw new CatalogError("Bind this worker to a center first.");
  const args = ["models", backend, "--json", "--host", worker.host];
  if (backend === "cc" && !cwd) args.push("--global");
  const result = await run(launch(c, undefined, env), args, 50_000, signal, backend === "cc" ? cwd : undefined);
  const data = result.output.startsWith("{") ? JSON.parse(result.output) : undefined;
  if (!result.ok || data?.status !== "available") {
    throw new CatalogError(providerError(backend, data?.reason) ?? "Check the SSH connection, center daemon and cli-remote versions.");
  }
  const parsed = snapshot.safeParse(data);
  if (!parsed.success) throw new CatalogError(providerError(backend, "protocol"));
  const { models, defaultModel, modes, defaultMode, staleReason, observedAt } = parsed.data;
  const initial = models.find(m => m.id === defaultModel);
  if (!initial) throw new CatalogError(providerError(backend, "protocol"));
  const thinkingOptions = startupLabels(initial.thinkingOptions, initial.defaultThinkingOptionId);
  const choices = startupLabels(models, defaultModel);
  const selected = choices.find(m => m.id === defaultModel)!;
  selected.thinkingOptions = thinkingOptions;
  if (staleReason) selected.label += " · Stale " + observedAt;
  return { models: choices, defaultModel, modes, defaultMode: defaultMode ?? (backend === "grok" ? "auto" : undefined), thinkingOptions,
    defaultThinkingOption: initial.defaultThinkingOptionId };
}

type CatalogInput = Extract<ProviderInput, { type: "catalog" }>;

export function withCatalog(connection: ProviderConnection, plan: () => Promise<{ command: ProviderLaunch; mode?: string; center?: Center }>,
  connect: (launch: ProviderLaunch) => Promise<ProviderConnection>): ProviderConnection {
  const listeners = new Set<(event: ProviderEvent) => void>();
  const requests = new Map<string, { controller: AbortController; done: Promise<void> }>();
  let closed = false;

  async function acpCatalog(command: ProviderLaunch, input: CatalogInput, signal: AbortSignal) {
    const dir = await mkdtemp(join(tmpdir(), "cli-remote-catalog-"));
    try {
      // Keep discovery out of worker project history and active connections.
      command.env = { ...command.env, CLI_REMOTE_TRACK: "off", XDG_STATE_HOME: dir };
      if (signal.aborted) throw new Error("Model discovery canceled");
      const discovery = await connect(command);
      try { return await discover(discovery, input.cwd ?? dir, signal); }
      finally { await discovery.close(); }
    } finally { await rm(dir, { recursive: true, force: true }); }
  }

  async function probe(input: CatalogInput, signal: AbortSignal) {
    const { requestId } = input;
    let event: ProviderEvent;
    try {
      const { command, mode, center } = await plan();
      if (signal.aborted) throw new Error("Model discovery canceled");
      const snapshot = center && await centerCatalog(center, command.env, signal, input.cwd);
      const catalog = snapshot ?? await acpCatalog(command, input, signal);
      if (mode && catalog.modes.some(m => m.id === mode)) catalog.defaultMode = mode;
      event = { type: "catalog", requestId, catalog };
    } catch (e) {
      event = { type: "request.failed", requestId, error: {
        message: e instanceof CatalogError ? e.message :
          "Could not load remote models. Check the center connection and backend diagnostics, then refresh.",
      } };
    }
    if (!signal.aborted) for (const listener of listeners) listener(event);
  }

  return {
    ...connection,
    onEvent(listener) {
      listeners.add(listener);
      const off = connection.onEvent(listener);
      return () => { listeners.delete(listener); off(); };
    },
    async send(input) {
      if (closed) throw new Error("Provider connection is closed");
      if (input.type === "request.cancel" && requests.has(input.requestId)) {
        requests.get(input.requestId)!.controller.abort();
        return;
      }
      if (input.type !== "catalog") return connection.send(input);
      if (requests.has(input.requestId)) throw new Error("Duplicate catalog request");
      if (input.cwd !== undefined && !isAbsolute(input.cwd)) throw new Error("Select a project directory on the worker.");
      const controller = new AbortController();
      const done = probe(input, controller.signal).finally(() => requests.delete(input.requestId));
      requests.set(input.requestId, { controller, done });
    },
    async close() {
      closed = true;
      listeners.clear();
      const pending = [...requests.values()];
      for (const item of pending) item.controller.abort();
      await Promise.all([connection.close(), ...pending.map(item => item.done)]);
    },
  };
}
