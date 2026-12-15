import {
  hashAccountKey,
  toneFromUsedPct,
  type UsageReport,
  type UsageSourceRegistration,
} from "@getpaseo/plugin/server/usage";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { z } from "zod";
import { icons, ids, labels, type Backend, type Connection } from "../shared/settings";
import { launch, run, status } from "./launch";
import { providerError } from "./provider-error";

const input = z.object({ key: z.string() }).strict();
const available = z.object({
  status: z.literal("available"),
  observedAt: z.iso.datetime(),
  plan: z.string().optional(),
  staleReason: z.enum(["network", "timeout", "upstream"]).optional(),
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
const walletReport = z.object({
  status: z.literal("available"),
  observedAt: z.iso.datetime(),
  windows: z.array(z.never()).length(0),
  totals: z.array(z.object({
    currency: z.enum(["CNY", "USD"]),
    balance: z.string().max(80).regex(/^-?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d{1,3})?$/i)
      .transform(Number).pipe(z.number()),
  })).min(1).max(2),
  balances: z.array(z.object({
    currency: z.enum(["CNY", "USD"]),
    kind: z.enum(["recharge", "bonus"]),
    formatted: z.string().max(40).regex(/^[<-]?[¥$][0-9,]+\.\d{2}$/),
  })).min(1).max(4),
});

// Paseo 0.21 can pin balances but has no CNY unit. One credit represents
// one yuan. Keep the currency in the card label and omit the sidebar suffix.
function walletUsage(input: unknown): UsageReport {
  const report = walletReport.parse(input);
  const details = report.balances.map(({ kind, currency, formatted }) => ({
    id: kind + "-" + currency.toLowerCase(),
    label: kind === "recharge" ? "Recharge balance" : "Bonus balance",
    value: formatted,
  }));
  const balances = report.totals.map(({ currency, balance }) => ({
    id: "total-" + currency.toLowerCase(),
    label: "Total (" + currency + ")",
    shortLabel: "",
    unit: currency === "CNY" ? "credits" as const : "usd" as const,
    remaining: balance,
  }));
  return { status: "available", observedAt: report.observedAt, windows: [], balances, details };
}

const cacheTtlMs = 60_000;

export function quotaAlerts(send: PluginServerContext["notifications"]["send"]) {
  const seen = new Map<string, { reset?: string | null; level: number }>();
  return async (c: Connection, backend: Backend, key: string, data: UsageReport) => {
    if (!c.alerts || data.status !== "available") return;
    for (const w of data.windows) {
      if (w.remainingPct == null || (w.resetsAt && Date.parse(w.resetsAt) <= Date.now())) continue;
      const id = key + "/" + w.id;
      const level = w.remainingPct === 0 ? 2 : w.remainingPct <= c.threshold ? 1 : 0;
      const last = seen.get(id);
      if (!level) { seen.delete(id); continue; }
      if (last && last.reset === w.resetsAt && last.level >= level) continue;
      seen.set(id, { reset: w.resetsAt, level });
      try {
        const result = await send({
          key: hashAccountKey(JSON.stringify([id, level, w.resetsAt])),
          title: labels[backend] + (level === 2 ? " · 额度耗尽 / Exhausted" : " · 额度不足 / Low quota"),
          body: w.label + " · 剩余 / Remaining " + w.remainingPct + "%" +
            (w.resetsAt ? " · 重置 / Reset " + w.resetsAt : ""),
        });
        if (result.status === "rate_limited") seen.delete(id);
      } catch { seen.delete(id); }
    }
  };
}

export function usageSource(backend: Backend, read: () => Promise<Connection>, alert?: ReturnType<typeof quotaAlerts>) {
  const id = ids[backend];
  let cached: { key: string; at: number; report: UsageReport } | undefined;
  const inflight = new Map<string, Promise<UsageReport>>();

  async function target() {
    const c = await read();
    if (!c[backend]) return;
    const host = c.host || process.env.CLI_REMOTE_HOST || (await status(c, false)).host;
    if (!host) return;
    const key = hashAccountKey(JSON.stringify([id, host, c.command, c.sshCommand]));
    return { c, host, key };
  }

  async function query(current: NonNullable<Awaited<ReturnType<typeof target>>>, refresh: boolean): Promise<UsageReport> {
    const args = ["usage", backend, "--json", "--host", current.host];
    if (refresh) args.push("--refresh");
    const { output, ok } = await run(launch(current.c), args, backend === "grok" ? 45_000 : 18_000);
    const data = output.startsWith("{") ? JSON.parse(output)?.[backend] : undefined;
    if (backend === "grok" && !ok && !data) {
      return { status: "error", error: output === "cli-remote timed out" ? providerError("grok", "timeout")! :
        "Cannot read Grok usage. Check the SSH connection and center daemon." };
    }
    if (data?.status === "unavailable") {
      if (backend === "dsh") {
        const detail = data.reason === "login" ? "Sign in with dsh web on the center." : "No wallet balance reported.";
        return { status: "unavailable", problem: { kind: "no_quota", detail } };
      }
      const detail = data.reason === "login"
        ? "Sign in with a subscription on the center."
        : "No quota reported. Check the center's login and subscription.";
      return { status: "unavailable", problem: { kind: "no_quota", detail } };
    }
    if (!ok || data?.status === "error") {
      const error = data?.reason === "missing_cli" ? "Install the official CLI on the center."
        : data?.reason === "timeout" ? "Usage request timed out."
        : "Check the center's login, network and CLI version.";
      return { status: "error", error: backend === "grok" ? providerError("grok", data?.reason) ?? error : error };
    }
    if (backend === "dsh") return walletUsage(data);
    const report = available.parse(data);
    return {
      status: "available",
      observedAt: report.observedAt,
      planLabel: report.staleReason ? [report.plan, "Stale"].filter(Boolean).join(" · ") : report.plan,
      details: report.staleReason ? [{ id: "stale", label: "Last successful check", value: report.observedAt },
        { id: "reason", label: "Refresh failed", value: providerError("grok", report.staleReason)! }] : undefined,
      windows: report.windows.map(w => ({
        ...w,
        shortLabel: w.label === "Weekly" ? "wk" : w.label,
        tone: toneFromUsedPct(w.usedPct),
      })),
    };
  }

  async function get(expected?: string): Promise<UsageReport> {
    try {
      const current = await target();
      if (!current || (expected && current.key !== expected)) {
        return { status: "error", error: "Connection changed. Refresh the usage list." };
      }
      const { key } = current;
      const pending = inflight.get(key);
      if (pending) return pending;
      const hit = cached?.key === key && Date.now() - cached.at < cacheTtlMs &&
        cached.report.status === "available" &&
        !cached.report.windows.some(w => w.resetsAt && Date.parse(w.resetsAt) <= Date.now());
      if (hit && expected === undefined) return cached!.report;
      // Native Usage invokes fetch on a cache hit only for an explicit refresh.
      const request = query(current, hit).then(async report => {
        if (report.status === "available" && !report.details?.some(d => d.id === "stale")) {
          cached = { key, at: Date.now(), report };
          if (alert) await alert(await read(), backend, key, report);
        } else if (cached?.key === key) cached = undefined;
        return report;
      }).finally(() => inflight.delete(key));
      inflight.set(key, request);
      return await request;
    } catch {
      return { status: "error", error: "Cannot read usage. Check cli-remote versions, SSH and the center daemon." };
    }
  }

  const source: UsageSourceRegistration = {
    id,
    label: labels[backend],
    icon: icons[backend],
    providers: [id],
    input,
    cacheTtlMs,
    async discover(scope) {
      if (scope.kind === "session" && scope.provider !== id) return [];
      const current = await target();
      if (!current) return [];
      return [{ key: current.key, provider: id, input: { key: current.key } }];
    },
    async fetch(value) {
      const parsed = input.safeParse(value);
      return parsed.success ? get(parsed.data.key) : { status: "error", error: "Invalid account." };
    },
  };
  return Object.assign(source, { current: () => get() });
}
