import { createHash, randomUUID } from "node:crypto";
import type { AgentToolContext, PluginSessionOpenRequest } from "@getpaseo/plugin/server";
import { z } from "zod";
import { teamSchema, type Team } from "../shared/team";

type Api = AgentToolContext["paseo"];
type Snapshot = Awaited<ReturnType<Api["agents"]["list"]>>["entries"][number]["agent"];
export const memberLabel = "cli-remote.member";
export const parentLabel = "paseo.parent-agent-id";
export const assignmentLabel = "cli-remote.assignment";
export const requestLabel = "cli-remote.request";
const ticketLabel = "cli-remote.ticket";
export const outcomeKey = "cli-remote.outcome";
export const memberSchema = z.object({
  workspaceId: z.string(), parent: z.string(), provider: z.string(), name: z.string(),
});
export const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value, (_, v) =>
  v && typeof v === "object" && !Array.isArray(v)
    ? Object.fromEntries(Object.keys(v).sort().map(k => [k, v[k]])) : v)).digest("hex");

export function memberOf(a: Snapshot, workspaceId: string) {
  const marker = a.labels?.[memberLabel];
  if (a.workspaceId !== workspaceId || !marker) return;
  try {
    const child = memberSchema.parse(JSON.parse(marker));
    if (child.parent === a.labels[parentLabel] && child.workspaceId === workspaceId && child.provider === a.provider)
      return child;
  } catch { /* Ignore malformed labels, never expose their snapshots. */ }
}

export function isActive(a: Snapshot) {
  return !a.archivedAt && (a.status === "initializing" || a.status === "running" || !!a.activeTurn ||
    !!a.nextTurnPending || a.pendingPermissions.length > 0);
}

export async function roster(api: Api, workspaceId: string, signal?: AbortSignal, history = false) {
  const rows: Snapshot[] = [];
  let cursor: string | undefined;
  do {
    const page = await api.agents.list({ filter: { workspaceId, includeArchived: history },
      order: "updated_at", page: { limit: 100, cursor }, signal });
    for (const { agent } of page.entries) {
      if (agent.workspaceId === workspaceId && (history || !agent.archivedAt)) rows.push(agent);
    }
    if (!page.pageInfo.hasMore) break;
    const next = page.pageInfo.nextCursor;
    if (!next || next === cursor) throw new Error("Incomplete workspace history.");
    cursor = next;
  } while (cursor);
  return rows;
}

// Native completion and permission notifications are tool entries. Use the
// most recent user submission, not the provider turn (which changes on wake).
export async function submission(api: Api, lead: string) {
  const timeline = api.agents.ref(lead).timeline;
  let cursor: { epoch: string; seq: number } | undefined;
  for (;;) {
    const page = await timeline.refetch({ direction: cursor ? "before" : "tail", cursor, limit: 100 });
    const row = [...page.entries].reverse().find(e => e.item.type === "user_message");
    if (page.error || page.staleCursor) throw new Error("Cannot resolve the current user request.");
    if (row) return digest([lead, page.epoch, row.seqStart]);
    const first = page.hasOlder && page.startCursor;
    if (!first || (cursor && first.seq >= cursor.seq)) throw new Error("No user request found. Send a new message.");
    cursor = { epoch: first.epoch, seq: first.seq };
  }
}

export const preparation = z.object({
  role: z.string().min(1), assignment: z.string().regex(/^[0-9a-f]{64}$/),
  retryOf: z.string().min(1).optional(),
}).strict();

type Ticket = { workspace: string; lead: string; request: string; assignment: string; role: string;
  expires: number; claimed?: string };

// All ACP processes for a workspace share this plugin instance. Serialize the
// check and reservation only. Paseo owns the actual creation and notifications.
export class Assignments {
  private queues = new Map<string, Promise<void>>();
  private tickets = new Map<string, Ticket>();

  revoke(workspace: string, lead?: string) {
    for (const [id, ticket] of this.tickets) {
      if (ticket.workspace === workspace && (!lead || ticket.lead === lead)) this.tickets.delete(id);
    }
  }

