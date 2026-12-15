import { execFile } from "node:child_process";
import { homedir } from "node:os";
import { isAbsolute } from "node:path";
import { promisify } from "node:util";
import { z } from "zod";
import {
  negotiateProviderCapabilities, PROVIDER_PROTOCOL_VERSION,
  type ProviderConnectRequest, type ProviderConnection, type ProviderEvent, type ProviderInput,
} from "@getpaseo/plugin/server/provider";
import type { Backend, Connection } from "../shared/settings";
import { launch } from "./launch";

type List = Extract<ProviderInput, { type: "sessions" }>;
const schema = z.object({ sessions: z.array(z.object({
  backend: z.string(), sessionId: z.string().regex(/^[\w-]+$/), title: z.string(),
  cwd: z.string().refine(isAbsolute), updatedAt: z.iso.datetime(),
})) });

async function listing(input: List, backend: Backend, c: Connection, request: ProviderConnectRequest, signal: AbortSignal) {
  if (!c[backend]) throw new Error("disabled");
  const plan = launch(c, undefined, request.launch?.env);
  const args = ["sessions", "--backend", backend, "--json"];
  if (c.host) args.push("--host", c.host);
  if (!input.cwd) args.push("--all");
  const { stdout } = await promisify(execFile)(plan.command, args, {
    cwd: input.cwd ?? homedir(), env: plan.env, signal, timeout: 15000, maxBuffer: 16 * 1024 * 1024,
  });
  const query = input.query?.trim().toLowerCase();
  return schema.parse(JSON.parse(stdout)).sessions
    .filter(s => s.backend === backend && (!query || [s.title, s.cwd, s.sessionId].some(v => v.toLowerCase().includes(query))))
    .slice(0, input.limit)
    .map(({ sessionId, cwd, title, updatedAt }) => ({
      // Native persistence used by runAcpProvider for session/load.
      persistence: { version: 1, data: { sessionId } }, cwd, title, updatedAt,
    }));
}

// Listing must work before a project is chosen and while the center is offline.
// Defer the SDK's SSH capability probe until a real session needs ACP.
export function localSessions(backend: Backend, read: () => Promise<Connection>, request: ProviderConnectRequest,
  start: () => Promise<ProviderConnection>): ProviderConnection {
  if (!request.versions.includes(PROVIDER_PROTOCOL_VERSION)) throw new Error("Unsupported Paseo provider protocol");
  const listeners = new Set<(event: ProviderEvent) => void>();
  const pending = new Map<string, AbortController>();
  let remote: Promise<ProviderConnection> | undefined;
  let closed = false;
  const emit = (event: ProviderEvent) => { if (!closed) for (const listener of listeners) listener(event); };
  return {
    version: PROVIDER_PROTOCOL_VERSION,
    capabilities: negotiateProviderCapabilities(request.capabilities, [
      "session.list", "session.persistence", "session.configure", "session.launch_wrap", "permission",
      "prompt.message", "prompt.command", "prompt.image", "request.cancel",
    ]),
    onEvent(listener) { listeners.add(listener); return () => listeners.delete(listener); },
    async send(input) {
      if (closed) throw new Error("Provider connection is closed");
      if (input.type === "request.cancel" && pending.has(input.requestId)) {
        pending.get(input.requestId)!.abort();
        return;
      }
      if (input.type !== "sessions") {
        remote ??= start().then(c => { c.onEvent(emit); return c; }, error => { remote = undefined; throw error; });
        return (await remote).send(input);
      }
      if (input.cwd !== undefined && !isAbsolute(input.cwd)) throw new Error("Select a project directory on the worker.");
      const { requestId } = input;
      if (pending.has(requestId)) throw new Error("Duplicate request ID");
      const controller = new AbortController();
      pending.set(requestId, controller);
      try {
        const sessions = await listing(input, backend, await read(), request, controller.signal);
        if (!controller.signal.aborted) emit({ type: "sessions", requestId, sessions });
      } catch {
        if (!controller.signal.aborted) emit({ type: "request.failed", requestId,
          error: { message: "Could not list worker sessions. Check the worker CLI version and project directory." } });
      } finally { pending.delete(requestId); }
    },
    async close() {
      closed = true;
      for (const c of pending.values()) c.abort();
      listeners.clear();
      await (await remote)?.close();
    },
  };
}
