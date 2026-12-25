import type { PluginHandlerContext, PluginServerContext } from "@getpaseo/plugin/server";
import { randomUUID } from "node:crypto";
import { isAbsolute } from "node:path";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { z } from "zod";
import { backends, meteredBackends, type Connection } from "../shared/settings";
import {
  cleanup, cleanupSchema, eventSchema, links, linkSchema, recentLogs, reportSchema, work, workerLinks, type Link,
} from "../shared/dashboard";
import { doctor, launch, run, status, sync } from "./launch";
import { retryNotice } from "../shared/retry";
import { selections } from "./selections";
import { registerRecovery } from "./recovery";
import { quotaAlerts, usageSource } from "./usage";

type Read = () => Promise<Connection>;

// RPCs carry opaque Paseo workspace IDs, never command lines or client paths.
export async function directory({ paseo }: PluginHandlerContext, id: string) {
  const workspace = await paseo.workspaces.ref(id).refresh();
  if (!workspace || workspace.id !== id || !isAbsolute(workspace.workspaceDirectory)) {
    throw new Error("Workspace unavailable");
  }
  return workspace.workspaceDirectory;
}

async function json(c: Connection, args: string[], signal?: AbortSignal, cwd?: string) {
  const result = await run(launch(c), [...args, "--json"], 30_000, signal, cwd);
  if (!result.ok) throw new Error("Check the worker version and logs.");
  return JSON.parse(result.output);
}

export function maintenance(read: Read) {
  let preview: { token: string; until: number; command: string; items: string } | undefined;
  return async (token?: string) => {
    const c = await read();
    const previous = preview;
    preview = undefined;
    const data = cleanupSchema.parse(await json(c, ["cleanup"]));
    const items = JSON.stringify([...data.items].sort());
    if (!token) {
      if (!data.items.length) return data;
      preview = { token: randomUUID(), until: Date.now() + 60_000, command: c.command, items };
      return { ...data, token: preview.token };
    }
    if (!previous || previous.token !== token || previous.until < Date.now() ||
        previous.command !== c.command || previous.items !== items) throw new Error("Preview again before cleaning.");
    return cleanupSchema.parse(await json(c, ["cleanup", "--apply"]));
  };
}

