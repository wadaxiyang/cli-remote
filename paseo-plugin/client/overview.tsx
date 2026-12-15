import { Pressable, ScrollView, Text, View } from "react-native";
import { useQuery } from "@tanstack/react-query";
import {
  useComposer, useRpc, useSettings, useWorkspace,
  type PluginComposerItemProps, type PluginPopoverProps, type PluginSidebarItemProps, type PluginSurfaceProps,
} from "@getpaseo/plugin/client";
import { SidebarRow } from "@getpaseo/plugin/client/ui";
import { backends, connectionSettings, statusRpc, type Backend, type Connection } from "../shared/settings";
import { workerLinks, type Link } from "../shared/dashboard";
import { health, remoteDraft, summaryWindows, walletTotals } from "../shared/overview";
import { Button, Card, Detail, line, name, stateText, time, useQuotas, type Colors, type Texts } from "./widgets";
import { useWords } from "./locale";

// All surfaces on a host share the same check, including failures. Typing in a
// composer or reopening the popover must not launch another SSH connection.
export function useHealth(id: string, revision?: string, direct = false) {
  const inspect = useRpc(statusRpc);
  const query = useQuery({
    queryKey: ["cli-remote", id, revision, "health"], enabled: revision !== undefined,
    staleTime: 45_000, refetchInterval: 60_000, retry: false,
    queryFn: async () => {
      try {
        const local = await inspect({ remote: false });
        if (!local.host) return { worker: local };
        try { return { worker: await inspect({ remote: true }) }; }
        catch { return { worker: local, remoteError: true }; }
      } catch { return { localError: true }; }
    },
  });
  const { worker, localError, remoteError } = query.data ?? {};
  return { worker, localError, remoteError, connected: !!worker?.host && !remoteError,
    state: health(worker, localError || remoteError, direct), checked: query.dataUpdatedAt,
    checking: query.isFetching, refresh: () => { void query.refetch({ cancelRefetch: false }); } } as const;
}

type State = ReturnType<typeof health> | "disabled" | "settings";
function label(t: Texts, state: State) {
  return {
    ready: t("Connected", "已连接"), failed: t("Check failed", "检查失败"),
    checking: t("Checking…", "检查中…"), unbound: t("No center configured", "未配置中心机"),
    unknown: t("Status unknown", "状态未知"), stopped: t("Daemon stopped", "守护进程未运行"),
    mismatch: t("Versions differ", "版本不一致"), disabled: t("Provider disabled", "后端已停用"),
    settings: t("Check settings", "请检查设置"),
  }[state];
}

function color(c: Colors, state: State) {
  if (state === "ready") return c.statusSuccess;
  if (state === "checking" || state === "unbound" || state === "unknown") return c.foregroundMuted;
  return state === "mismatch" ? c.statusWarning : c.statusDanger;
}

function Indicator({ c, id, backend }: { c: Colors; id: string; backend?: Backend }) {
  const t = useWords();
  const settings = useSettings(connectionSettings);
  const ready = settings.status === "ready";
  const disabled = ready && backend && !settings.values[backend];
  const check = useHealth(id, ready && !disabled ? settings.revision : undefined,
    ready && backend === "codex" && !settings.values.codexDaemon);
  const state = disabled ? "disabled" : ready || settings.status === "loading" ? check.state : "settings";
  const text = [check.worker?.host, label(t, state)].filter(Boolean).join(" · ");
  if (!backend) return <View accessible accessibilityLabel={text}
    style={{ width: 9, height: 9, borderRadius: 5, backgroundColor: color(c, state) }} />;
  return <Pressable accessibilityRole="button" accessibilityHint={t("Check again", "重新检查连接")}
    disabled={!ready || !!disabled || check.checking} onPress={check.refresh}
    style={{ paddingHorizontal: 6, paddingVertical: 4, maxWidth: 190 }}>
    <Text numberOfLines={1} style={{ color: color(c, state), fontSize: 12 }}>
      {check.checking ? "◌ " : "● "}{text}
    </Text>
  </Pressable>;
}

export function Preflight({ host, theme }: PluginComposerItemProps) {
  const composer = useComposer();
  const backend = remoteDraft(composer.context, composer.agent.provider);
  return backend ? <Indicator c={theme.colors} id={host.id} backend={backend} /> : null;
}

export function Sidebar({ host, theme, currentScreen, openPopover }: PluginSidebarItemProps) {
  return <SidebarRow icon="Server" active={currentScreen?.screenId === "overview"}
    trailing={<Indicator c={theme.colors} id={host.id} />} onPress={() => openPopover(QuickPanel)} />;
}

function useConnections(id: string, revision: string, host?: string) {
  const read = useRpc(workerLinks);
  const query = useQuery({
    queryKey: ["cli-remote", id, revision, "links", host], enabled: !!host,
    queryFn: () => read({}), staleTime: 5_000, refetchInterval: 15_000, retry: false,
  });
  const rows = query.isError ? [] : query.data?.connections.filter(row => row.host === host) ?? [];
  const count = rows.filter(row => row.state === "connected").length;
  const retrying = rows.filter(row => row.state === "reconnecting").length;
  return { rows, count, retrying, loading: !!host && query.isPending,
    incomplete: !host || query.isError || query.data?.incomplete };
}

