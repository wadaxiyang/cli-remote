import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { ask } from "../daemon";
import { boundWorker, encodeWorker } from "../registry";
import { machine } from "../machine";
import { rsh } from "../ssh";
import { HANDSHAKE_MAX_BYTES, REMOTE_PATH } from "../wire";
import { backends, reportSchema, selected, type Backend, type Report, type Selection } from "./report";

export function reports(name: Selection, data: Record<string, unknown>) {
  return selected(name).map(backend => {
    // A pre-balance center can still serve the other three reports.
    if (name === "all" && backend === "dsh" && data?.dsh === undefined) {
      return [backend, { status: "unavailable", reason: "no_quota" }] as const;
    }
    const result = reportSchema.safeParse(data?.[backend]);
    if (!result.success || (result.data.status === "available" &&
        (backend === "dsh") !== !!result.data.balances)) {
      throw new Error("invalid usage response. Update cli-remote and restart cli-remoted on the center.");
    }
    return [backend, result.data] as const;
  });
}

export async function localUsage(name: Selection, refresh: boolean) {
  const data = await ask<Record<string, unknown>>({ usage: name, refresh }, undefined, selected(name).includes("grok") ? 39_000 : 14_000)
    .catch(() => { throw new Error("cannot read usage. Check cli-remote daemon status on the center."); });
  return Object.fromEntries(reports(name, data));
}

export async function remoteUsage(host: string, name: Selection, refresh: boolean) {
  const worker = boundWorker(host);
  const suffix = worker ? " " + (refresh ? "refresh" : "cached") + " " + encodeWorker(worker) : refresh ? " refresh" : "";
  const [command, ...args] = rsh(name === "cc");
  try {
    const { stdout } = await promisify(execFile)(command, [
      ...args, "-o", "BatchMode=yes", "-T", host,
      `${REMOTE_PATH} exec cli-remoted usage ${name}${suffix}`,
    ], { timeout: selected(name).includes("grok") ? 43_000 : 17_000, maxBuffer: HANDSHAKE_MAX_BYTES });
    return JSON.parse(stdout);
  } catch {
    throw new Error("cannot read usage over SSH. Check the host, cli-remote version and daemon status on the center.");
  }
}

export const reasons = {
  missing_cli: "CLI not found on the center",
  login: "sign in with a subscription on the center",
  no_quota: "no subscription limits reported. Check the login and plan on the center",
  timeout: "usage query timed out",
  network: "network error contacting the provider",
  upstream: "provider service unavailable",
  protocol: "unexpected response from the provider CLI",
  query_failed: "usage query failed. Check the center's login, network and CLI version",
};

function display(backend: Backend, report: Report) {
  const title = ({ cc: "Claude Code", codex: "Codex", grok: "Grok Build", dsh: "DeepSeek Harness" })[backend];
  if (backend === "dsh" && report.status !== "available") {
    if (report.reason === "login") return title + " · sign in with dsh web on the center";
    if (report.reason === "no_quota") return title + " · no wallet balance reported";
  }
  if (report.status !== "available") return title + " · " + reasons[report.reason];
  return [
    [title, report.plan, report.observedAt, report.staleReason && "STALE · " + reasons[report.staleReason]].filter(Boolean).join(" · "),
    ...(report.totals ?? []).map(w => `  Total      ${w.formatted} (${w.currency})`),
    ...(report.balances ?? []).map(w => `  ${w.kind === "recharge" ? "Recharge" : "Bonus"}   ${w.formatted} (${w.currency})`),
    ...report.windows.map(w => {
      const filled = Math.round(w.usedPct / 5);
      const bar = "█".repeat(filled) + "░".repeat(20 - filled);
      const reset = w.resetsAt ? "   resets " + new Date(w.resetsAt).toLocaleString() : "";
      return `  ${w.label.padEnd(15)} ${bar}  ${w.usedPct}% used   ${w.remainingPct}% left${reset}`;
    }),
  ].join("\n");
}

export async function printUsage(args: string[], resolveHost: (flag: string | undefined, cc: boolean) => Promise<string>) {
  let name: Selection = "all", flag: string | undefined, json = false, refresh = false;
  while (args.length) {
    const arg = args.shift()!;
    if (arg === "--json") json = true;
    else if (arg === "--refresh") refresh = true;
    else if (name === "all" && (backends.some(b => b === arg) || arg === "claude")) name = arg === "claude" ? "cc" : arg as Backend;
    else if (flag === undefined && (arg === "--host" || arg.startsWith("--host="))) {
      flag = arg === "--host" ? args.shift() : arg.slice(7);
      if (!flag) throw new Error("--host requires a value");
    } else throw new Error("usage: cli-remote usage [cc|codex|grok|dsh] [--host <host>] [--json] [--refresh]");
  }
  const data = !flag && machine()?.role === "center"
    ? await localUsage(name, refresh)
    : await remoteUsage(await resolveHost(flag, name === "cc"), name, refresh);
  const entries = reports(name, data);
  console.log(json ? JSON.stringify(Object.fromEntries(entries)) : entries.map(([b, r]) => display(b, r)).join("\n\n"));
  if (!entries.some(([, r]) => r.status === "available")) process.exitCode = 1;
}
