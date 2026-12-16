import { useEffect, useState } from "react";
import { ScrollView, Text, View } from "react-native";
import { useMutation } from "@tanstack/react-query";
import { useRpc, type PluginWorkspacePanelProps } from "@getpaseo/plugin/client";
import type { RpcInput, RpcOutput } from "@getpaseo/plugin";
import { activityRpc, teamRpc, type Team } from "../shared/team";
import { useWords } from "./locale";
import { backends, ids } from "../shared/settings";
import { Button, Card, line, name } from "./widgets";

export function TeamPanel(props: PluginWorkspacePanelProps) {
  return <Editor key={props.workspaceId} {...props} />;
}

function Editor({ workspaceId, navigation, theme }: PluginWorkspacePanelProps) {
  const c = theme.colors;
  const t = useWords();
  const rpc = useRpc(teamRpc);
  const [saved, setSaved] = useState<RpcOutput<typeof teamRpc>>();
  const [draft, setDraft] = useState<Team>({ lead: "", members: [] });
  const { mutate, isPending, isError, error, variables } = useMutation({
    mutationFn: (input: RpcInput<typeof teamRpc>) => rpc(input),
    onSuccess(data) {
      setSaved(data);
      setDraft(data.team ?? { lead: "", members: [] });
      if (data.agentId) navigation?.openAgent({ agentId: data.agentId });
    },
  });
  const reload = () => mutate({ workspaceId, action: "read" });
  useEffect(() => { mutate({ workspaceId, action: "read" }); }, [workspaceId, mutate]);
  const stale = error?.message.includes("Team settings changed");
  const members = draft.members;
  const profiles = saved?.profiles ?? [];
  const available = new Set(profiles.map(p => p.id));
  const missing = [draft.lead, ...members].some(id => id && !available.has(id));
  const duplicate = !missing && new Set(profiles.filter(p => members.includes(p.id)).map(p => p.name)).size !== members.length;
  const valid = !missing && !duplicate && !!draft.lead && members.length > 0;
  const changed = saved?.reviewRequired || (saved?.team ? JSON.stringify(draft) !== JSON.stringify(saved.team) : !!draft.lead || members.length > 0);
  const roleName = (id: string) => profiles.find(p => p.id === id)?.name ?? "—";
  const muted = { color: c.foregroundMuted };
  return <ScrollView contentContainerStyle={{ padding: 16, gap: 12 }}>
    <Card c={c} title={t("Workspace team", "工作区编排")}>
      <Text style={muted}>{t("Only the lead can delegate. Up to 16 members can share this directory.",
        "只有主代理能派工。最多选择 16 名成员，共用当前目录。")}</Text>
      {saved && <View style={{ gap: 5 }}>
        <Text style={{ color: c.foreground }}><Text style={muted}>{t("Lead", "主代理")} · </Text>{roleName(draft.lead)}</Text>
        <Text style={{ color: c.foreground }}><Text style={muted}>{t("Members", "成员")} · </Text>
          {members.map(roleName).join(t(", ", "、")) || "—"}</Text>
      </View>}
      {saved?.reviewRequired && <Text style={{ color: c.statusWarning }}>
        {t("Profiles changed. Check each model and permission mode before confirming. Start a new lead to apply changes.",
          "预设已变化。请核对每个模型和权限模式，确认后新建主代理。")}
      </Text>}
      {(["maxParallel", "maxAssignments"] as const).map(field => {
        const parallel = field === "maxParallel";
        const value = draft[field] ?? (parallel ? 3 : 8);
        const update = (n: number) => setDraft({ ...draft, [field]: n });
        return <View key={field} style={line}>
          <Text style={{ color: c.foreground, minWidth: 142 }}>{parallel ? t("Workspace concurrency", "工作区并发上限") :
            t("Per user request", "每条请求派工上限")}</Text>
          <Button c={c} text="−" disabled={isPending || value === 0} press={() => update(value - 1)} />
          <Text style={{ color: value ? c.foreground : c.statusWarning }}>{value || t("Unlimited", "不限")}</Text>
          <Button c={c} text="+" disabled={isPending || value >= (parallel ? 16 : 100)} press={() => update(value + 1)} />
        </View>;
      })}
      <Text style={muted}>{t("Pending approvals use a slot. Canceling the lead stops and archives active members.",
        "待审批成员占用并发名额。取消主代理的当前轮次会停止并归档仍在工作的成员。")}</Text>
      {duplicate && <Text style={{ color: c.statusWarning }}>{t("Rename duplicate member profiles in Agent profiles.",
        "成员名称重复，请在 Agent Profiles 中改名。")}</Text>}
      {missing && <Text style={{ color: c.statusWarning }}>{t("A saved profile is unavailable. Remove missing roles or enable the provider.",
        "部分预设已失效。请移除失效角色或启用对应后端。")}</Text>}
      {missing && <Button c={c} text={t("Remove missing roles", "移除失效角色")} disabled={isPending}
        press={() => setDraft({ lead: available.has(draft.lead) ? draft.lead : "", members: members.filter(id => available.has(id)) })} />}
      <View style={line}>
        <Button c={c} text={t("Refresh", "刷新")} disabled={isPending} press={reload} />
        <Button c={c} text={saved?.reviewRequired ? t("Confirm changes", "确认变更") : t("Save", "保存")} primary={changed && valid} disabled={isPending || stale || !valid || !changed}
          press={() => saved && mutate({ action: "save", workspaceId, team: draft, version: saved.version })} />
        <Button c={c} text={t("Start new lead", "新建主代理")} primary={!changed && valid} disabled={isPending || stale || changed || !valid}
          press={() => saved && mutate({ action: "start", workspaceId, team: draft, version: saved.version })} />
        {saved?.team && <Button c={c} danger text={t("Clear preset", "清除编排配置")} disabled={isPending || stale}
          press={() => mutate({ action: "save", workspaceId, team: null, version: saved.version })} />}
      </View>
      {saved?.team && !changed && !isPending && !isError && variables?.action === "save" &&
        <Text style={{ color: c.statusSuccess }}>{t("Team saved for this workspace.", "编排已保存到当前工作区。")}</Text>}
      {isPending && <Text style={muted}>{t("Working…", "处理中…")}</Text>}
      {isError && <Text style={{ color: c.statusDanger }}>{stale
        ? t("Team or profiles changed. Refresh and check the models and modes.", "编排或预设已变更，请刷新并核对模型和权限模式。")
        : variables?.action === "start"
        ? t("Check existing chats before retrying. Verify Paseo tools, profiles and the worker version.", "请先检查是否已创建会话，再核对 Paseo 工具、预设和工作机版本。")
        : t("Check your workspace and profile settings, then refresh.", "请检查工作区和预设，再刷新。")}</Text>}
      {saved?.agentId && !isPending && <Text selectable style={muted}>{t("Created lead", "已创建主代理")} · {saved.agentId}</Text>}
      {saved && !profiles.length && <Text style={muted}>{t("No eligible Remote profiles yet.", "尚无可用的 Remote 预设。")}</Text>}
    </Card>
    <Activity limits={saved?.team} workspaceId={workspaceId} navigation={navigation} theme={theme} />
    <Text style={muted}>{t("In Host → Agent profiles, choose a model and mode for each Remote profile. Give members distinct names.",
      "在主机的 Agent Profiles 中为 Remote 预设指定模型和权限模式。成员名称不能重复。")}</Text>
    {profiles.map(p => {
      const lead = draft.lead === p.id, member = members.includes(p.id);
      const backend = backends.find(b => ids[b] === p.provider);
      return <Card key={p.id} c={c} title={p.name}>
        <Text style={muted}>{[backend ? name(backend) : p.provider, p.model, p.modeId, p.thinkingOptionId].filter(Boolean).join(" · ")}</Text>
        {p.notes && <Text style={{ color: c.foreground }}>{p.notes}</Text>}
        <View style={line}>
          <Button c={c} text={lead ? t("✓ Lead", "✓ 主代理") : t("Set as lead", "设为主代理")} disabled={isPending || lead}
            press={() => setDraft({ ...draft, lead: p.id })} />
          <Button c={c} text={member ? t("✓ Member", "✓ 成员") : t("Add member", "添加成员")}
            disabled={isPending || (!member && members.length >= 16)}
            press={() => setDraft({ ...draft, members: member ? members.filter(id => id !== p.id) : [...members, p.id] })} />
        </View>
      </Card>;
    })}
  </ScrollView>;
}

