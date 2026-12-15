import { z } from "zod";
import { realpathSync } from "node:fs";
import { nodeId, workspaceId } from "../platform";

// Only forward model preferences. Never send a settings file, arbitrary env,
// API keys, hooks, MCP servers, or a worker directory to the center.
const name = z.string().min(1).max(512).regex(/^[^\x00-\x1f]+$/);
const effort = z.enum(["low", "medium", "high", "xhigh"]);
const maxEffort = z.enum([...effort.options, "max"]);
const fields = z.object({
  model: name.optional(),
  availableModels: z.array(name).max(256).optional(),
  modelOverrides: z.record(name, name).optional(),
  effortLevel: effort.optional(),
  maxEffortLevel: maxEffort.optional(),
  modelSettings: z.record(name, z.object({ effortLevel: effort.optional(), maxEffortLevel: maxEffort.optional() })).optional(),
  permissions: z.object({ defaultMode: z.enum(["default", "acceptEdits", "plan", "auto", "dontAsk"]).optional() }).optional(),
});
export const scopeSchema = z.object({
  project: z.string().regex(/^[a-f0-9]{64}$/),
  settings: fields,
});
export type Scope = z.infer<typeof scopeSchema>;

export async function modelSettings(cwd: string) {
  const { filterEscalatingDefaultMode, resolveSettings } = await import("@anthropic-ai/claude-agent-sdk");
  const settings = filterEscalatingDefaultMode(await resolveSettings({ cwd, settingSources: ["project", "local"] }));
  const model = settings.env?.ANTHROPIC_MODEL || process.env.ANTHROPIC_MODEL || settings.model;
  const effortLevel = effort.safeParse(settings.env?.CLAUDE_CODE_EFFORT_LEVEL).data ?? settings.effortLevel;
  const parsed = fields.safeParse({ ...settings, model, effortLevel });
  if (!parsed.success) throw new Error("invalid Claude project model preferences");
  return parsed.data;
}

export async function projectScope(host: string, cwd: string): Promise<Scope> {
  const project = workspaceId(host, nodeId(), realpathSync(cwd));
  const settings = await modelSettings(cwd);
  const value = { project, settings };
  if (Buffer.byteLength(JSON.stringify(value)) > 48 * 1024) throw new Error("Claude model preferences too large");
  return value;
}
