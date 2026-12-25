import { useEffect, useState } from "react";
import { ActivityIndicator, ScrollView, Text, View } from "react-native";
import { useMutation, useQuery } from "@tanstack/react-query";
import type { SubscriptionEvent } from "@getpaseo/plugin";
import {
  useAgent, useComposers, useRpc, useSettings, useSubscription, useWorkspace,
  type PluginChatFooterItemProps, type PluginScreenProps, type PluginWorkspacePanelProps, type PluginAgentPanelProps,
} from "@getpaseo/plugin/client";
import { canOfferFullAccess, confirmFullAccess, fullMode } from "../shared/permissions";
import { backends, claudeLoginRpc, codexMode, connectionSettings, ids, type Backend, type Connection } from "../shared/settings";
import {
  cleanup, links, recentLogs, transferPercent, work, type Link, type Report,
} from "../shared/dashboard";
import { ConnectionSettings } from "./connection-settings";
import { useWords } from "./locale";
import { RetryNotice, LinkDetails, Card, Button, Detail, line, name, time, stateText, type Colors, type Texts } from "./widgets";
import { CodexRecovery } from "./recovery";
import { WorkerConnections } from "./overview";
import { useForeground, useHealth } from "./health";

type Task = "sync" | "doctor";
type Progress = SubscriptionEvent<typeof work>;
function CodexPermissions({ c, agentId, report }: { c: Colors; agentId: string; report?: Report }) {
  const t = useWords();
  const agent = useAgent(agentId);
  const [composer] = useComposers({ agentId });
  const mode = composer?.agent.mode;
  const [confirm, setConfirm] = useState<string>();
  const change = useMutation({
    mutationFn: async (from: string) => {
      if (!composer || !report || agent?.id !== agentId || agent.status !== "idle") throw new Error("Agent not ready");
      await confirmFullAccess(composer, report, from);
    },
  });
  useEffect(() => { setConfirm(undefined); }, [mode, agent?.status, report]);
  if (agent?.provider !== ids.codex || composer?.agent.provider !== ids.codex || !mode) return null;
  const label = ({
    "agent-full-access": t("Full access", "完全访问"), agent: t("Auto review", "自动审查"),
    "read-only": t("Read only", "只读"), "workspace-write": t("Workspace write", "工作区可写"),
  } as Record<string, string>)[mode] ?? mode;
  const offer = mode !== fullMode && canOfferFullAccess(report);
  return <View style={{ gap: 8 }}>
    <Detail c={c} label={t("Session permissions", "当前会话权限")} value={label}
      color={mode === fullMode ? c.statusWarning : undefined} />
    {offer && <View style={{ gap: 8 }}>
      <Text style={{ color: c.statusWarning }}>{t("Worker sandbox unavailable. Full access is available for this session.",
        "工作机沙箱不可用，可为此会话选择完全访问。")}</Text>
      {agent.status !== "idle" ? <Text style={{ color: c.foregroundMuted }}>{t("Wait for the session to be idle.", "请等待当前会话空闲。")}</Text>
        : confirm === mode ? <>
          <Text style={{ color: c.statusDanger }}>{t(
            "This session will have network access and access to all files this worker user can reach, without sandbox or command approvals. No command will be retried. Defaults stay unchanged.",
            "此会话将关闭沙箱和命令审批，可访问工作机当前用户的所有文件和网络。不会重试之前的命令，也不会修改默认权限。")}</Text>
          <View style={line}>
            <Button c={c} text={t("Cancel", "取消")} press={() => setConfirm(undefined)} />
            <Button c={c} danger text={t("Confirm for this session", "确认仅切换此会话")}
              press={() => { setConfirm(undefined); change.mutate(mode); }} />
          </View>
        </> : <View style={line}>
          <Button c={c} disabled={change.isPending} text={t("Switch to full access…", "切换到完全访问…")}
            press={() => setConfirm(mode)} />
        </View>}
    </View>}
    {change.isError && <Text style={{ color: c.statusDanger }}>{t("Mode change failed. Check the current session and center policy.",
      "切换失败，请检查会话状态和中心机策略。")}</Text>}
  </View>;
}

