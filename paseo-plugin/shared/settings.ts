import { defineRpc, defineSettings, defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";

export const meteredBackends = ["cc", "codex", "grok"] as const;
export const backends = [...meteredBackends, "dsh"] as const;
export type Backend = (typeof backends)[number];
export const icons = { cc: "icons/claude.svg", codex: "icons/codex.svg", grok: "icons/grok.svg", dsh: "icons/deepseek.svg" };
export const labels = { cc: "Claude Code (Remote)", codex: "Codex (Remote)", grok: "Grok Build (Remote)", dsh: "DeepSeek Harness (Remote)" };
export const ids = { cc: "cli-remote-cc", codex: "cli-remote-codex", grok: "cli-remote-grok", dsh: "cli-remote-dsh" };

export const codexMode = z.enum(["upstream", "read-only", "workspace-write", "agent", "full-access"]);
const workerMode = z.enum(["manual", "accept-edits", "auto", "full-access"]);
export const connectionSchema = z.object({
  host: z
    .string()
    .trim()
    .regex(/^(?!-)[^\s\x00-\x1f]*$/, "Enter one SSH destination, e.g. devbox")
    .default(""),
  command: z
    .string()
    .trim()
    .regex(/^(?:cli-remote|(?:~?\/)[^\x00-\x1f]+)$/, "Enter cli-remote or an absolute path")
    .default("cli-remote"),
  sshCommand: z
    .string()
    .trim()
    .regex(/^[^\x00-\x1f]*$/, "Enter a single line")
    .default(""),
  cc: z.boolean().default(true),
  codex: z.boolean().default(true),
  grok: z.boolean().default(true),
  dsh: z.boolean().default(true),
  alerts: z.boolean().default(false),
  ccLoginAlerts: z.boolean().default(false),
  threshold: z.number().int().min(1).max(99).default(20),
  codexDaemon: z.boolean().default(true),
  codexMode: codexMode.default("upstream"),
  codexReviewSeconds: z.string().trim().refine(s => !s || (/^\d+$/.test(s) && Number(s) <= 4_294_967)).default(""),
  ccMode: z.enum(["upstream", "default", "acceptEdits", "auto", "plan", "bypassPermissions"]).default("upstream"),
  grokMode: workerMode.default("auto"),
  dshMode: workerMode.default("auto"),
});
export type Connection = z.infer<typeof connectionSchema>;
const loginSchema = z.object({
  state: z.enum(["signedIn", "signedOut", "unavailable", "oldLauncher", "disabled"]),
  expiresAt: z.number().optional(),
}).strict();
export type ClaudeLogin = z.infer<typeof loginSchema>;
export const claudeLoginRpc = defineRpc({
  name: "cc.login",
  input: z.object({}).strict(),
  output: loginSchema,
});
export const connectionSettings = defineSettings({
  id: "connection",
  scope: "host",
  version: 1,
  schema: connectionSchema,
});

export const workerSchema = z.object({
  role: z.enum(["unconfigured", "center", "worker"]),
  host: z.string().optional(),
  version: z.string(),
  hostname: z.string().optional(),
  workerId: z.string().optional(),
  centerId: z.string().optional(),
  centerHostname: z.string().optional(),
  centerDaemon: z.boolean().optional(),
  binding: z.string().optional(),
  features: z.array(z.string()).optional(),
  centerVersion: z.string().optional(),
});
export const resultSchema = z.object({ ok: z.boolean(), output: z.string() });
export const statusRpc = defineRpc({
  name: "connection.status",
  input: z.object({ remote: z.boolean() }),
  output: workerSchema,
});
// Large downloads can outlive Paseo's request/response timeout.
export const operation = defineSubscription({
  name: "worker.run",
  input: z.object({ action: z.enum([...backends, "sync"]) }),
  event: resultSchema,
});

const healthView = z.enum(["sidebar", "quick", "draft", "dashboard", "paused"]);
export type HealthView = z.infer<typeof healthView>;
const healthEvent = z.object({
  worker: workerSchema.optional(),
  error: z.enum(["local", "remote"]).optional(),
  checkedAt: z.number(),
  checking: z.boolean(),
});
export type HealthEvent = z.infer<typeof healthEvent>;
export const healthStream = defineSubscription({
  name: "connection.health",
  input: z.object({ view: healthView, revision: z.string().optional(), retry: z.number().int().nonnegative() }).strict(),
  event: healthEvent,
});
