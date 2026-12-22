import { registerTeams, teamConfig, teamSupport } from "./server/team";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { runAcpProvider, type AcpTransformer } from "@getpaseo/plugin/server/acp";
import type { ProviderRegistration } from "@getpaseo/plugin/server/provider";
import { isAbsolute } from "node:path";
import { doctor, launch, status, sync } from "./server/launch";
import { catalogKey, withCatalog } from "./server/catalog";
import { localSessions } from "./server/sessions";
import { selections } from "./server/selections";
import { healthMonitor, probe } from "./server/health";
import { loginMonitor } from "./server/claude-login";
import { dashboard } from "./server/dashboard";
import {
  backends,
  claudeLoginRpc,
  connectionSettings,
  healthStream,
  icons,
  ids,
  labels,
  operation,
  statusRpc,
  type Backend,
  type Connection,
} from "./shared/settings";

// Paseo replays saved settings after selecting the model. Claude can remove
// Fast at that point. Only a saved Off is already satisfied in its absence.
const claudeFastMode: AcpTransformer = {
  async configure(change, { config }) {
    if (change.target === "setting" && change.id === "fast" &&
        (change.value === "off" || change.value === false) && !Object.hasOwn(await config.read(), "fast")) {
      return "handled";
    }
    return "pass";
  },
};

export function provider(backend: Backend, read: () => Promise<Connection>, active = selections()): ProviderRegistration {
  const acp = runAcpProvider({
    id: ids[backend],
    label: labels[backend],
    description: "Use the center's login and run project tools on this worker.",
    icon: icons[backend],
    // Paseo resolves the static command before reading plugin settings. Use env as
    // the launcher so a custom binary outside the daemon PATH can still be selected.
    command: ["/usr/bin/env", "cli-remote", backend],
    catalogRefresh: "on_demand",
    transformers: backend === "cc" ? [teamSupport, claudeFastMode] : [teamSupport],
    acpOptions: { startupTimeoutMs: 120_000 },
  });
  return {
    ...acp,
    getCatalogCacheKey: catalogKey(backend, read),
    async status({ launch: base }) {
      try {
        const c = await read();
        const plan = launch(c, backend, base?.env);
        if (!c.host && !plan.env.CLI_REMOTE_HOST && !(await status(c, false, plan.env)).host) {
          return { available: false, diagnostic: "Bind this worker with cli-remote init worker --host <host>." };
        }
        return { available: true };
      } catch (error) {
        return { available: false, diagnostic: (error as Error).message };
      }
    },
    async connect(request) {
      const base = request.launch;
      if (!base) throw new Error("Paseo did not provide a sanitized launch environment");
      const plan = async () => {
        const c = await read();
        const mode = c[`${backend}Mode`];
        return { center: backend === "grok" || backend === "cc" ? { backend, c } as const : undefined, command: launch(c, backend, base.env), mode: backend === "codex" || mode === "upstream" ? undefined : mode };
      };
      const { command: live } = await plan();
      live.env.CLI_REMOTE_TRACK = "off";
      const lazy = localSessions(backend, read, request, () => acp.connect({ ...request, launch: live }));
      const connection = active.track(backend, withCatalog(lazy, plan, launch => acp.connect({ ...request, launch })));
      // The SDK retains this launch for the lifetime of a connection. Refresh
      // only when spawning a process. Existing sessions keep their own argv/env.
      let pending = Promise.resolve();
      return {
        ...connection,
        async send(input) {
          if (input.type !== "session.open") return connection.send(input);
          input = { ...input, config: teamConfig(input.config) };
          const cwd = input.config.cwd;
          if (!cwd || !isAbsolute(cwd)) throw new Error("Select a project directory on the worker.");
          const dispatch = pending.then(async () => {
            const { command, mode } = await plan();
            Object.assign(live, command);
            live.env.CLI_REMOTE_TRACK = "on";
            if (backend === "codex" && (input.persistence || input.config.mode)) {
              const i = live.args.indexOf("--mode");
              if (i >= 0) live.args.splice(i, 2);
            }
            // Apply the default through Paseo after ACP startup. This also
            // lets an explicit selection take precedence without changing argv.
            if (!input.persistence && !input.config.mode && mode) {
              return connection.send({ ...input, config: { ...input.config, mode } });
            }
            // The SDK reapplies config.mode after session/load. Keep the
            // worker’s saved permission mode when importing these backends.
            if (input.persistence && (backend === "grok" || backend === "dsh")) {
              return connection.send({ ...input, config: { ...input.config, mode: undefined } });
            }
            return connection.send(input);
          });
          pending = dispatch.catch(() => undefined);
          return dispatch;
        },
      };
    },
  };
}

export default function contribute(server: PluginServerContext) {
  const settings = server.registerSettings(connectionSettings);
  async function read() {
    const current = await settings.read();
    if (current.status !== "ready") throw new Error("Invalid cli-remote settings: " + current.error);
    return current.values;
  }

  const active = selections();
  const stopTeams = registerTeams(server, read);
  for (const backend of backends) {
    server.registerProvider(provider(backend, read, active));
  }
  const monitor = healthMonitor(() => probe(read));
  const login = loginMonitor(read, message => server.notifications.send(message));
  server.handle(claudeLoginRpc, () => login.refresh());
  const unsubscribe = settings.subscribe(() => {
    monitor.invalidate();
    login.invalidate();
  });
  server.handle(healthStream, ({ view }, { push }) => {
    if (view !== "paused") return monitor.subscribe(view, push);
  });
  server.handle(statusRpc, async ({ remote }) => {
    if (!remote) return status(await read(), false);
    // Explicit checks from Settings and the dashboard bypass the freshness window.
    const result = await monitor.refresh();
    if (!result.worker || result.error) throw new Error("Cannot check the worker and center. Check the CLI and SSH settings.");
    if (!result.worker.host) throw new Error("No center configured.");
    return result.worker;
  });
  server.handle(operation, async ({ action }, { signal, push }) => {
    const c = await read();
    const result = action === "sync" ? await sync(c, signal) : await doctor(c, action, signal);
    if (!signal.aborted) await push(result);
  });
  const stopDashboard = dashboard(server, read, active);
  return () => {
    unsubscribe();
    login.close();
    stopTeams();
    monitor.close();
    stopDashboard();
  };
}