  async prepare(ctx: AgentToolContext, workspace: string, team: Team, input: z.infer<typeof preparation>) {
    const previous = this.queues.get(workspace) ?? Promise.resolve();
    const work = previous.then(() => this.reserve(ctx, workspace, team, input));
    const tail = work.then(() => {}, () => {});
    this.queues.set(workspace, tail);
    try { return await work; }
    finally { if (this.queues.get(workspace) === tail) this.queues.delete(workspace); }
  }

  private async reserve({ paseo, agent, signal }: AgentToolContext, workspace: string, team: Team,
    { role, assignment, retryOf }: z.infer<typeof preparation>) {
    const lead = agent.id;
    const [rows, request, current] = await Promise.all([
      roster(paseo, workspace, signal, true), submission(paseo, lead), paseo.workspaces.ref(workspace).refresh(),
    ]);
    if (signal.aborted) throw new Error("Stopped.");
    if (!current || current.id !== workspace ||
        !rows.some(a => a.id === lead && isActive(a))) throw new Error("Team unavailable.");
    const members = rows.filter(a => memberOf(a, workspace));
    const mine = members.filter(a => a.labels[parentLabel] === lead);
    if (retryOf) {
      const original = mine.find(a => a.id === retryOf);
      if (!original || memberOf(original, workspace)?.name !== role || isActive(original))
        throw new Error("Retry requires a finished assignment to this role.");
      const previous = mine.find(a => a.labels["cli-remote.retry"] === retryOf && !a.archivedAt);
      if (previous) return { members: [{ agentId: previous.id, status: previous.status }] };
    }
    const existing = mine.find(a => !a.archivedAt && a.labels[assignmentLabel] === assignment);
    if (existing) return { members: [{ agentId: existing.id, status: existing.status }] };

    // A just-created child can be briefly idle before its first turn.
    // Keep its slot until it starts or Paseo reports a terminal outcome.
    const known = new Set(members.filter(a => isActive(a) || a.archivedAt || a.metadata?.[outcomeKey] ||
      a.status === "closed" || a.status === "error").map(a => a.id));
    for (const [id, t] of this.tickets) {
      if (t.expires <= Date.now() || (t.claimed && known.has(t.claimed))) this.tickets.delete(id);
    }
    const pending = [...this.tickets.values()].filter(t => t.workspace === workspace);
    if (pending.some(t => t.lead === lead && t.assignment === assignment))
      throw new Error("Assignment already starting. Wait for its notification.");
    const preset = current.metadata?.["cli-remote.team"];
    const { maxParallel = 3, maxAssignments = 8 } = preset ? teamSchema.parse(preset) : team;
    if (maxParallel && members.filter(isActive).length + pending.length >= maxParallel)
      throw new Error("Workspace concurrency limit reached. Wait for completion or approval.");
    if (maxAssignments && mine.filter(a => a.labels[requestLabel] === request).length +
        pending.filter(t => t.request === request && !mine.some(a => a.id === t.claimed)).length >= maxAssignments)
      throw new Error("Assignment budget exhausted. Ask the user before continuing.");
    const ticket = randomUUID();
    this.tickets.set(ticket, { workspace, lead, role, request, assignment, expires: Date.now() + 120_000 });
    return { members: [], labels: { [ticketLabel]: ticket, [requestLabel]: request,
      ...(retryOf && { "cli-remote.retry": retryOf }) } };
  }

  claim(request: PluginSessionOpenRequest, role: string) {
    const l = request.labels;
    const t = this.tickets.get(l[ticketLabel]);
    if (!t || t.expires <= Date.now() || t.claimed || t.workspace !== request.workspaceId ||
        t.lead !== l[parentLabel] || t.assignment !== l[assignmentLabel] ||
        t.request !== l[requestLabel] || t.role !== role) throw new Error("Missing or expired team reservation.");
    t.claimed = request.agentId;
  }
}