// Diagnose only when the user opens a connected Codex agent panel.
// A workspace-wide check already provides this report for its own rows.
type SessionProps = { c: Colors; workspaceId: string; agentId: string };
function SessionCheck(props: SessionProps) {
  const [composer] = useComposers({ agentId: props.agentId });
  const agent = useAgent(props.agentId);
  const current = composer?.agent.mode ?? agent?.currentModeId;
  const mode = codexMode.safeParse(current === fullMode ? "full-access" : current).data ?? "upstream";
  return <SessionReport key={mode} {...props} sessionMode={mode} />;
}
function SessionReport({ c, workspaceId, agentId, sessionMode }: SessionProps & { sessionMode: Connection["codexMode"] }) {
  const t = useWords();
  const [report, setReport] = useState<Report>();
  const check = useSubscription(work, { workspaceId, action: "codex", sessionMode }, event => {
    if (event.report) setReport(event.report);
  });
  return <>
    <CodexPermissions c={c} agentId={agentId} report={report} />
    {!report && <Text style={{ color: c.foregroundMuted }}>{check.status === "error" || check.status === "closed"
      ? t("Cannot check permissions. Check the worker CLI version.", "无法检查权限，请核对工作机 CLI 版本。")
      : t("Checking sandbox and full access…", "正在检查沙箱和完全访问能力…")}</Text>}
    {report && <Diagnosis c={c} results={{ codex: { stage: "codex", report } }} />}
  </>;
}

function Connections({ c, workspaceId, agentId, report }: { c: Colors; workspaceId: string; agentId?: string; report?: Report }) {
  const t = useWords();
  const [snapshot, setSnapshot] = useState<SubscriptionEvent<typeof links>>();
  const channel = useSubscription(links, { workspaceId, agentId }, setSnapshot);
  const unavailable = snapshot?.unavailable || channel.status === "error" || channel.status === "closed";
  const rows = snapshot?.connections ?? [];
  return <Card c={c} title={agentId ? t("Session connection", "会话连接") : t("Project connections", "项目连接")}>
    {unavailable ? <Text style={{ color: c.statusWarning }}>{t("Connection data unavailable. Check the workspace and update the worker CLI.", "无法读取连接状态，请检查工作区并更新工作机 CLI。")}</Text>
      : !rows.length && <Text style={{ color: c.foregroundMuted }}>{!snapshot ? t("Reading…", "读取中…")
        : t("No active remote transport. A session may be waiting for its first message.", "当前没有活动连接，会话可能在等待第一条消息。")}</Text>}
    {!unavailable && (agentId ? rows.slice(0, 1) : rows).map(row =>
      <View key={row.id} style={{ gap: 5 }}>
        <Detail c={c} label={name(row.backend) + " · " + row.agentId?.slice(0, 8)}
          value={stateText(t, row) + (row.attempts ? " × " + row.attempts : "")}
          color={row.state === "connected" ? c.statusSuccess : row.state === "failed" ? c.statusDanger : c.statusWarning} />
        <Text selectable style={{ color: c.foreground }}>{row.host} · {row.transport === "daemon" ? t("Daemon", "守护模式") : t("Direct SSH", "SSH 直连")} · v{row.version}</Text>
        {row.model && <Detail c={c} label={t("Model", "模型")} value={row.model} />}
        {row.effort && <Detail c={c} label={t("Thinking effort", "思考强度")} value={row.effort} />}
        <LinkDetails row={row} c={c} t={t} />
        {row.reconnects > 0 && <Text style={{ color: c.foregroundMuted }}>{t("Recovered connections", "成功重连")} · {row.reconnects}</Text>}
        <Text selectable style={{ color: c.foregroundMuted }}>{t("Worker", "工作机")} {row.workerId.slice(0, 8)} · {time(row.changed)}</Text>
        {row.backend === "codex" && row.state === "connected" && row.agentId && (agentId
          ? <SessionCheck c={c} workspaceId={workspaceId} agentId={row.agentId} />
          : <CodexPermissions c={c} agentId={row.agentId} report={report} />)}
      </View>)}
  </Card>;
}

