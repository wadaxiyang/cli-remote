import Big from "big.js";
import { classify, failure } from "../catalog/errors";
import { z } from "zod";
import type { SDKControlGetUsageResponse } from "@anthropic-ai/claude-agent-sdk";
import { backends, type Backend } from "../backends";
export { backends, type Backend };
export type Selection = Backend | "all";
export const selected = (name: Selection): readonly Backend[] => name === "all" ? backends : [name];

const label = z.string().min(1).max(100).regex(/^[\p{L}\p{N} ._()+/-]+$/u);
const windowSchema = z.object({
  id: z.string().max(100).regex(/^[a-z0-9._-]+$/),
  label,
  usedPct: z.number().min(0).max(100),
  remainingPct: z.number().min(0).max(100),
  durationSeconds: z.int().positive().optional(),
  resetsAt: z.iso.datetime().nullable(),
  summary: z.boolean(),
});
type Window = z.infer<typeof windowSchema>;
const decimal = z.string().max(80).regex(/^-?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d{1,3})?$/i)
  .refine(s => Number.isFinite(Number(s)) && Math.abs(Number(s)) < 1e18);
const wallet = z.object({ currency: z.enum(["CNY", "USD"]), balance: decimal });
const amount = wallet.extend({
  formatted: z.string().max(40).regex(/^[<-]?[¥$][0-9,]+\.\d{2}$/),
});
const balance = amount.extend({ kind: z.enum(["recharge", "bonus"]) });
const wallets = z.array(wallet).max(2);

export const reasonSchema = z.enum(["no_quota", "login", "missing_cli", "timeout", "network", "upstream", "protocol", "query_failed"]);
export const reportSchema = z.discriminatedUnion("status", [
  z.object({
    status: z.literal("available"),
    observedAt: z.iso.datetime(),
    staleReason: z.enum(["timeout", "network", "upstream"]).optional(),
    plan: label.optional(),
    windows: z.array(windowSchema).max(48),
    balances: z.array(balance).min(1).max(4).optional(),
    totals: z.array(amount).min(1).max(2).optional(),
  }).refine(r => r.windows.length ? !r.balances && !r.totals : !!r.balances && !!r.totals),
  z.object({
    status: z.enum(["unavailable", "error"]),
    reason: reasonSchema,
  }),
]);
export type Report = z.infer<typeof reportSchema>;

function add(windows: Window[], id: string, name: string, used: number | null | undefined,
  reset: string | number | null | undefined, durationSeconds?: number, summary = true) {
  if (typeof used !== "number" || !Number.isFinite(used) || used < 0 || used > 100) return;
  const date = reset != null ? new Date(reset) : null;
  const parsed = windowSchema.safeParse({
    id, label: name, usedPct: used, remainingPct: Number((100 - used).toFixed(6)),
    resetsAt: date && Number.isFinite(date.getTime()) ? date.toISOString() : null,
    durationSeconds, summary,
  });
  if (parsed.success && !windows.some(w => w.id === id) && windows.length < 48) windows.push(parsed.data);
}

function report(windows: Window[], plan?: string | null): Report {
  if (!windows.length) return { status: "unavailable", reason: "no_quota" };
  if (!windows.some(w => w.summary)) windows[0].summary = true;
  return {
    status: "available", observedAt: new Date().toISOString(), windows,
    plan: label.safeParse(plan).data,
  };
}

const slug = (text: string) => text.toLowerCase().replace(/[^a-z0-9._-]+/g, "-");

export function claudeReport(data: Pick<SDKControlGetUsageResponse,
  "rate_limits_available" | "rate_limits" | "subscription_type">): Report {
  const limits = data.rate_limits;
  const windows: Window[] = [];
  if (limits && data.rate_limits_available) {
    function append(id: string, name: string, row: NonNullable<typeof limits>["five_hour"]) {
      if (row?.utilization == null) return;
      const used = row.utilization >= 100 ? 100 : row.utilization_precise ?? row.utilization;
      add(windows, id, name, used, row.resets_at, id === "five_hour" ? 18000 : 604800,
        id === "five_hour" || id === "seven_day");
    }
    append("five_hour", "5h", limits.five_hour);
    append("seven_day", "Weekly", limits.seven_day);
    append("seven_day_opus", "Opus weekly", limits.seven_day_opus);
    append("seven_day_sonnet", "Sonnet weekly", limits.seven_day_sonnet);
    append("seven_day_oauth_apps", "OAuth apps weekly", limits.seven_day_oauth_apps);
    for (const row of limits.model_scoped ?? []) {
      append(`seven_day_${slug(row.display_name)}`, `${row.display_name} weekly`, row);
    }
  }
  return report(windows, data.subscription_type);
}