function QuickPanel(props: PluginPopoverProps) {
  const settings = useSettings(connectionSettings);
  const t = useWords();
  const c = props.theme.colors;
  return <ScrollView style={{ backgroundColor: c.surface0 }} contentContainerStyle={{ padding: 16, gap: 12 }}>
    <View style={{ ...line, justifyContent: "space-between" }}>
      <Text style={{ color: c.foreground, fontWeight: "700", fontSize: 17 }}>cli-remote</Text>
      <Button c={c} text={t("Settings", "设置")} press={() => props.openScreen({ screenId: "overview", params: { tab: "settings" } })} />
    </View>
    {settings.status === "ready"
      ? <Summary key={JSON.stringify([props.host.id, settings.revision])} id={props.host.id}
          c={c} saved={settings.values} revision={settings.revision} />
      : <Text style={{ color: c.foregroundMuted }}>{label(t, settings.status === "loading" ? "checking" : "settings")}</Text>}
    <Button c={c} text={t("Manage · Diagnostics & updates  →", "管理 · 诊断与更新  →")}
      press={() => props.openScreen({ screenId: "overview" })} />
  </ScrollView>;
}

function Summary({ id, c, saved, revision }: { id: string; c: Colors; saved: Connection; revision: string }) {
  const t = useWords();
  const check = useHealth(id, revision);
  const { worker, state } = check;
  const links = useConnections(id, revision, worker?.host);
  return <>
    <View style={{ gap: 6 }}>
      <Detail c={c} label={t("Worker", "工作机")} value={[worker?.hostname, worker?.version].filter(Boolean).join(" · ") || "—"} />
      <Detail c={c} label={t("Center", "中心机")} value={[worker?.host, worker?.centerVersion].filter(Boolean).join(" · ") || "—"} />
      <Detail c={c} label={t("Connection", "连接")} value={label(t, state)} color={color(c, state)} />
      <Detail c={c} label={t("Center daemon", "中心机守护进程")}
        value={worker?.centerDaemon == null ? "—" : worker.centerDaemon ? t("Running", "运行中") : t("Stopped", "未运行")} />
      <Detail c={c} label={t("Active connections", "活跃连接")} value={links.incomplete ? "—" : links.loading ? "…" :
        String(links.count) + (links.retrying ? " · " + links.retrying + t(" reconnecting", " 个重连中") : "")} />
    </View>
    {check.connected && backends.some(b => saved[b]) && <QuickUsage c={c} saved={saved} />}
    <View style={line}>
      <Button c={c} text={t("Check", "检查连接")} disabled={check.checking} press={check.refresh} />
      <Text style={{ color: c.foregroundMuted, fontSize: 12 }}>{time(check.checked)}</Text>
    </View>
  </>;
}

function QuickUsage({ c, saved }: { c: Colors; saved: Connection }) {
  const t = useWords();
  const { reports, loading } = useQuotas();
  return <View style={{ borderTopWidth: 1, borderColor: c.border, paddingTop: 10, gap: 7 }}>
    <Text style={{ color: c.foregroundMuted, fontSize: 12 }}>{t("Remaining usage & balance", "剩余额度与余额")}</Text>
    {backends.filter(b => saved[b]).map(b => {
      const row = reports[b];
      const windows = row ? summaryWindows(row) : [];
      const value = row?.status === "available" ? walletTotals(row) || windows.map(w =>
        (w.label === "Weekly" ? t("Week", "周") : w.label) + " " + w.remainingPct + "%").join(" · ")
        : !row && loading ? "…" : "—";
      return <Detail key={b} c={c} label={name(b)} value={value}
        color={windows.some(w => !w.remainingPct) ? c.statusDanger :
          windows.some(w => w.remainingPct <= saved.threshold) ? c.statusWarning : undefined} />;
    })}
  </View>;
}

function ConnectionRow({ panel, row }: { panel: PluginSurfaceProps; row: Link }) {
  const t = useWords();
  const c = panel.theme.colors;
  const workspace = useWorkspace(row.workspaceId!);
  return <Pressable disabled={!panel.navigation} accessibilityRole="button"
    onPress={() => panel.navigation?.openAgent({ agentId: row.agentId!, serverId: panel.host.id })}>
    <Detail c={c} label={name(row.backend) + " · " + row.agentId?.slice(0, 8)}
      value={stateText(t, row) + (row.attempts ? " × " + row.attempts : "")}
      color={row.state === "connected" ? c.statusSuccess : row.state === "failed" ? c.statusDanger : c.statusWarning} />
    <Text numberOfLines={1} style={{ color: c.foregroundMuted }}>{workspace?.directory ?? row.workspaceId}</Text>
  </Pressable>;
}

export function WorkerConnections({ panel, revision, host }: {
  panel: PluginSurfaceProps; revision: string; host?: string;
}) {
  const t = useWords();
  const c = panel.theme.colors;
  const { rows, incomplete, loading } = useConnections(panel.host.id, revision, host);
  return <Card c={c} title={t("Worker connections", "工作机连接")}>
    {incomplete ? <Text style={{ color: c.statusWarning }}>{t("Connection data incomplete. Check the worker and center settings.",
      "连接数据不完整，请检查工作机与中心机设置。")}</Text>
      : !rows.length && <Text style={{ color: c.foregroundMuted }}>{loading ? t("Reading…", "读取中…") :
        t("No active Paseo connections to this center.", "当前工作机没有连接此中心机的 Paseo 会话。")}</Text>}
    {rows.map(row => <ConnectionRow key={row.id} panel={panel} row={row} />)}
  </Card>;
}
