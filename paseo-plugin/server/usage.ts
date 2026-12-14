import {
  hashAccountKey,
  toneFromUsedPct,
  type UsageReport,
  type UsageSourceRegistration,
} from "@getpaseo/plugin/server/usage";
import { z } from "zod";
import { ids, labels, type Backend, type Connection } from "../shared/settings";
import { launch, run, status } from "./launch";

const input = z.object({ key: z.string() }).strict();
const available = z.object({
  status: z.literal("available"),
  observedAt: z.iso.datetime(),
  plan: z.string().optional(),
  windows: z.array(z.object({
    id: z.string(),
    label: z.string(),
    summary: z.boolean(),
    usedPct: z.number().min(0).max(100),
    remainingPct: z.number().min(0).max(100),
    durationSeconds: z.int().positive().optional(),
    resetsAt: z.iso.datetime().nullable(),
  })).min(1),
});
const cacheTtlMs = 60_000;

export function usageSource(backend: Backend, read: () => Promise<Connection>): UsageSourceRegistration {
  const id = ids[backend];
  let fetched: { key: string; at: number } | undefined;

  async function target() {
    const c = await read();
    if (!c[backend]) return;
    const host = c.host || process.env.CLI_REMOTE_HOST || (await status(c, false)).host;
    if (!host) return;
    const key = hashAccountKey(JSON.stringify([id, host, c.command, c.sshCommand]));
    return { c, host, key };
  }

  return {
    id,
    label: labels[backend],
    icon: "icon.svg",
    providers: [id],
    input,
    cacheTtlMs,
    async discover(scope) {
      if (scope.kind === "session" && scope.provider !== id) return [];
      const current = await target();
      if (!current) return [];
      return [{ key: current.key, provider: id, input: { key: current.key } }];
    },
    async fetch(value): Promise<UsageReport> {
      try {
        const current = await target();
        if (!current || current.key !== input.parse(value).key) {
          return { status: "error", error: "Connection changed. Refresh the usage list." };
        }
        const args = ["usage", backend, "--json", "--host", current.host];
        // Paseo normally serves a local hit for this period. A new fetch during
        // it means the cache was bypassed (e.g. the user selected Refresh).
        if (fetched?.key === current.key && Date.now() - fetched.at < cacheTtlMs) args.push("--refresh");
        const { output, ok } = await run(launch(current.c), args, 18_000);
        const data = JSON.parse(output)?.[backend];
        if (data?.status === "unavailable") {
          const detail = data.reason === "login"
            ? "Sign in with a subscription on the center."
            : "No quota reported. Check the center's login and subscription.";
          return { status: "unavailable", problem: { kind: "no_quota", detail } };
        }
        if (!ok || data?.status === "error") {
          const error = data?.reason === "missing_cli" ? "Install the official CLI on the center."
            : data?.reason === "timeout" ? "Usage request timed out."
            : "Check the center's login, network and CLI version.";
          return { status: "error", error };
        }
        const report = available.parse(data);
        fetched = { key: current.key, at: Date.now() };
        return {
          status: "available",
          observedAt: report.observedAt,
          planLabel: report.plan,
          windows: report.windows.map(w => ({
            ...w,
            shortLabel: w.label === "Weekly" ? "wk" : w.label,
            tone: toneFromUsedPct(w.usedPct),
          })),
        };
      } catch {
        return { status: "error", error: "Cannot read usage. Check cli-remote versions, SSH and the center daemon." };
      }
    },
  };
}
