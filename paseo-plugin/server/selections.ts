import type { ProviderConnection, ProviderInput } from "@getpaseo/plugin/server/provider";
import type { Link } from "../shared/dashboard";
import type { Backend } from "../shared/settings";

// Paseo's picker uses the cached catalog even when a session reports a new
// label for the same ID. Keep only the two live labels for the connection panel.
export function selections() {
  type Selection = Pick<Link, "model" | "effort">;
  const current = new Map<string, Selection>();
  // Only inspect projects with a live Paseo provider on this daemon.
  const opened = new Set<{ workspace: string; agent: string; backend: Backend }>();
  const listeners = new Set<(key: string) => void>();
  const key = (backend: Backend, workspace?: string, agent?: string) => JSON.stringify([backend, workspace, agent]);
  const notify = (id: string) => listeners.forEach(listener => listener(id));
  return {
    workspaces: () => [...new Set([...opened].map(o => o.workspace))],
    owns: (row: Pick<Link, "workspaceId" | "agentId" | "backend">) => [...opened].some(o => o.workspace === row.workspaceId &&
      o.agent === row.agentId && o.backend === row.backend),
    watch(rows: Link[], change: () => void) {
      const keys = rows.map(row => key(row.backend, row.workspaceId, row.agentId));
      const listener = (id: string) => { if (keys.includes(id)) change(); };
      listeners.add(listener);
      return {
        snapshot: () => rows.map((row, i) => row.state === "connected" ? { ...row, ...current.get(keys[i]) } : row),
        stop: () => { listeners.delete(listener); },
      };
    },
    track(backend: Backend, connection: ProviderConnection): ProviderConnection {
      const sessions = new Map<string, { id: string; scope: { workspace: string; agent: string; backend: Backend }; selection: Selection; opening?: string }>();
      function remove(sessionId: string) {
        const session = sessions.get(sessionId);
        sessions.delete(sessionId);
        if (session) opened.delete(session.scope);
        if (session && current.get(session.id) === session.selection) {
          current.delete(session.id);
          notify(session.id);
        }
      }
      const off = connection.onEvent(event => {
        if (event.type === "request.failed") {
          for (const [id, session] of sessions) if (session.opening === event.requestId) remove(id);
        } else if (event.type === "session.closed" || event.type === "session.runtime_failed") {
          remove(event.sessionId);
        } else if (event.type === "session.config" || event.type === "session.ready") {
          const session = sessions.get(event.sessionId);
          if (!session) return;
          if (event.type === "session.ready") {
            delete session.opening;
            current.set(session.id, session.selection);
          } else {
            const config = event.config;
            session.selection.model = config.models.find(m => m.id === config.model)?.label;
            session.selection.effort = config.thinkingOptions.find(o => o.id === config.thinkingOption)?.label;
          }
          if (current.get(session.id) === session.selection) notify(session.id);
        }
      });
      return {
        ...connection,
        async send(input: ProviderInput) {
          if (input.type !== "session.open") return connection.send(input);
          const { PASEO_AGENT_ID: agent, PASEO_WORKSPACE_ID: workspace } = input.config.env;
          if (!agent || !workspace || sessions.has(input.sessionId)) return connection.send(input);
          const scope = { workspace, agent, backend };
          opened.add(scope);
          sessions.set(input.sessionId, { scope, id: key(backend, workspace, agent), opening: input.requestId, selection: {} });
          try { await connection.send(input); }
          catch (error) { remove(input.sessionId); throw error; }
        },
        async close() {
          off();
          for (const id of sessions.keys()) remove(id);
          await connection.close();
        },
      };
    },
  };
}