export function dashboard(server: PluginServerContext, read: Read, active = selections()) {
  const alert = quotaAlerts(input => server.notifications.send(input));
  const meters = backends.map(backend => {
    const source = usageSource(backend, read, alert);
    server.registerUsageSource(source);
    return { backend, source };
  });
  const timer = setInterval(async () => {
    try {
      const c = await read();
      if (c.alerts) await Promise.all(meters.filter(m => m.backend !== "dsh" && c[m.backend]).map(m => m.source.current()));
    } catch { /* Invalid settings are surfaced on the settings page. */ }
  }, 300_000);
  timer.unref();

  const clean = maintenance(read);
  registerRecovery(server, read, active, directory);
  server.handle(cleanup, ({ token }) => clean(token));
  server.handle(recentLogs, async () =>
    z.array(eventSchema).parse(await json(await read(), ["logs", "--lines", "100"])));

  server.handle(workerLinks, async (_, ctx) => {
    const c = await read();
    const { host, workerId, features } = await status(c, false);
    const connections: Link[] = [];
    if (!host || !features?.includes("connections")) return { connections, incomplete: true };
    // The CLI filters by cwd, worker and center. Never enumerate saved projects
    // or trust a directory supplied by a client. Bound concurrent local queries.
    const pending = active.workspaces();
    let incomplete = false;
    async function inspect() {
      while (pending.length) {
        const workspaceId = pending.pop()!;
        try {
          const cwd = await directory(ctx, workspaceId);
          const snapshot = await json(c, ["connections", "--host", host!], undefined, cwd);
          for (const row of z.array(linkSchema).parse(snapshot.connections)) {
            if (row.host === host && row.workspaceId === workspaceId &&
                (!workerId || row.workerId === workerId) && active.owns(row)) connections.push(row);
          }
        } catch { incomplete = true; }
      }
    }
    await Promise.all(Array.from({ length: Math.min(3, pending.length) }, inspect));
    return { connections: connections.sort((a, b) => b.started - a.started), incomplete };
  });

  server.handle(links, async ({ workspaceId, agentId, retryOnly }, ctx) => {
    const { signal, push } = ctx;
    const cwd = await directory(ctx, workspaceId);
    const c = await read();
    const { host, features } = await status(c, false);
    if (signal.aborted) return;
    if (!host || !features?.includes("connections")) {
      await push({ connections: [], unavailable: true });
      return;
    }
    const plan = launch(c);
    const child = spawn(plan.command, ["connections", "--json", "--watch", "--host", host], {
      env: plan.env, cwd, stdio: ["ignore", "pipe", "ignore"],
    });
    const lines = createInterface({ input: child.stdout });
    const stop = () => { lines.close(); child.kill(); };
    signal.addEventListener("abort", stop, { once: true });
    child.on("error", stop);
    let previous: string | undefined;
    let unsubscribe: (() => void) | undefined;
    try {
      for await (const line of lines) {
        if (signal.aborted) return;
        const rows = z.array(linkSchema).parse(JSON.parse(line).connections).filter(row =>
          row.host === host && row.agentId && row.workspaceId === workspaceId && (!agentId || row.agentId === agentId));
        if (retryOnly) {
          // Avoid sending token-by-token metrics to the chat footer.
          const row = rows[0];
          const notice = row && retryNotice(row);
          const key = JSON.stringify(notice ?? null);
          if (key !== previous) {
            previous = key;
            await push({ connections: notice ? [row] : [], unavailable: false, observedAt: Date.now() });
          }
          continue;
        }
        unsubscribe?.();
        const publish = async () => {
          if (!signal.aborted) await push({ connections: watch.snapshot(), unavailable: false });
        };
        const watch = active.watch(rows, () => { void publish().catch(stop); });
        unsubscribe = watch.stop;
        await publish();
      }
    } finally {
      unsubscribe?.();
      signal.removeEventListener("abort", stop);
      stop();
      if (!signal.aborted) await push({ connections: [], unavailable: true });
    }
  });

  server.handle(work, async ({ workspaceId, action, sessionMode }, ctx) => {
    const { signal, push } = ctx;
    const c = await read();
    await push({ stage: "inspect" });
    if (action === "sync") {
      const result = await sync(c, signal, stage => {
        if (!signal.aborted) void push({ stage }).catch(() => {});
      });
      if (!signal.aborted) await push({ stage: "sync", done: true, ok: result.ok });
      return;
    }
    if (!workspaceId && action === "codex") throw new Error("A session check requires a workspace.");
    // Global diagnostics use run()'s worker home default, never an arbitrary project.
    const cwd = workspaceId ? await directory(ctx, workspaceId) : undefined;
    const { host, features } = await status(c, false);
    if (!host) throw new Error("No center configured.");
    // A session can have a different mode from the worker's default. The
    // override only changes diagnostics, never the provider launch settings.
    const mode = action === "codex" && sessionMode ? sessionMode : c.codexMode;
    const scoped = features?.includes("backend-doctor");
    if ((action === "codex" || (c.codex && mode !== "upstream")) && !features?.includes("codex-mode")) {
      throw new Error("Update the worker CLI to diagnose Codex permissions.");
    }
    if (action === "codex" && !c.codex) throw new Error("Codex is disabled.");
    if (!scoped && !c.dsh && c.codexDaemon && meteredBackends.every(b => c[b])) {
      // v0.1.2–3 can return structured checks for all three daemon providers.
      const result = await run(launch(c), ["doctor", "--host", host, "--json"], 1_080_000, signal, cwd);
      if (signal.aborted) return;
      const aggregate = reportSchema.safeParse(tryJson(result.output));
      if (aggregate.success) {
        for (const backend of meteredBackends) {
          const checks = aggregate.data.checks.filter(check => ["daemon", "ssh", "accounts"].includes(check.name)
            || check.name.split(" ")[0] === backend);
          await push({ stage: backend, backend, report: { ...aggregate.data, checks } });
        }
        await push({ stage: action, done: true, ok: result.ok && aggregate.data.ok });
        return;
      }
    }
    let ok = true;
    for (const backend of backends) {
      if (signal.aborted || !c[backend] || (action === "codex" && backend !== "codex")) continue;
      await push({ stage: backend });
      if (!scoped) {
        const legacy = await doctor(c, backend, signal, cwd);
        ok &&= legacy.ok;
        await push({ stage: backend, backend, ok: legacy.ok });
        continue;
      }
      const args = ["doctor", "--host", host, "--backend", backend, "--json"];
      if (backend === "codex" && !c.codexDaemon) args.push("--codex-direct");
      if (backend === "codex" && mode !== "upstream") args.push("--codex-mode", mode);
      const result = await run(launch(c), args, 1_020_000, signal, cwd);
      if (signal.aborted) return;
      // A failed doctor still returns a complete structured report.
      const parsed = reportSchema.safeParse(tryJson(result.output));
      if (parsed.success) {
        ok &&= result.ok && parsed.data.ok;
        await push({ stage: backend, backend, report: parsed.data });
      } else {
        ok = false;
        await push({ stage: backend, backend, ok: false });
      }
    }
    if (!signal.aborted) await push({ stage: "doctor", done: true, ok });
  });
  return () => clearInterval(timer);
}

function tryJson(value: string) {
  try { return JSON.parse(value); } catch { return; }
}