export function RetryFooter({ host, agentId, theme }: PluginChatFooterItemProps) {
  const agent = useAgent(agentId);
  const visible = useForeground();
  const settings = useSettings(connectionSettings);
  if (!visible || settings.status !== "ready" || !agent) return null;
  if (agent.provider === ids.codex && settings.values.codex && settings.values.codexDaemon &&
      (agent.status === "error" || agent.status === "closed")) {
    return <CodexRecovery compact key={JSON.stringify([host.id, settings.revision, agent.workspaceId, agentId])}
      c={theme.colors} workspaceId={agent.workspaceId} agentId={agentId} />;
  }
  if (agent.status !== "running") return null;
  const backend = backends.find(b => ids[b] === agent.provider);
  if (!backend) return null;
  return <SessionRetry key={JSON.stringify([host.id, settings.revision, agent.workspaceId, agentId, backend])}
    c={theme.colors} workspaceId={agent.workspaceId} agentId={agentId} backend={backend} />;
}

function SessionRetry({ c, workspaceId, agentId, backend }: SessionProps & { backend: Backend }) {
  const [notice, setNotice] = useState<{ row: Link; offset: number }>();
  const stream = useSubscription(links, { workspaceId, agentId, retryOnly: true }, event => {
    const row = event.connections[0];
    setNotice(!event.unavailable && row?.backend === backend && row.agentId === agentId && row.workspaceId === workspaceId
      ? { row, offset: event.observedAt ? event.observedAt - Date.now() : 0 } : undefined);
  });
  if (!notice || stream.status === "error" || stream.status === "closed") return null;
  return <RetryNotice c={c} {...notice} />;
}

export function AgentConnection(props: PluginAgentPanelProps) {
  const agent = useAgent(props.params.agentId);
  const settings = useSettings(connectionSettings);
  const workspace = useWorkspace(props.workspaceId);
  const c = props.theme.colors;
  return <ScrollView contentContainerStyle={{ padding: 14, gap: 12 }}>
    <Text selectable style={{ color: c.foreground }}>{agent?.title ?? agent?.provider} · {props.host.label}</Text>
    <Text selectable style={{ color: c.foregroundMuted }}>{workspace?.directory}</Text>
    {agent?.provider === ids.codex && agent.workspaceId === props.workspaceId && settings.status === "ready" &&
      settings.values.codex && settings.values.codexDaemon &&
      <CodexRecovery key={JSON.stringify([props.host.id, settings.revision, props.workspaceId, props.params.agentId])}
        c={c} workspaceId={props.workspaceId} agentId={props.params.agentId} />}
    <Connections key={props.params.agentId} c={c} workspaceId={props.workspaceId} agentId={props.params.agentId} />
  </ScrollView>;
}

function Logs({ c }: { c: Colors }) {
  const t = useWords();
  const read = useRpc(recentLogs);
  const { mutate, data, isError, isPending } = useMutation({ mutationFn: () => read({}) });
  const [failed, setFailed] = useState(false);
  const [event, setEvent] = useState("");
  useEffect(() => { mutate(); }, [mutate]);
  const visible = (data ?? []).filter(x => (!failed || x.result === "failed") && (!event || event === x.event)).reverse();
  return <Card c={c} title={t("Recent worker events", "工作机最近事件")}>
    <View style={line}>
      <Button c={c} text={t("Refresh", "刷新")} press={() => mutate()} disabled={isPending} />
      <Button c={c} text={failed ? t("All results", "全部结果") : t("Failures only", "只看失败")} press={() => setFailed(!failed)} />
      {Array.from(new Set(data?.map(item => item.event))).map(key =>
        <Button c={c} key={key} text={(key === event ? "✓ " : "") + key} press={() => setEvent(event === key ? "" : key)} />)}
    </View>
    {isError && <Text style={{ color: c.statusDanger }}>{t("Cannot read worker logs.", "无法读取工作机日志。")}</Text>}
    {!visible.length && !isPending && <Text style={{ color: c.foregroundMuted }}>{t("No matching events", "没有匹配的事件")}</Text>}
    {visible.map((x, i) => <Detail key={i} c={c} label={time(x.time) + " · v" + x.version}
      color={x.result === "failed" ? c.statusDanger : undefined} value={[x.event, x.result, x.reason].filter(Boolean).join(" · ")} />)}
  </Card>;
}