const slot = z.object({
  usedPercent: z.number(), windowDurationMins: z.int().positive().nullish(), resetsAt: z.number().nullish(),
}).nullish().catch(null);
const bucket = z.object({
  limitId: z.string().nullish(), limitName: z.string().nullish(), planType: z.string().nullish(),
  primary: slot, secondary: slot,
});
const codexResponse = z.object({
  rateLimits: bucket, rateLimitsByLimitId: z.record(z.string(), bucket).nullish(),
});

export function codexReport(result: unknown): Report {
  const { rateLimits, rateLimitsByLimitId } = codexResponse.parse(result);
  const windows: Window[] = [];
  // The single-bucket field mirrors the default entry on newer servers.
  const fallback = rateLimits.limitId || "codex";
  const buckets = new Map([[fallback, rateLimits], ...Object.entries(rateLimitsByLimitId ?? {})] as const);
  for (const [key, data] of buckets) {
    const id = data.limitId || key;
    const scoped = id !== "codex";
    for (const field of ["primary", "secondary"] as const) {
      const value = data[field];
      if (!value) continue;
      const minutes = value.windowDurationMins;
      const duration = !minutes ? field : minutes === 10080 ? "Weekly" :
        minutes % 60 === 0 ? `${minutes / 60}h` : `${minutes}m`;
      // A weekly-only plan can move the same window from secondary to primary.
      // Preserve its identity for Paseo pins across plan changes.
      const identity = minutes ? minutes + "m" : field;
      add(windows, `${slug(id)}.${identity}`, scoped ? `${data.limitName || id} ${duration}` : duration,
        value.usedPercent, value.resetsAt == null ? null : value.resetsAt * 1000,
        minutes ? minutes * 60 : undefined, !scoped);
    }
  }
  return report(windows, rateLimits.planType ?? buckets.get("codex")?.planType);
}

const grokResponse = z.object({
  status: z.string(), period: z.string().nullish(), plan: z.string().nullish(),
  usedPercent: z.number().nullish(), resetsAt: z.string().nullish(),
});

export function grokReport(result: unknown): Report {
  const data = grokResponse.parse(result);
  if (data.status !== "ok") {
    const { status } = data;
    if (status === "no_quota") return { status: "unavailable", reason: "no_quota" };
    return failure(classify(status));
  }
  if (data.usedPercent != null && (data.usedPercent < 0 || data.usedPercent > 100)) return failure("protocol");
  const windows: Window[] = [];
  if (data.usedPercent != null) {
    const weekly = data.period === "weekly";
    add(windows, slug(data.period || "limit"), weekly ? "Weekly" : data.period || "Limit",
      Number(data.usedPercent.toFixed(2)), data.resetsAt, weekly ? 604800 : undefined);
  }
  return report(windows, data.plan);
}

// Preserve the original decimal in JSON. DSH Web truncates positive
// amounts, rounds debts, and distinguishes sub-cent amounts from zero.
function formatWallet(w: z.infer<typeof wallet>) {
  const symbol = w.currency === "CNY" ? "¥" : "$";
  const value = new Big(w.balance);
  if (value.eq(0)) return symbol + "0.00";
  if (value.abs().lt("0.01")) return (value.lt(0) ? "-" : "<") + symbol + "0.01";
  const [whole, cents] = value.abs().toFixed(2, value.lt(0) ? Big.roundHalfUp : Big.roundDown).split(".");
  return (value.lt(0) ? "-" : "") + symbol + BigInt(whole).toLocaleString("en-US") + "." + cents;
}

const dshResponse = z.object({ status: z.literal("ready"), value: wallets, bonusWallets: wallets });

export function dshReport(result: unknown): Report {
  if (result === null) return { status: "unavailable", reason: "login" };
  const parsed = dshResponse.safeParse(result);
  if (!parsed.success) return { status: "error", reason: "query_failed" };
  const balances = [
    ...parsed.data.value.map(w => ({ ...w, formatted: formatWallet(w), kind: "recharge" as const })),
    ...parsed.data.bonusWallets.map(w => ({ ...w, formatted: formatWallet(w), kind: "bonus" as const })),
  ];
  if (!balances.length) return { status: "unavailable", reason: "no_quota" };
  if (new Set(balances.map(w => w.kind + w.currency)).size !== balances.length) {
    return { status: "error", reason: "query_failed" };
  }
  // Sum the original decimals before formatting so fractional cents carry.
  const totals = [...new Set(balances.map(w => w.currency))].map(currency => {
    const sum = balances.filter(w => w.currency === currency).reduce((n, w) => n.plus(w.balance), new Big(0));
    const row = { currency, balance: sum.toString() };
    return { ...row, formatted: formatWallet(row) };
  });
  return { status: "available", observedAt: new Date().toISOString(), windows: [], balances, totals };
}
