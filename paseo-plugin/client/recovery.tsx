import { useEffect, useState } from "react";
import { Text, View } from "react-native";
import { useMutation } from "@tanstack/react-query";
import { useRpc } from "@getpaseo/plugin/client";
import { recovery } from "../shared/dashboard";
import { useWords } from "./locale";
import { Button, Card, Detail, line, type Colors } from "./widgets";

type Props = { workspaceId: string; agentId: string; c: Colors; compact?: boolean };

function duration(ms: number) {
  const seconds = Math.ceil(ms / 1000);
  return Math.floor(seconds / 60) + ":" + String(seconds % 60).padStart(2, "0");
}

// Inspection is manual, even in the footer. A background poll in another
// panel must not silently replace an open confirmation on the center.
export function CodexRecovery({ workspaceId, agentId, c, compact }: Props) {
  const t = useWords();
  const call = useRpc(recovery);
  const [confirm, setConfirm] = useState(false);
  const [, tick] = useState(0);
  const request = useMutation({
    retry: false,
    mutationFn: async (input: Parameters<typeof call>[0]) => {
      const started = Date.now();
      return { ...await call(input), started };
    },
  });
  const { data, isPending, isError } = request;
  const age = data ? Math.max(0, Date.now() - data.started) : 0;
  const valid = !!data?.token && age < (data.validMs ?? 0);
  useEffect(() => {
    if (!valid) return;
    const timer = setInterval(() => tick(n => n + 1), 1000);
    return () => clearInterval(timer);
  }, [valid]);
  const scope = { workspaceId, agentId };
  const check = <Button c={c} text={isPending ? t("Checking…", "处理中…")
    : t("Check Codex session", "检查 Codex 会话")} disabled={isPending}
    press={() => { setConfirm(false); request.mutate({ ...scope, action: "inspect" }); }} />;
  if (compact && !data && !isError) return check;
  return <Card c={c} title={t("Codex session recovery", "Codex 会话恢复")}>
    {isError && <Text style={{ color: c.statusWarning }}>{t(
      "Result unknown. Check the saved session, CLI versions and center connection, then inspect again.",
      "结果未确认。请核对会话记录、两端 CLI 版本和中心机连接，再重新检查。")}</Text>}
    {data && <Text style={{ color: c.foreground }}>{({
      connected: t("A client is connected. Close it there first.", "仍有客户端在线，请先在原客户端关闭该会话。"),
      shared: t("Multiple sessions or instances match. Release is blocked.", "涉及多个对话或实例，无法单独释放。"),
      untracked: t("No verified owner. Release is blocked.", "没有可核实的归属记录，无法释放。"),
      busy: t("Paseo is active or reload is unavailable.", "Paseo 会话仍在使用中，或当前版本不支持重载。"),
      detached: t("The old client disconnected. You can wait for automatic release.", "旧客户端已断开，可以等待自动释放。"),
      absent: t("No matching relay. Retry opening the saved conversation.", "没有匹配的实例，可尝试重新打开已保存的对话。"),
      changed: t("State changed or confirmation expired. Check again.", "状态已变化或确认已过期，请重新检查。"),
      released: t("Released. Reopening is unconfirmed. Check before retrying.", "旧实例已结束，尚未确认对话恢复。请重新检查后再试。"),
      reopened: t("Conversation reopened. No message was sent.", "对话已重新打开，未发送消息。"),
    })[data.state]}</Text>}
    {(data?.state === "connected" || data?.state === "detached") && <Detail c={c}
      label={data.state === "connected" ? t("Activity", "活动状态") : t("Last known activity", "断开前状态")}
      value={({ idle: t("Idle", "空闲"), running: t("Running", "执行中"), approval: t("Awaiting approval", "等待审批"),
        unknown: t("Unknown", "未知") })[data.activity ?? "unknown"]} />}
    {data?.state === "detached" && valid && <>
      <Detail c={c} label={t("Disconnected for", "已断开")} value={duration((data.elapsedMs ?? 0) + age)} />
      <Detail c={c} label={t("Estimated time to release", "预计自动释放剩余时间")}
        value={duration(Math.max(0, (data.remainingMs ?? 0) - age))} />
      {confirm && <Text style={{ color: c.statusDanger }}>{t(
        "Stop only this conversation’s old process? Unfinished work may be lost and pending approvals will expire. Saved history stays. No commands will be replayed.",
        "确认结束本对话的旧进程？未完成的工作可能丢失，待审批请求将失效。保留已保存的历史，不会重放命令。")}</Text>}
    </>}
    {!!data?.token && !valid && <Text style={{ color: c.statusWarning }}>{t("Preview expired. Check again.", "预览已过期，请重新检查。")}</Text>}
    <View style={line}>
      {confirm && valid ? <Button c={c} text={t("Cancel", "取消")} press={() => setConfirm(false)} /> : check}
      {valid && data?.token && (data.state === "absent"
        ? <Button c={c} text={t("Retry connection", "重新尝试连接")}
            press={() => request.mutate({ ...scope, action: "retry", token: data.token! })} />
        : confirm ? <Button c={c} danger text={t("Confirm stop and reopen", "确认结束并恢复")}
            press={() => { setConfirm(false); request.mutate({ ...scope, action: "release", token: data.token! }); }} />
        : <Button c={c} danger text={t("Stop old instance and reopen…", "结束旧实例并恢复对话…")} press={() => setConfirm(true)} />)}
    </View>
  </Card>;
}
