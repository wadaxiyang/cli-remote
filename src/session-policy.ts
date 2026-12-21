import { createHash } from "node:crypto";
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { z } from "zod";

// A launcher may bind one ACP process to a role. Only the worker needs the
// argument templates. Never send them as model context or to the SSH peer.
const delegation = z.object({
  server: z.string().min(1),
  tool: z.string().min(1),
  taskField: z.string().min(1),
  recovery: z.object({ prepare: z.string().min(1).optional(), tool: z.string().min(1), label: z.string().min(1) }).optional(),
  choices: z.array(z.object({
    role: z.string().min(1),
    args: z.record(z.string(), z.unknown()),
  })).max(16),
});
const schema = z.object({ instructions: z.string().min(1), delegation }).strict();
export type SessionPolicy = z.infer<typeof schema>;

export function readPolicy(value: string | undefined): SessionPolicy | undefined {
  if (value === undefined) return;
  try { return schema.parse(JSON.parse(value)); }
  catch { throw new Error("invalid ACP session policy"); }
}

export const policy = readPolicy(process.env.CLI_REMOTE_SESSION_POLICY);
// The Claude SDK and the Codex app-server shim need the policy. Remove it at
// the last worker process, before starting any project tools or MCP servers.
export function consumePolicy() {
  delete process.env.CLI_REMOTE_SESSION_POLICY;
}

// Reserve known delegation entry points across MCP servers. A tool name
// cannot establish what an arbitrary external program actually does.
const delegationNames = new Set([
  "agent", "task", "delegate", "delegatetask", "delegatetoagent", "handofftoagent",
  "teamcreate", "createteam", "teamprepare", "teamstatus", "sendagentprompt",
  "sendinput", "resumeagent", "followuptask", "sendmessagetoagent",
]);

export function isDelegationTool(name: string) {
  // Include forwarded MCP names (mcp__server__tool) and common case/separator variants.
  const tool = name.split(/__|[.:/]/).at(-1)!.replace(/[-_]/g, "").toLowerCase();
  return delegationNames.has(tool) || /^(spawn|create|start|run|launch|invoke|call|delegate)(sub)?agents?$/.test(tool);
}

const request = z.object({ role: z.string(), task: z.string().trim().min(1) }).strict();

const assignmentRequest = request.extend({
  taskId: z.string().trim().min(1).max(100).optional(), retryOf: z.string().min(1).max(100).optional(),
});
const lookup = z.object({ agentId: z.string().min(1).optional() }).strict();
const results = z.object({ members: z.array(z.object({ agentId: z.string().min(1), status: z.string() })),
  labels: z.record(z.string(), z.string()).optional() });
type Call = { name: string; arguments: Record<string, unknown> };
type Result = Awaited<ReturnType<Client["callTool"]>>;

export function restrictedTools(rule: SessionPolicy["delegation"]) {
  const roles = rule.choices.map(c => c.role);
  const recovery = roles.length ? rule.recovery : undefined;
  const pending = new Set<string>();
  return {
    targets: [rule.tool, ...(recovery ? [recovery.tool] : []), ...(recovery?.prepare ? [recovery.prepare] : [])],
    list: roles.length ? [{
      name: "delegate", _meta: { "anthropic/alwaysLoad": true }, description: "Assign a task to one configured team member. Returns immediately.",
      inputSchema: { type: "object" as const, additionalProperties: false, required: ["role", "task"],
        properties: { role: { type: "string", enum: roles }, task: { type: "string" },
          ...(recovery?.prepare && {
            taskId: { type: "string", description: "Stable identifier for this work. Reuse when rephrasing." },
            retryOf: { type: "string", description: "Explicit rerun of a finished member. Supply its latest agentId." },
          }) } },
    }, ...(recovery ? [{
      name: "team_status", _meta: { "anthropic/alwaysLoad": true },
      description: "Recover recent assignments for this lead, or pass a listed agentId for its latest reply. Do not poll.",
      inputSchema: { type: "object" as const, additionalProperties: false, properties: { agentId: { type: "string" } } },
    }] : [])] : [],
    // Enforce the same boundary on direct calls even if tools/list was skipped.
    resolve(name: string, args: unknown) {
      if (recovery && name === "team_status") {
        const parsed = lookup.safeParse(args ?? {});
        if (parsed.success) return { name: recovery.tool, arguments: parsed.data };
      }
      if (name !== "delegate") return;
      const parsed = (recovery?.prepare ? assignmentRequest : request).safeParse(args);
      if (!parsed.success) return;
      const choice = rule.choices.find(c => c.role === parsed.data.role);
      if (!choice) return;
      const argsForTool: Record<string, unknown> = { ...choice.args, [rule.taskField]: parsed.data.task };
      if (!recovery) return { name: rule.tool, arguments: argsForTool };
      const { taskId, retryOf } = parsed.data as z.infer<typeof assignmentRequest>;
      const identity = retryOf ? [choice.role, "retry", retryOf] :
        taskId ? [choice.role, "id", taskId] : [choice.role, parsed.data.task];
      const assignment = createHash("sha256").update(JSON.stringify(identity)).digest("hex");
      argsForTool.labels = { ...choice.args.labels as object, [recovery.label]: assignment };
      return { name: rule.tool, arguments: argsForTool, assignment, role: choice.role, retryOf };
    },
    // The process-local guard covers calls racing before the new child is
    // visible. After reconnect the source of truth is the parent-scoped SDK query.
    async dispatch(call: Call & { assignment?: string; role?: string; retryOf?: string }, invoke: (call: Call) => Promise<Result>) {
      const { assignment, role, retryOf, ...target } = call;
      if (!assignment || !recovery) return invoke(target);
      if (pending.has(assignment)) throw new Error("Assignment in progress. Wait for its notification.");
      pending.add(assignment);
      try {
        const check = await invoke(recovery.prepare ?
          { name: recovery.prepare, arguments: { assignment, role, ...(retryOf && { retryOf }) } } :
          { name: recovery.tool, arguments: { assignment } });
        if (recovery.prepare && check.isError) return check;
        const found = results.safeParse(check.structuredContent);
        if (check.isError || !found.success) throw new Error("Could not verify assignment history. Check team_status before retrying.");
        const previous = found.data.members[0];
        if (!previous) {
          if (recovery.prepare) {
            if (!found.data.labels || !Object.keys(found.data.labels).length) throw new Error("No team reservation.");
            target.arguments.labels = { ...found.data.labels, ...target.arguments.labels as object };
          }
          return await invoke(target);
        }
        const receipt = { ...previous, reused: true };
        return { content: [{ type: "text" as const, text: JSON.stringify(receipt) }], structuredContent: receipt };
      } finally { pending.delete(assignment); }
    },
  };
}