function Maintenance({ c }: { c: Colors }) {
  const t = useWords();
  const clean = useRpc(cleanup);
  const result = useMutation({ mutationFn: clean });
  const data = result.data;
  return <Card c={c} title={t("Worker cleanup", "清理工作机")}>
    <Text style={{ color: c.foregroundMuted }}>{t("Preview expired caches, rotated logs and abandoned executors. Sessions and credentials are kept.", "预览过期缓存、轮换日志和残留执行器。保留会话与凭据。")}</Text>
    {data?.busy && <Text style={{ color: c.statusWarning }}>{t("Busy daemon. Runtime caches retained.", "守护进程忙，已保留运行时缓存。")}</Text>}
    {data && <Text selectable style={{ color: c.foreground }}>{data.apply ? t("Processed", "已处理") : t("Candidates", "待处理")} · {data.items.length}
      {data.items.length ? "\n" + data.items.join("\n") : ""}</Text>}
    {result.isError && <Text style={{ color: c.statusDanger }}>{t("Cleanup failed or preview expired. Preview again.", "清理失败或预览已过期，请重新预览。")}</Text>}
    <View style={line}>
      <Button c={c} text={t("Preview", "预览")} disabled={result.isPending} press={() => result.mutate({})} />
      {data?.token && <Button c={c} danger text={t("Confirm cleanup", "确认清理")} disabled={result.isPending}
        press={() => result.mutate({ token: data.token })} />}
    </View>
  </Card>;
}

function advice(t: Texts, check: Report["checks"][number]) {
  if (check.name === "codex runtime") return check.result === "warn"
    ? t("The first Codex session will install the runtime. Run diagnostics again afterwards.", "首次启动 Codex 时会安装执行包，安装后请重新诊断。")
    : t("Start Codex to repair the runtime, then retry.", "请启动 Codex 修复执行包，再重新诊断。");
  if (check.name === "worker version") return t("Sync the worker with its center.", "请同步工作机版本。");
  if (check.name === "codex full access") return t("Check managed permissions on the center.", "请检查中心机的受管权限。");
  if (check.name === "codex sandbox" && check.result === "warn") return t("Full access selected. Sandbox failure is a warning.", "已选择完全访问，沙箱失败仅作为警告。");
  if (check.name === "codex" && check.detail.includes("--full-access")) return t("Review the session below or change the default in Settings.", "可在下方为指定会话确认切换，或在设置中修改默认值。");
  if (check.detail.includes("bubblewrap missing")) return t("Sync the Codex runtime.", "请重新同步 Codex 执行包。");
  if (/sandbox|AppArmor/.test(check.detail)) return t("Ask the worker administrator to check AppArmor, user namespaces and container policy.", "请工作机管理员检查 AppArmor、用户命名空间和容器策略。");
  if (check.name === "ssh") return t("Check the SSH alias, port and center role.", "检查 SSH 别名、端口和中心机角色。");
  if (check.name === "daemon") return t("Run cli-remote daemon status on the center.", "在中心机执行 cli-remote daemon status。");
  if (check.name.includes("account")) return t("Check the center login and network, then refresh Usage in Paseo.", "检查中心机登录和网络，再到 Paseo 的 Usage 中刷新。");
  if (check.name.endsWith(" version")) return t("Compare the center CLI with the tested version.", "请核对中心机 CLI 和测试版本。");
  return t("Check recent worker logs.", "请查看最近的工作机日志。");
}

function Diagnosis({ c, results }: { c: Colors; results: Partial<Record<Backend, Progress>> }) {
  const t = useWords();
  return <>{backends.map(b => {
    const item = results[b];
    if (!item) return null;
    const report = item.report;
    const version = report?.upstreams.find(row => row.backend === b);
    const states = { verified: t("Verified", "已验证"), compatible: t("Compatible", "兼容"),
      incompatible: t("Incompatible", "不兼容"), untested: t("Untested", "未验证") };
    return <View key={b} style={{ gap: 7 }}>
      <Text style={{ color: c.foreground, fontWeight: "600" }}>{name(b)}</Text>
      {version && <Detail c={c} label={t("Installed / tested", "已安装 / 已测试")} value={
        (version.installed ?? "—") + " / " + version.tested + " · " + states[version.status]} />}
      {!report && <Text style={{ color: item.ok ? c.statusSuccess : c.statusDanger }}>
        {item.ok ? t("Basic check passed. Update the worker for details.", "基础检查通过，更新工作机后可查看详细结果。")
          : t("Check failed. Update the worker and check its logs.", "检查失败，请更新工作机并查看日志。")}</Text>}
      {report?.checks.filter(x => !x.name.endsWith(" version") || x.result !== "ok").map(x => {
        const title = x.name.endsWith(" account") ? t("Subscription", "订阅")
          : x.name === "codex runtime" ? t("Codex runtime", "Codex 执行包")
          : x.name === "worker version" ? t("Worker version", "工作机版本")
          : x.name === "codex sandbox" ? t("Worker sandbox", "工作机沙箱")
          : x.name === "codex full access" ? t("Full access available", "完全访问可用性")
          : x.name === b ? t("Execution", "执行环境") : x.name === "daemon" ? t("Daemon", "守护进程") : x.name;
        return <View key={x.name} style={{ gap: 3 }}>
          <Detail c={c} label={title} value={x.result === "ok" ? "✓" : x.result === "warn" ? t("Warning", "警告") : t("Failed", "失败")}
            color={x.result === "ok" ? c.statusSuccess : x.result === "warn" ? c.statusWarning : c.statusDanger} />
          {x.result !== "ok" && <Text selectable style={{ color: c.foregroundMuted }}>{advice(t, x)}{"\n"}{x.detail}</Text>}
        </View>;
      })}
    </View>;
  })}</>;
}

