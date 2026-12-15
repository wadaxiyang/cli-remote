import { useEffect, useState, type ReactNode } from "react";
import { Pressable, Text, View } from "react-native";
import type { PluginTheme } from "@getpaseo/plugin";
import { useSubscription } from "@getpaseo/plugin/client";
import { labels, type Backend } from "../shared/settings";
import { quotas, type Link, type Quota } from "../shared/dashboard";
import { useForeground } from "./health";
import type { useWords } from "./locale";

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

export function Button({ c, text, press, disabled, danger }: {
  c: Colors; text: string; press(): void; disabled?: boolean; danger?: boolean;
}) {
  return <Pressable accessibilityRole="button" accessibilityState={{ disabled }} onPress={press} disabled={disabled}
    style={({ pressed }) => ({ backgroundColor: c.surface2, borderRadius: 8, paddingVertical: 9, paddingHorizontal: 12,
      opacity: disabled ? 0.48 : pressed ? 0.7 : 1 })}>
    <Text style={{ color: danger ? c.statusDanger : c.foreground, fontWeight: "600" }}>{text}</Text>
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

export function useQuotas() {
  const visible = useForeground();
  const [input, setInput] = useState({ nonce: 0, refresh: false });
  const [reports, setReports] = useState<Partial<Record<Backend, Quota>>>({});
  const subscription = useSubscription(quotas, input, row => setReports(all => ({ ...all, [row.backend]: row })));
  useEffect(() => {
    if (!visible) return;
    const timer = setInterval(() => setInput(v => ({ nonce: v.nonce + 1, refresh: false })), 65_000);
    return () => clearInterval(timer);
  }, [visible]);
  const loading = subscription.status === "connecting" || subscription.status === "live";
  return { reports, loading, error: subscription.status === "error",
    refresh: () => setInput(v => ({ nonce: v.nonce + 1, refresh: true })) };
}