function Activity({ workspaceId, navigation, theme, limits }: Pick<PluginWorkspacePanelProps,
  "workspaceId" | "navigation" | "theme"> & { limits?: Team | null }) {
  const c = theme.colors;
  const t = useWords();
  const rpc = useRpc(activityRpc);
  const [confirm, setConfirm] = useState<string>();
  const { mutate, data, isPending, isError } = useMutation({
    mutationFn: (archive?: string) => rpc({ workspaceId, archive }),
    onSuccess: () => setConfirm(undefined),
  });
  useEffect(() => { mutate(undefined); }, [mutate, workspaceId]);
  const groups = new Map<string, NonNullable<typeof data>["rows"]>();
  for (const row of data?.rows ?? []) {
    const group = groups.get(row.lead) ?? [];
    if (row.agentId === row.lead) group.unshift(row);
    else group.push(row);
    groups.set(row.lead, group);
  }
  const rows = [...groups.values()].flat();
  const format = (count: number, cap?: number) => limits ? count + " / " + (cap || "∞") : String(count);
  const active = rows.filter(r => r.agentId !== r.lead && r.active).length;
  const states: Record<string, string> = {
    running: t("Running", "运行中"), approval: t("Needs approval", "待审批"), failed: t("Failed", "失败"),
    completed: t("Completed", "已完成"), canceled: t("Canceled", "已取消"), idle: t("Idle", "空闲"),
    closed: t("Closed", "已关闭"),
  };
  return <Card c={c} title={t("Team activity", "编排运行状态")}>
    <View style={line}>
      <Text style={{ color: c.foreground }}>{t("Active members", "正在工作")} · {format(active, limits?.maxParallel ?? 3)}</Text>
      <Button c={c} text={t("Refresh status", "刷新状态")} disabled={isPending} press={() => mutate(undefined)} />
    </View>
    {isError && <Text style={{ color: c.statusDanger }}>{t("Check the agent in Paseo and refresh.", "请在 Paseo 核对会话后刷新。")}</Text>}
    {rows.map(row => <View key={row.agentId} style={[line, row.agentId !== row.lead && { paddingLeft: 14 }]}>
      <Text style={{ color: c.foreground, fontWeight: row.agentId === row.lead ? "600" : "400" }}>
        {row.role} · {row.agentId.slice(0, 6)}
      </Text>
      <Text style={{ color: row.status === "failed" ? c.statusDanger : row.status === "approval" ? c.statusWarning : c.foregroundMuted }}>
        {states[row.status] ?? row.status}{row.count !== undefined && " · " + t("Assignments", "本次派工") + " " + format(row.count, limits?.maxAssignments ?? 8)}
      </Text>
      {navigation && <Button c={c} text={t("Open", "查看")} press={() => navigation.openAgent({ agentId: row.agentId })} />}
      {row.active && row.agentId !== row.lead && <Button c={c} danger disabled={isPending}
        text={confirm === row.agentId ? t("Confirm archive", "确认归档") : t("Stop and archive", "停止并归档")}
        press={() => confirm === row.agentId ? mutate(row.agentId) : setConfirm(row.agentId)} />}
      {confirm === row.agentId && <Button c={c} text={t("Cancel", "取消")} press={() => setConfirm(undefined)} />}
    </View>)}
  </Card>;
}
