import { useEffect, useState } from "react";
import type { ReactNode } from "react";
import { Pressable, Text, View } from "react-native";
import type { PluginTheme } from "@getpaseo/plugin";
import { labels, type Backend } from "../shared/settings";
import { retryNotice, retryText } from "../shared/retry";
import type { Link } from "../shared/dashboard";
import { useWords } from "./locale";

export type Colors = PluginTheme["colors"];
export type Texts = ReturnType<typeof useWords>;
export const line = { flexDirection: "row", flexWrap: "wrap", gap: 8, alignItems: "center" } as const;
export const time = (value?: string | number | null) => value ? new Date(value).toLocaleString() : "—";
export const name = (backend: Backend) => labels[backend].replace(" (Remote)", "");

export function Card({ c, title, children }: { c: Colors; title: string; children: ReactNode }) {
  return <View style={{ backgroundColor: c.surface1, borderColor: c.border, borderWidth: 1, borderRadius: 12, padding: 14, gap: 10 }}>
    <Text style={{ color: c.foreground, fontSize: 16, fontWeight: "600" }}>{title}</Text>
    {children}
  </View>;
}

export function Button({ c, text, press, disabled, danger, primary }: {
  c: Colors; text: string; press(): void; disabled?: boolean; danger?: boolean; primary?: boolean;
}) {
  return <Pressable accessibilityRole="button" accessibilityState={{ disabled }} onPress={press} disabled={disabled}
    style={({ pressed }) => ({ backgroundColor: primary ? c.accent : c.surface2, borderRadius: 8, paddingVertical: 9, paddingHorizontal: 12,
      opacity: disabled ? 0.48 : pressed ? 0.7 : 1 })}>
    <Text style={{ color: primary ? c.accentForeground : danger ? c.statusDanger : c.foreground, fontWeight: "600" }}>{text}</Text>
  </Pressable>;
}

export function Detail({ c, label, value, color }: { c: Colors; label: string; value: string; color?: string }) {
  return <View style={{ ...line, justifyContent: "space-between" }}>
    <Text style={{ color: c.foregroundMuted }}>{label}</Text>
    <Text selectable style={{ color: color ?? c.foreground, flexShrink: 1 }}>{value}</Text>
  </View>;
}

export function stateText(t: Texts, { state, attempts }: Link) {
  if (state === "failed" && attempts) return t("Retry failed", "重试失败");
  return { connecting: t("Connecting", "连接中"), connected: t("Connected", "已连接"),
    reconnecting: t("Reconnecting", "重连中"), failed: t("Connection failed", "连接失败"),
    closed: t("Closed", "已关闭") }[state];
}

export function RetryNotice({ row, c, offset = 0 }: { row: Link; c: Colors; offset?: number }) {
  const t = useWords();
  const notice = retryNotice(row);
  const [, tick] = useState(0);
  const running = !!notice;
  useEffect(() => {
    if (!running) return;
    const timer = setInterval(() => tick(n => n + 1), 1000);
    return () => clearInterval(timer);
  }, [running]);
  if (!notice) return null;
  return <Text style={{ color: c.statusWarning, fontSize: 13, paddingVertical: 4 }}>
    {retryText(t, notice, Date.now() + offset)}
  </Text>;
}

export function LinkDetails({ row, c, t, compact }: { row: Link; c: Colors; t: Texts; compact?: boolean }) {
  const [now, setNow] = useState(Date.now);
  const since = row.state === "reconnecting" ? row.reconnectSince : undefined;
  useEffect(() => {
    if (!since) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [since]);
  const elapsed = since ? Math.max(0, now - since) : 0;
  const reason = row.reason && {
    ssh: t("SSH disconnected", "SSH 已断开"), transport: t("Transport closed", "传输已关闭"),
    replay: t("Incomplete replay", "回放不完整"), busy: t("Already attached", "实例已连接"),
    gone: t("Instance unavailable", "实例不可用"), refused: t("Connection refused", "连接被拒绝"),
    protocol: t("Protocol error", "协议错误"), identity: t("Center changed", "中心机身份已变化"),
    timeout: t("Timeout", "连接超时"),
  }[row.reason];
  return <>
    <RetryNotice row={row} c={c} />
    {row.backend === "codex" && row.lastAutoReview && <Detail c={c} label={t("Last auto review", "上次自动审批")}
      value={{ approved: t("Approved", "通过"), denied: t("Denied", "拒绝"), timedOut: t("Timed out", "超时"),
        aborted: t("Aborted", "已中止") }[row.lastAutoReview]} />}
    {row.activity && !row.autoReview && row.state === "connected" && <Detail c={c} label={t("Task", "任务")}
      value={{ idle: t("Idle", "空闲"), running: t("Running", "执行中"), approval: t("Awaiting approval", "等待审批") }[row.activity]} />}
    {reason && <Detail c={c} label={t("Reason", "原因")} value={reason} />}
    {!!since && <Detail c={c} label={t("Reconnecting for", "重连耗时")} value={Math.floor(elapsed / 1000) + " s"} />}
    {!!since && row.lingerMs != null && <Detail c={c} label={t("Estimated retention left", "预计保留剩余")}
      value={Math.max(0, Math.ceil((row.lingerMs - elapsed) / 1000)) + " s"} />}
    {row.reloadPending && <Text style={{ color: c.statusWarning }}>{t("Center update waiting for idle", "中心机正在等待空闲重载")}</Text>}
    {!compact && <>
      {!!row.lastContact && <Detail c={c} label={t("Last contact", "最后通信")} value={time(row.lastContact)} />}
      {row.pendingInputs != null && <Detail c={c} label={t("Unacknowledged inputs", "待确认输入")} value={String(row.pendingInputs)} />}
      {row.replayBytes != null && <Detail c={c} label={t("Last known replay buffer", "最近回放缓存")} value={Math.ceil(row.replayBytes / 1024) + " KiB"} />}
    </>}
  </>;
}
