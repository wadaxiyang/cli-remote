import type { z } from "zod";
import { backends, ids, type workerSchema } from "./settings";

export type Worker = z.infer<typeof workerSchema>;

export function remoteDraft(context: string, provider: string | null) {
  return context === "new-workspace" ? backends.find(b => ids[b] === provider) : undefined;
}

// An SSH check alone cannot confirm daemon availability. Direct Codex only needs SSH.
export function health(worker?: Worker, failed = false, direct = false) {
  if (failed) return "failed";
  if (!worker) return "checking";
  if (!worker.host) return "unbound";
  if (!direct && worker.centerDaemon === false) return "stopped";
  if (!worker.centerVersion || (!direct && worker.centerDaemon == null)) return "unknown";
  if (worker.centerVersion !== worker.version) return "mismatch";
  return "ready";
}