function Job({ workspaceId, action, receive }: { workspaceId?: string; action: Task; receive(p: Progress): void }) {
  const subscription = useSubscription(work, { workspaceId, action }, receive);
  useEffect(() => {
    if (subscription.status === "error") receive({ stage: action, done: true, ok: false });
  }, [subscription.status, receive, action]);
  return null;
}

type Panel = PluginWorkspacePanelProps | PluginScreenProps;
function ClaudeLoginStatus({ panel, revision, saved }: { panel: Panel; revision: string; saved: Connection }) {
  const t = useWords();
  const c = panel.theme.colors;
  const read = useRpc(claudeLoginRpc);
  const visible = useForeground();
  const check = useQuery({
    queryKey: ["cli-remote", panel.host.id, revision, "cc-login"],
    queryFn: () => read({}), enabled: visible, retry: false, staleTime: 60_000,
    refetchInterval: visible ? 3_600_000 : false,
  });
  const login = check.isError ? undefined : check.data;
  const end = login?.expiresAt;
  const expired = end != null && end <= Date.now();
  const soon = end != null && end <= Date.now() + 7 * 86_400_000;
  const label = login?.state === "oldLauncher" ? t("Worker launcher v0.2.3+ required", "需要 v0.2.3 或更高版本的工作机启动文件")
    : login?.state === "signedOut" ? t("Signed out", "未登录")
    : login?.state !== "signedIn" ? (check.isFetching ? t("Checking…", "检查中…") : t("Unable to verify", "暂时无法确认"))
    : expired ? t("Expired", "登录已到期") : soon ? t("Renew soon", "请尽快续登") : t("Signed in", "已登录");
  return <View style={{ gap: 6 }}>
    <Detail c={c} label={t("Claude Code sign-in", "Claude Code 登录状态")} value={label}
      color={expired || login?.state === "signedOut" ? c.statusDanger : soon ? c.statusWarning : undefined} />
    {login?.state === "signedIn" && <Detail c={c} label={t("Sign-in ends by", "登录最晚到期时间")}
      value={end == null ? t("Not reported", "未提供") : new Date(end).toLocaleString()} />}
    {(soon || login?.state === "signedOut") && <Text selectable style={{ color: c.foreground }}>
      {t("Run on the worker", "在工作机执行")} · cli-remote cc{saved.host ? " --host '" + saved.host.replaceAll("'", "'\\''") + "'" : ""} --cli auth login
    </Text>}
    <View style={line}>
      <Button c={c} text={t("Check sign-in", "检查登录")} disabled={check.isFetching} press={() => void check.refetch()} />
    </View>
  </View>;
}

