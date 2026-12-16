import type { PluginServerContext } from "@getpaseo/plugin/server";
import { activityRpc } from "../shared/team";
import { Assignments, isActive, memberOf, outcomeKey, requestLabel, roster, submission } from "./team-assignments";

type Api = Parameters<typeof roster>[0];

// The 0.21.5 public plugin API supports soft archive (interrupts the
// session) but not cancelAgent. Never archive completed reports.
async function stopMembers(api: Api, workspace: string, lead?: string, selected?: string) {
  const rows = await roster(api, workspace);
  const targets = rows.filter(a => {
    const child = memberOf(a, workspace);
    return child && (!lead || child.parent === lead) && (!selected || selected === a.id) && isActive(a);
  });
  await Promise.all(targets.map(async a => {
    const ref = api.agents.ref(a.id);
    const latest = (await ref.refresh())?.agent;
    if (latest && latest.id === a.id && isActive(latest) &&
        memberOf(latest, workspace)?.parent === memberOf(a, workspace)?.parent) await ref.archive();
  }));
}

export function registerActivity(server: PluginServerContext, assignments: Assignments) {
  server.handle(activityRpc, async ({ workspaceId, archive }, { paseo }) => {
    if (archive) await stopMembers(paseo, workspaceId, undefined, archive);
    const all = await roster(paseo, workspaceId, undefined, true);
    const counts = new Map<string, number>();
    // Only fetch the latest submission for leads with assignments. The
    // activity panel reads on demand, never for every model event.
    const leads = all.filter(a => !a.archivedAt && a.metadata?.["cli-remote.team"]);
    for (const lead of leads.slice(0, 10)) {
      const children = all.filter(a => memberOf(a, workspaceId)?.parent === lead.id);
      if (!children.length) continue;
      const request = await submission(paseo, lead.id).catch(() => null);
      if (request) counts.set(lead.id, children.filter(a => a.labels[requestLabel] === request).length);
    }
    const rows = all.flatMap(a => {
      if (a.archivedAt) return [];
      const child = memberOf(a, workspaceId);
      const marker = a.metadata?.["cli-remote.team"];
      if (!child && !marker) return [];
      const active = isActive(a);
      const outcome = a.metadata?.[outcomeKey];
      const status = a.pendingPermissions.length ? "approval" : active ? "running" :
        a.status === "error" || a.lastError ? "failed" : typeof outcome === "string" ? outcome : a.status;
      return [{ agentId: a.id, lead: child?.parent ?? a.id, role: child?.name || a.title || a.provider, status, active, count: counts.get(a.id) }];
    });
    return { rows };
  });
  async function stop(paseo: Api, workspace: string, lead?: string) {
    assignments.revoke(workspace, lead);
    await stopMembers(paseo, workspace, lead);
  }
  const cleanups = [
    server.addHook("agent.turn.after", async ({ agent, outcome }, { paseo }) => {
      if (!agent.workspaceId) return;
      if (agent.metadata["cli-remote.team"] && outcome.kind === "canceled")
        await stop(paseo, agent.workspaceId, agent.id);
      if (!agent.parentAgentId) return;
      const ref = paseo.agents.ref(agent.id);
      const snapshot = (await ref.refresh())?.agent;
      if (snapshot && memberOf(snapshot, agent.workspaceId)?.parent === agent.parentAgentId)
        await ref.setMetadata({ [outcomeKey]: outcome.kind });
    }),
    server.addHook("agent.archive.after", async ({ agent }, { paseo }) => {
      if (agent.workspaceId && agent.metadata["cli-remote.team"])
        await stop(paseo, agent.workspaceId, agent.id);
    }),
    server.addHook("workspace.archive.after", async ({ workspace }, { paseo }) => {
      await stop(paseo, workspace.id);
    }),
  ];
  return () => cleanups.forEach(stop => stop());
}
