import { defineRpc, defineSettings, defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";

export const backends = ["cc", "codex", "grok"] as const;
export type Backend = (typeof backends)[number];
export const labels = { cc: "Claude Code (Remote)", codex: "Codex (Remote)", grok: "Grok Build (Remote)" };
export const ids = { cc: "cli-remote-cc", codex: "cli-remote-codex", grok: "cli-remote-grok" };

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
  codexDaemon: z.boolean().default(true),
});
export type Connection = z.infer<typeof connectionSchema>;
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