function Control({ panel, saved, revision, directory }: {
  panel: Panel; saved: Connection; revision: string; directory?: string;
}) {
  const t = useWords();
  const c = panel.theme.colors;
  const workspaceId = "workspaceId" in panel ? panel.workspaceId : undefined;
  const { worker, localError, remoteError, checked, checking, refresh, connected } = useHealth(panel.host.id, revision, "dashboard");
  const enabled = backends.filter(b => saved[b]);
  const [action, setAction] = useState<Task>();
  const [progress, setProgress] = useState<Progress>();
  const [reports, setReports] = useState<Partial<Record<Backend, Progress>>>({});
  const [tab, setTab] = useState<"logs" | "settings" | "cleanup">();
  function run(task: Task) {
    setAction(task);
    setProgress({ stage: "inspect" });
    if (task === "doctor") setReports({});
  }
  function receive(p: Progress) {
    setProgress(p);
    const backend = p.backend;
    if (backend) setReports(rows => ({ ...rows, [backend]: p }));
    if (p.done) {
      setAction(undefined);
      if (action === "sync" && p.ok) setReports({});
      refresh();
    }
  }
  const stages: Record<string, string> = {
    inspect: t("Checking connection…", "检查连接中…"), release: t("Syncing signed release…", "同步签名版本…"),
    runtime: t("Checking Codex runtime…", "检查 Codex 执行包…"), verify: t("Verifying center…", "验证中心机…"),
    activate: t("Activating release…", "激活版本…"), sync: t("Sync", "同步"), doctor: t("Diagnostics", "诊断"),
    cc: "Claude Code…", codex: "Codex…", grok: "Grok Build…", dsh: "DeepSeek Harness…",
  };
  const syncing = action === "sync" && progress && !progress.done;
  const percent = syncing ? transferPercent(progress.stage) : undefined;
  const connectionCard = <>
    <Card c={c} title={t("Connection", "连接")}>
      <Detail c={c} label={t("Worker", "工作机")} value={(worker?.hostname ?? panel.host.label) + " · " + (worker?.version ?? "—")} />
      {worker?.workerId && <Detail c={c} label={t("Worker ID", "工作机 ID")} value={worker.workerId} />}
      <Detail c={c} label={t("Binding", "工作机绑定")} value={worker?.binding ?? t("Unbound", "未绑定")} />
      <Detail c={c} label={t("Center", "中心机")} value={[worker?.host, worker?.centerHostname !== worker?.host && worker?.centerHostname, worker?.centerVersion].filter(Boolean).join(" · ") || "—"} />
      {worker?.centerId && <Detail c={c} label={t("Center ID", "中心机 ID")} value={worker.centerId} />}
      <Detail c={c} label="SSH" value={remoteError ? t("Failed", "失败") : connected ? t("Connected", "已连接") : "—"}
        color={remoteError ? c.statusDanger : connected ? c.statusSuccess : c.foregroundMuted} />
      <Detail c={c} label={t("Center daemon", "中心机守护进程")}
        value={worker?.centerDaemon == null ? "—" : worker.centerDaemon ? t("Running", "运行中") : t("Stopped", "未运行")}
        color={worker?.centerDaemon === false ? c.statusDanger : undefined} />
      <Detail c={c} label={t("Last check", "最近检查")} value={time(checked)} />
      {saved.cc && worker?.host && <ClaudeLoginStatus panel={panel} revision={revision} saved={saved} />}
      {(localError || remoteError || worker?.centerDaemon === false) && <Text style={{ color: c.statusDanger }}>
        {localError ? t("Check the worker executable in Settings.", "请在设置中检查工作机程序路径。")
          : remoteError ? t("Check SSH and the center role.", "请检查 SSH 和中心机角色。") : t("Check cli-remote daemon status on the center.", "请在中心机检查 cli-remote daemon status。")}</Text>}
      {worker?.centerVersion && <Text style={{ color: c.foregroundMuted }}>
        {worker.centerVersion === worker.version ? t("Versions match", "两端版本一致")
          : t("Versions differ. Sync the worker with its center.", "两端版本不同，可从中心机同步。")}</Text>}
      {worker?.binding && worker.host !== worker.binding && <Text style={{ color: c.statusWarning }}>
        {t("Plugin override. Sync will not change the saved binding.", "插件使用了指定主机，同步不会更改工作机绑定。")}</Text>}
      <View style={line}>
        <Button c={c} text={t("Check", "检查连接")} disabled={checking}
          press={refresh} />
        <Button c={c} text={t("Sync from center", "从中心机同步")} disabled={!!action || worker?.role !== "worker" || !worker.host}
          press={() => run("sync")} />
        <Button c={c} text={workspaceId ? t("Diagnose project", "一键诊断项目") : t("Diagnose worker", "诊断工作机")}
          disabled={!!action || !enabled.length || !worker?.host || (!!workspaceId && !directory)}
          press={() => run("doctor")} />
      </View>
      {!workspaceId && <Text style={{ color: c.foregroundMuted }}>{t("Worker diagnostics run in the home directory. Use the workspace dashboard for project checks.",
        "工作机诊断在用户主目录运行。要检查项目环境，请打开工作区控制面板。")}</Text>}
      {action && <Job workspaceId={workspaceId} action={action} receive={receive} />}
      {progress && <View style={{ gap: 6 }}>
        <View style={line}>
          {syncing && percent === undefined && <ActivityIndicator size="small" color={c.foreground} />}
          <Text style={{ flexShrink: 1, color: !progress.done ? c.foreground : progress.ok ? c.statusSuccess : c.statusDanger }}>
            {stages[progress.stage] ?? progress.stage}{progress.done ? progress.ok ? t(" complete", "完成") : t(" failed · See worker logs", "失败 · 请检查工作机日志") : ""}
          </Text>
        </View>
        {percent !== undefined && <View accessibilityRole="progressbar"
          accessibilityValue={{ min: 0, now: percent, max: 100 }}
          style={{ height: 6, borderRadius: 3, backgroundColor: c.surface2 }}>
          <View style={{ width: `${percent}%`, height: 6, borderRadius: 3, backgroundColor: c.statusSuccess }} />
        </View>}
      </View>}
      <Diagnosis c={c} results={reports} />
    </Card>
    {workspaceId ? <Connections key={[worker?.host, worker?.version, worker?.features?.includes("connections")].join("/")}
      c={c} workspaceId={workspaceId} report={reports.codex?.report} />
      : <WorkerConnections panel={panel} revision={revision} host={worker?.host} />}
  </>;
  return <ScrollView style={{ flex: 1, backgroundColor: c.surface0 }}
    contentContainerStyle={{ padding: 14, gap: 14, width: "100%", maxWidth: 1200, alignSelf: "center" }}>
    <View style={{ ...line, justifyContent: "space-between" }}>
      <Text style={{ color: c.foreground, fontSize: 20, fontWeight: "700" }}>{workspaceId ? "cli-remote" : panel.host.label}</Text>
      {directory && <Text selectable style={{ color: c.foregroundMuted }}>{directory}</Text>}
    </View>
    {connectionCard}
    <View style={line}>
      {(["logs", "cleanup", "settings"] as const).map(id =>
        <Button c={c} key={id} disabled={!!action} text={(tab === id ? "✓ " : "") +
          { logs: t("Logs", "日志"), cleanup: t("Cleanup", "清理"), settings: t("Settings", "设置") }[id]}
          press={() => setTab(tab === id ? undefined : id)} />)}
    </View>
    {tab === "logs" && <Logs c={c} />}
    {tab === "cleanup" && !action && <Maintenance c={c} />}
    {tab === "settings" && !action && <ConnectionSettings {...panel} />}
  </ScrollView>;
}

