import { defineRpc, defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";
import { backends, codexMode } from "./settings";

const backend = z.enum(backends);
const workspace = z.string().min(1).max(256);
export const linkSchema = z.object({
  activity: z.enum(["idle", "running", "approval"]).optional(),
  reason: z.enum(["ssh", "transport", "replay", "busy", "gone", "refused", "protocol", "identity", "timeout"]).optional(),
  lastContact: z.number().int().nonnegative().optional(),
  nextAttemptAt: z.number().int().nonnegative().optional(),
  autoReview: z.object({
    since: z.number().int().nonnegative(),
    count: z.number().int().positive(),
    timeoutMs: z.number().int().nonnegative(),
    busyUntil: z.number().int().nonnegative().optional(),
  }).optional(),
  lastAutoReview: z.enum(["approved", "denied", "timedOut", "aborted"]).optional(),
  upstreamRetry: z.object({
    since: z.number().int().nonnegative(),
    retryAt: z.number().int().nonnegative().optional(),
    attempt: z.number().int().positive().optional(),
    limit: z.number().int().positive().optional(),
    overloaded: z.boolean(),
  }).optional(),
  reconnectSince: z.number().int().nonnegative().optional(),
  pendingInputs: z.number().int().nonnegative().optional(),
  replayBytes: z.number().int().nonnegative().optional(),
  lingerMs: z.number().int().nonnegative().optional(),
  reloadPending: z.boolean().optional(),
  id: z.string(), backend, host: z.string(), version: z.string(), workerId: z.string(),
  model: z.string().optional(), effort: z.string().optional(),
  workspaceId: z.string().optional(), agentId: z.string().optional(),
  transport: z.enum(["daemon", "ssh"]), started: z.number(), changed: z.number(),
  state: z.enum(["connecting", "connected", "reconnecting", "failed", "closed"]),
  attempts: z.number(), reconnects: z.number().default(0),
});
export type Link = z.infer<typeof linkSchema>;
export const links = defineSubscription({
  name: "workspace.connections",
  input: z.object({ workspaceId: workspace, agentId: z.string().optional(), retryOnly: z.boolean().optional() }).strict(),
  event: z.object({ connections: z.array(linkSchema), unavailable: z.boolean(), observedAt: z.number().optional() }),
});
export const workerLinks = defineRpc({
  name: "worker.connections", input: z.object({}).strict(),
  output: z.object({ connections: z.array(linkSchema), incomplete: z.boolean() }),
});
export const reportSchema = z.object({
  ok: z.boolean(), version: z.string(),
  checks: z.array(z.object({ name: z.string(), detail: z.string(), result: z.enum(["ok", "warn", "fail"]) })),
  upstreams: z.array(z.object({ backend, installed: z.string().optional(), tested: z.string(),
    status: z.enum(["verified", "compatible", "untested", "incompatible"]), reason: z.string() })),
});
export type Report = z.infer<typeof reportSchema>;
export const eventSchema = z.object({
  time: z.iso.datetime(), version: z.string(), event: z.string(), result: z.string(), reason: z.string().optional(),
});
export type LogEntry = z.infer<typeof eventSchema>;
export const recentLogs = defineRpc({
  name: "worker.logs", input: z.object({}).strict(), output: z.array(eventSchema),
});
export const cleanupSchema = z.object({ busy: z.boolean(), items: z.array(z.string()), apply: z.boolean(), token: z.string().optional() });
export type Cleanup = z.infer<typeof cleanupSchema>;
export const cleanup = defineRpc({
  name: "worker.cleanup", input: z.object({ token: z.uuid().optional() }).strict(), output: cleanupSchema,
});
// Older CLI releases report only the byte count on SSH transfers.
export function transferPercent(stage: string) {
  const match = /^(100|[0-9]{1,2})% /.exec(stage);
  return match ? Number(match[1]) : undefined;
}

export const work = defineSubscription({
  name: "workspace.operation",
  input: z.object({ workspaceId: workspace.optional(), action: z.enum(["sync", "doctor", "codex"]), sessionMode: codexMode.optional() }).strict(),
  event: z.object({ stage: z.string(), report: reportSchema.optional(), backend: backend.optional(),
    done: z.boolean().optional(), ok: z.boolean().optional() }),
});

const target = { workspaceId: workspace, agentId: workspace };
const activity = z.enum(["idle", "running", "approval"]);
export const recovery = defineRpc({
  name: "codex.recovery",
  input: z.discriminatedUnion("action", [
    z.object({ ...target, action: z.literal("inspect") }).strict(),
    z.object({ ...target, action: z.literal("retry"), token: z.uuidv4() }).strict(),
    z.object({ ...target, action: z.literal("release"), token: z.uuidv4() }).strict(),
  ]),
  output: z.object({
    state: z.enum(["untracked", "connected", "shared", "absent", "detached", "released", "reopened", "busy", "changed"]),
    activity: activity.optional(), elapsedMs: z.number().nonnegative().optional(),
    remainingMs: z.number().nonnegative().optional(), token: z.uuidv4().optional(),
    validMs: z.number().nonnegative().optional(),
  }).strict(),
});
