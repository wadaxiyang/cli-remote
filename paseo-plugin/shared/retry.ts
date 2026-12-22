import type { Link } from "./dashboard";

// SSH has priority while disconnected. The last upstream state is only
// authoritative again once any missing output has been replayed.
export function retryNotice(row: Link) {
  if (row.state === "reconnecting" || (row.state === "connecting" && row.attempts > 0)) {
    return {
      kind: row.state === "connecting" ? "connecting" : row.reason === "ssh" ? "ssh" : "transport",
      since: row.reconnectSince ?? row.started, until: row.nextAttemptAt,
      attempt: row.attempts, limit: undefined,
    } as const;
  }
  if (row.state === "connected" && row.backend === "codex" && row.autoReview) {
    return { kind: "review", ...row.autoReview } as const;
  }
  const retry = row.upstreamRetry;
  if (row.state === "connected" && row.backend === "codex" && retry) {
    return {
      kind: retry.overloaded ? "overloaded" : "upstream", since: retry.since, until: retry.retryAt,
      attempt: retry.attempt, limit: retry.limit,
    } as const;
  }
}

export function retryText(t: (en: string, zh: string) => string, notice: NonNullable<ReturnType<typeof retryNotice>>, now: number) {
  const elapsed = Math.max(0, Math.floor((now - notice.since) / 1000));
  if (notice.kind === "review") {
    const { count, timeoutMs, busyUntil } = notice;
    const label = count > 1 ? t(count + " auto reviews · longest wait", count + " 项自动审批 · 最长等待")
      : t("Awaiting Codex auto review", "等待 Codex 自动审批");
    const budget = timeoutMs ? t("limit " + timeoutMs / 1000 + "s", "上限 " + timeoutMs / 1000 + " 秒")
      : t("no deadline", "不限时");
    return [label, t(elapsed + "s", elapsed + " 秒") + " / " + budget,
      busyUntil && busyUntil > now && t("Codex upstream is busy", "Codex 上游繁忙")].filter(Boolean).join(" · ");
  }
  const { kind, until, attempt, limit } = notice;
  const upstream = kind === "overloaded" || kind === "upstream";
  const reason = {
    overloaded: t("Codex upstream is busy", "Codex 上游繁忙"),
    upstream: t("Codex upstream retry", "Codex 上游重试"),
    ssh: t("SSH disconnected", "SSH 已断开"),
    transport: t("Center connection lost", "中心机连接中断"),
    connecting: t("Cannot reach center", "暂时无法连接中心机"),
  }[kind];
  const count = attempt ? (limit ? attempt + "/" + limit : String(attempt)) : "";
  const left = until == null ? 0 : Math.ceil((until - now) / 1000);
  const timing = left > 0
    ? (upstream ? t("Retry in " + left + "s", left + " 秒后重试") : t("Reconnect in " + left + "s", left + " 秒后尝试重连"))
    : upstream ? t("Retrying", "正在重试") : t("Reconnecting", "正在重连");
  return [reason, timing + (count ? " (" + count + ")" : ""),
    until == null && t("Waiting " + elapsed + "s · ETA unknown", "已等待 " + elapsed + " 秒，重试时间未知")].filter(Boolean).join(" · ");
}
