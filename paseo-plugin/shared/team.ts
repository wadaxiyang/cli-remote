import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

const id = z.string().min(1);
const version = z.string().regex(/^[a-f0-9]{64}$/);
export const teamSchema = z.object({
  maxParallel: z.number().int().min(0).max(16).optional(),
  maxAssignments: z.number().int().min(0).max(100).optional(),
  lead: id, members: z.array(id).min(1).max(16),
}).strict().refine(t => new Set(t.members).size === t.members.length);
export type Team = z.infer<typeof teamSchema>;
export const teamRpc = defineRpc({
  name: "team.workspace",
  input: z.discriminatedUnion("action", [
    z.object({ workspaceId: id, action: z.literal("read") }).strict(),
    z.object({ workspaceId: id, version, action: z.literal("save"), team: teamSchema.nullable() }).strict(),
    z.object({ workspaceId: id, version, action: z.literal("start"), team: teamSchema }).strict(),
  ]),
  output: z.object({
    reviewRequired: z.boolean(), team: teamSchema.nullable(), agentId: id.optional(), version,
    profiles: z.array(z.object({
      id, name: id, provider: id, model: id, modeId: id, thinkingOptionId: id.optional(), notes: z.string().optional(),
    })),
  }),
});

export const activityRpc = defineRpc({
  name: "team.activity",
  input: z.object({ workspaceId: id, archive: id.optional() }).strict(),
  output: z.object({ rows: z.array(z.object({
    agentId: id, lead: id, role: id, status: id, active: z.boolean(), count: z.number().optional(),
  })) }),
});
