import type { z } from "zod";
import { backends, ids, type workerSchema } from "./settings";
import type { Quota } from "./dashboard";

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

export function walletTotals(row: Quota) {
  return row.balances?.map(({ id, remaining }) => {
    const symbol = id === "total-cny" ? "¥" : "$";
    const amount = Math.abs(remaining);
    const prefix = remaining < 0 ? "-" : "";
    return prefix + (amount > 0 && amount < 0.01 ? "<" + symbol + "0.01" : symbol + amount.toFixed(2));
  }).join(" · ");
}

export function summaryWindows(row: Quota) {
  const selected = row.windows.filter(w => w.summary);
  return selected.length ? selected : row.windows;
}