export function Dashboard(props: PluginWorkspacePanelProps) {
  const workspace = useWorkspace(props.workspaceId);
  return <Management panel={props} directory={workspace?.directory} />;
}

export function Overview(props: PluginScreenProps) {
  const t = useWords();
  if (props.params.tab === "settings") return <ScrollView contentContainerStyle={{ padding: 16, gap: 12 }}>
    <View style={line}><Button c={props.theme.colors} text={t("← Manage worker", "← 工作机管理")}
      press={() => props.openScreen({ screenId: "overview" })} /></View>
    <ConnectionSettings key={props.host.id} {...props} />
  </ScrollView>;
  return <Management panel={props} />;
}

function Management({ panel: props, directory }: { panel: Panel; directory?: string }) {
  const settings = useSettings(connectionSettings);
  const t = useWords();
  if (settings.status === "invalid") return <ConnectionSettings {...props} />;
  if (settings.status !== "ready") return <Text style={{ color: props.theme.colors.foreground }}>
    {settings.status === "loading" ? t("Loading…", "加载中…") : t("Check cli-remote settings.", "请检查 cli-remote 设置。")}
  </Text>;
  const scope = "workspaceId" in props ? props.workspaceId : props.params.tab;
  return <Control key={JSON.stringify([props.host.id, scope, settings.revision])} panel={props} directory={directory} saved={settings.values} revision={settings.revision} />;
}
