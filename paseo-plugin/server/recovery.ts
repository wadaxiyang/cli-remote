import type { PluginHandlerContext, PluginServerContext } from "@getpaseo/plugin/server";
import { createHash, randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { z } from "zod";
import { recovery } from "../shared/dashboard";
import { ids, type Connection } from "../shared/settings";
import { launch, run } from "./launch";
import type { selections } from "./selections";

const saved = z.object({ version: z.literal(1), data: z.object({ sessionId: z.string().regex(/^[\w-]{1,160}$/) }) });
const handle = z.object({
  provider: z.literal(ids.codex), sessionId: z.string().startsWith("plugin:"),
  metadata: z.object({ pluginProviderPersistence: saved.optional() }).nullish(),
});
function nativeId(value: unknown) {
  const h = handle.safeParse(value).data;
  if (!h) return;
  try {
    const id = saved.parse(JSON.parse(h.sessionId.slice("plugin:".length))).data.sessionId;
    const copy = h.metadata?.pluginProviderPersistence;
    if (!copy || copy.data.sessionId === id) return id;
  } catch { /* An old or inconsistent handle cannot authorize recovery. */ }
}

const activity = z.enum(["idle", "approval", "running"]);
const reply = z.union([
  z.object({ state: z.enum(["shared", "absent", "released", "untracked", "changed"]) }).strict(),
  z.object({ state: z.literal("connected"), activity: activity.optional() }).strict(),
  z.object({ state: z.literal("detached"), disconnectId: z.uuidv4(), lastActivity: activity.optional(),
    remainingMs: z.number().nonnegative(), elapsedMs: z.number().nonnegative() }).strict(),
]);

type Preview = { scope: string; disconnectId?: string };
type Result = z.infer<typeof recovery.output>;
type Directory = (ctx: PluginHandlerContext, id: string) => Promise<string>;

export function registerRecovery(server: PluginServerContext, read: () => Promise<Connection>,
  active: ReturnType<typeof selections>, directory: Directory) {
  // Only this server sees the disconnect ID. A UI ticket cannot change the
  // command, workspace, saved conversation, provider settings or operation.
  const previews = new Map<string, Preview>();
  const pending = new Set<string>();
  server.handle(recovery, async (input, ctx): Promise<Result> => {
    const { workspaceId, agentId, action } = input;
    if (pending.has(agentId)) return { state: "busy" };
    pending.add(agentId);
    try {
      const ref = ctx.paseo.agents.ref(agentId);
      const current = async () => {
        const cwd = realpathSync(await directory(ctx, workspaceId));
        const c = await read();
        const a = (await ref.refresh())?.agent;
        if (!c.codex || !c.codexDaemon || !a || a.id !== agentId || a.provider !== ids.codex ||
            a.workspaceId !== workspaceId || a.archivedAt || realpathSync(a.cwd) !== cwd)
          throw new Error("Cannot verify this Codex conversation.");
        const id = nativeId(a.persistence);
        if (!id) throw new Error("Cannot verify saved Codex session.");
        const busy = !["error", "closed", "idle"].includes(a.status) || !!a.activeTurn || !!a.nextTurnPending ||
          !!a.backgroundWork?.count || !!a.pendingPermissions.length || active.owns({ workspaceId, agentId, backend: "codex" });
        const plan = launch(c);
        const scope = createHash("sha256").update(JSON.stringify([workspaceId, agentId, id, cwd,
          plan.command, c.host || plan.env.CLI_REMOTE_HOST, plan.env.CLI_REMOTE_SSH, c.codexMode,
          c.codexReviewSeconds])).digest("hex");
        return { scope, busy, plan, cwd, id, host: c.host };
      };
      const target = await current();
      const exec = async (disconnectId?: string) => {
        const args = ["codex", "recovery", target.id, "--json"];
        if (target.host) args.push("--host", target.host);
        // Pin the disconnect shown in the panel. The daemon compares it in
        // the same operation that checks attachment and removes the relay.
        const plan = { ...target.plan, env: { ...target.plan.env } };
        if (disconnectId) {
          args.push("--release");
          plan.env.CLI_REMOTE_EXPECT_DISCONNECT = disconnectId;
        }
        const result = await run(plan, args, 20_000, undefined, target.cwd);
        if (result.ok) {
          try { return reply.parse(JSON.parse(result.output)); } catch { /* Never surface raw CLI output. */ }
        }
        throw new Error("Cannot verify recovery. Check the CLI and inspect again.");
      };
      if (action === "inspect") {
        const data = await exec();
        if (data.state === "connected") return data;
        if (data.state !== "detached" && data.state !== "absent")
          return { state: data.state === "released" ? "changed" : data.state };
        if (target.busy || typeof ref.reload !== "function") return { state: "busy" };
        if (previews.size >= 256) previews.delete(previews.keys().next().value!);
        const token = randomUUID();
        previews.set(token, { scope: target.scope,
          disconnectId: data.state === "detached" ? data.disconnectId : undefined });
        return data.state === "detached"
          ? { state: data.state, activity: data.lastActivity, elapsedMs: data.elapsedMs, remainingMs: data.remainingMs, token }
          : { state: data.state, token };
      }
      const preview = previews.get(input.token);
      previews.delete(input.token);
      if (!preview || preview.scope !== target.scope || !!preview.disconnectId !== (action === "release") ||
          target.busy || typeof ref.reload !== "function") return { state: "changed" };
      if (preview.disconnectId && (await exec(preview.disconnectId)).state !== "released") return { state: "changed" };
      // The SDK reload interrupts a running turn. Re-read both sides after
      // the SSH round trip and keep a successful release visible on failure.
      const fallback = { state: preview.disconnectId ? "released" : "changed" } as const;
      try {
        if ((await exec()).state !== "absent") return fallback;
        const fresh = await current();
        if (fresh.busy || fresh.scope !== preview.scope) return fallback;
        const a = (await ref.reload())?.agent;
        if (a?.id === agentId && a.workspaceId === workspaceId && a.provider === ids.codex &&
            nativeId(a.persistence) === target.id && a.status === "idle" && realpathSync(a.cwd) === target.cwd)
          return { state: "reopened" };
      } catch { /* A timed-out reload must not be repeated automatically. */ }
      return fallback;
    } finally { pending.delete(agentId); }
  });
}
