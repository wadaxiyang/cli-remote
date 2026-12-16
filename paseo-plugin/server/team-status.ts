import { defineAgentTool, type AgentToolContext } from "@getpaseo/plugin/server";
import { z } from "zod";

import { assignmentLabel, memberOf, outcomeKey, parentLabel } from "./team-assignments";

const query = z.object({
  agentId: z.string().min(1).optional(),
  // Only the worker supplies this field, before forwarding a create request.
  assignment: z.string().regex(/^[0-9a-f]{64}$/).optional(),
}).strict();

export function statusTool(lead: string, workspaceId: string) {
  return defineAgentTool({
    name: "team_status", description: "Inspect this lead's own Paseo assignments.", input: query,
    async execute({ agentId, assignment }, { agent, paseo, signal }: AgentToolContext) {
      if (agent.id !== lead || agent.workspaceId !== workspaceId || agent.parentAgentId ||
          !agent.metadata["cli-remote.team"]) throw new Error("Only the workspace lead can inspect assignments.");
      const labels = { [parentLabel]: lead, ...(assignment && { [assignmentLabel]: assignment }) };
      const page = await paseo.agents.list({
        filter: { workspaceId, labels }, order: "updated_at", page: { limit: 100 }, signal,
      });
      const members = page.entries.flatMap(({ agent: a }) => {
        if (a.workspaceId !== workspaceId || a.labels?.[parentLabel] !== lead || a.archivedAt ||
            (assignment && a.labels[assignmentLabel] !== assignment) || (agentId && agentId !== a.id)) return [];
        const child = memberOf(a, workspaceId);
        if (!child) return [];
        return [{ agentId: a.id, role: child.name, provider: a.provider, status: a.status,
          ...(a.metadata?.[outcomeKey] && { lastOutcome: a.metadata[outcomeKey] }),
          ...(a.attentionReason && { attention: a.attentionReason }),
          ...(a.lastError && { hasError: true }),
          pendingPermissions: a.pendingPermissions.length, updatedAt: a.updatedAt }];
      });
      if (agentId && !members.length) throw new Error("Assignment unavailable.");
      if (assignment && !members.length && (page.pageInfo.hasMore || page.entries.length))
        throw new Error("Cannot verify previous assignments.");
      // Never forward raw snapshots, tool arguments, approvals or reasoning.
      let lastReply: string | undefined;
      if (agentId) {
        const timeline = await paseo.agents.ref(agentId).timeline.refetch({ direction: "tail", limit: 32 });
        for (const { item } of [...timeline.entries].reverse()) {
          if (item.type === "user_message" || item.type === "error") break;
          if (item.type === "assistant_message") {
            lastReply = item.text.length > 3000 ? item.text.slice(0, 3000) + "… [truncated]" : item.text;
            break;
          }
        }
      }
      return { structuredContent: { members, lastReply, hasMore: page.pageInfo.hasMore } };
    },
  });
}
