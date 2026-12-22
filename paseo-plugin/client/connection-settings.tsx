import { useWords } from "./locale";
import { type PluginSurfaceProps, usePaseo, useRpc, useSettings, useSubscription } from "@getpaseo/plugin/client";
import {
  SettingsAction,
  SettingsCard,
  SettingsInput,
  SettingsRow,
  SettingsSwitch,
  SettingsSelect,
  SettingsSection,
} from "@getpaseo/plugin/client/ui";
import { useMutation } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { Platform, Text } from "react-native";
import {
  type Backend,
  type Connection,
  backends,
  connectionSchema,
  connectionSettings,
  ids,
  labels,
  operation,
  statusRpc,
} from "../shared/settings";

export function ConnectionSettings(props: PluginSurfaceProps) {
  const settings = useSettings(connectionSettings);
  const t = useWords();
  const paseo = usePaseo();
  const muted = { color: props.theme.colors.foregroundMuted };

  if (settings.status === "loading") return <Text style={muted}>{t("Loading…", "加载中…")}</Text>;
  if (settings.status === "error") return <Text style={muted}>{settings.error}</Text>;
  if (settings.status === "invalid") {
    return (
      <SettingsSection title={t("Connection", "连接")}>
        <SettingsCard>
          <SettingsAction
            label={t("The saved settings are invalid", "保存的设置无效")}
            hint={settings.error}
            actionLabel={t("Reset", "重置")}
            onPress={() => void settings.reset()}
          />
        </SettingsCard>
      </SettingsSection>
    );
  }

  // Remount on save so the inputs start from what was stored.
  return (
    <Form
      key={settings.revision}
      {...props}
      saved={settings.values}
      saving={settings.saving}
      saveError={settings.saveError}
      save={async (values) => {
        const saved = await settings.save(values, settings.revision);
        // The provider list caches the last connection attempt; retry it with the new values.
        if (saved) void paseo.providers.refresh({ providers: Object.values(ids) }).catch(() => undefined);
        return saved;
      }}
    />
  );
}

interface FormProps extends PluginSurfaceProps {
  saved: Connection;
  saving: boolean;
  saveError: string | null;
  save(values: Connection): Promise<boolean>;
}

function Form({ theme, saved, saving, saveError, save }: FormProps) {
  const [draft, setDraft] = useState(saved);
  const t = useWords();
  const parsed = connectionSchema.safeParse(draft);
  const fieldError = (field: keyof Connection) =>
    parsed.success ? null : (parsed.error.issues.find((i) => i.path[0] === field)?.message ?? null);
  const dirty = (Object.keys(saved) as (keyof Connection)[]).some((k) => draft[k] !== saved[k]);

  const inspect = useRpc(statusRpc);
  const info = useMutation({ mutationFn: inspect });
  const { mutate: inspectWorker } = info;
  useEffect(() => {
    inspectWorker({ remote: false });
  }, [inspectWorker]);

  const [active, setActive] = useState<Action | null>(null);
  const [results, setResults] = useState<Partial<Record<Action, Outcome>>>({});
  const busy = saving || active !== null || info.isPending;
  function finish(action: Action, result: Outcome) {
    setResults((previous) => ({ ...previous, [action]: result }));
    setActive(null);
    if (action === "sync" && result.ok) inspectWorker({ remote: true });
  }
  const blocked = dirty || busy || !parsed.success;
  const worker = info.data;

  return (
    <>
      <SettingsSection title={t("Connection", "连接")}>
        <SettingsCard>
          <SettingsInput
            label={t("Center host", "中心机")}
            hint={t("Leave empty to use the worker's binding. Set ports and keys in ~/.ssh/config.", "留空沿用工作机绑定。请在 ~/.ssh/config 中设置端口与密钥。")}
            placeholder="devbox"
            initialValue={saved.host}
            error={fieldError("host")}
            onChangeText={(host) => setDraft((d) => ({ ...d, host }))}
          />
          <SettingsInput
            label={t("SSH command", "SSH 命令")}
            hint={t("Optional CLI_REMOTE_SSH override. Keep credentials out of this field.", "可选，覆盖 CLI_REMOTE_SSH。请勿输入密码或密钥。")}
            placeholder="ssh -p 2222"
            initialValue={saved.sshCommand}
            error={fieldError("sshCommand")}
            onChangeText={(sshCommand) => setDraft((d) => ({ ...d, sshCommand }))}
          />
          <SettingsInput
            label={t("Worker executable", "工作机可执行文件")}
            hint={t("Use cli-remote or the absolute path to the executable on this Paseo host.", "使用 cli-remote 或工作机上的绝对路径。")}
            placeholder="~/.local/bin/cli-remote"
            initialValue={saved.command}
            error={fieldError("command")}
            onChangeText={(command) => setDraft((d) => ({ ...d, command }))}
          />
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title={t("Providers", "后端")}>
        <SettingsCard>
          {backends.map((backend) => (
            <SettingsSwitch
              key={backend}
              label={labels[backend]}
              value={draft[backend]}
              onValueChange={(value) => setDraft((d) => ({ ...d, [backend]: value }))}
            />
          ))}
          <SettingsSwitch
            label={t("Codex daemon mode", "Codex 守护模式")}
            value={draft.codexDaemon}
            disabled={!draft.codex}
            hint={t("Reconnect after SSH interruptions. Turning this off uses SSH reverse forwarding. Claude, Grok and DSH always use the daemon.", "开启后 SSH 中断可重连。关闭后使用 SSH 反向转发。Claude、Grok 和 DSH 始终使用守护进程。")}
            onValueChange={(codexDaemon) => setDraft((d) => ({ ...d, codexDaemon }))}
          />
          <SettingsSelect<Connection["ccMode"]>
            label={t("Default Claude permissions", "Claude 默认权限")}
            disabled={!draft.cc}
            value={draft.ccMode}
            options={[
              { value: "upstream", label: t("Claude default", "沿用 Claude 默认值") },
              { value: "default", label: t("Manual", "手动审批") },
              { value: "acceptEdits", label: t("Accept edits", "自动接受编辑") },
              { value: "auto", label: t("Auto review", "自动审查") },
              { value: "plan", label: t("Plan", "计划模式") },
              { value: "bypassPermissions", label: t("Bypass permissions", "跳过审批") },
            ]}
            onValueChange={ccMode => setDraft(d => ({ ...d, ccMode }))}
            hint={draft.ccMode === "bypassPermissions"
              ? t("Claude may execute commands and edit files without asking.", "Claude 可直接执行命令和修改文件。")
              : t("Available modes depend on Claude policy and model.", "实际可用模式受 Claude 策略和模型限制。")}
          />
          <SettingsSelect<Connection["codexMode"]>
            label={t("Default Codex permissions", "Codex 默认权限")}
            disabled={!draft.codex}
            value={draft.codexMode}
            options={[
              { value: "upstream", label: t("Codex default", "沿用 Codex 默认值") },
              { value: "read-only", label: t("Read only", "只读") },
              { value: "workspace-write", label: t("Workspace write", "工作区可写") },
              { value: "agent", label: t("Auto review", "自动审查") },
              { value: "full-access", label: t("Full access", "完全访问") },
            ]}
            onValueChange={codexMode => setDraft(d => ({ ...d, codexMode }))}
            hint={draft.codexMode === "full-access"
              ? t("Saving grants new Codex sessions on this worker access to all files and network available to this user, without sandbox or command approvals.",
                "保存后，此工作机的新 Codex 会话默认关闭沙箱和命令审批，可访问当前用户的所有文件和网络。")
              : t("Applies to new Codex sessions on this worker. A session can select another mode.", "作为本工作机新会话的默认值，单个会话可另选权限。")}
          />
          {draft.codex && <SettingsInput
            label={t("Codex auto review timeout (seconds)", "Codex 自动审批超时（秒）")}
            initialValue={draft.codexReviewSeconds}
            hint={t("Leave blank for the worker setting (default 600 seconds). Zero removes the deadline.",
              "留空沿用工作机设置，默认 600 秒。填 0 取消时限。")}
            error={fieldError("codexReviewSeconds") ? t("Enter a whole number from 0 to 4294967.", "请输入 0 至 4294967 的整数。") : undefined}
            onChangeText={codexReviewSeconds => setDraft(d => ({ ...d, codexReviewSeconds }))}
          />}
          {(["grok", "dsh"] as const).map(backend => {
            const field = `${backend}Mode` as const;
            return <SettingsSelect<Connection[typeof field]> key={field}
              label={backend === "dsh" ? t("Default DSH permissions", "DSH 默认权限") : t("Default Grok permissions", "Grok 默认权限")}
              disabled={!draft[backend]}
              value={draft[field]}
              options={[
                { value: "manual", label: t("Manual", "手动审批") },
                { value: "accept-edits", label: t("Accept edits", "自动接受项目编辑") },
                { value: "auto", label: backend === "dsh" ? t("Auto review (experimental)", "自动审查（实验性）") : t("Auto review (Grok)", "自动审查（Grok）") },
                { value: "full-access", label: t("Full access", "完全访问") },
              ]}
              onValueChange={value => setDraft(d => ({ ...d, [field]: value }))}
              hint={draft[field] === "full-access"
                ? t("Worker files, shell and external MCP tools run without approval.", "工作机文件、命令和外部 MCP 工具均免审批。")
                : draft[field] === "auto" && backend === "dsh"
                  ? t("DSH review uses additional tokens. If unavailable, worker rules apply.", "DSH 官方审查会额外消耗 Token。未提供时使用工作机规则。")
                  : draft[field] === "auto"
                    ? t("Grok Auto may use additional tokens. Unverified calls require approval.", "Grok 官方审查可能额外消耗 Token。无法确认的调用需要手动审批。")
                    : t("Applies to new sessions. Worker rules do not provide a sandbox.", "仅影响新会话。工作机审批规则不提供系统沙箱。")}
            />;
          })}
          {draft.cc && <SettingsSwitch
            label={t("Claude Code sign-in alerts", "Claude Code 登录提醒")}
            hint={t("Check hourly. Notify 7, 3 and 1 day before the deadline, on expiry or when signed out.",
              "每小时检查，提前 7 天、3 天、1 天提醒，到期或未登录时也会通知。")}
            value={draft.ccLoginAlerts}
            onValueChange={ccLoginAlerts => setDraft(d => ({ ...d, ccLoginAlerts }))}
          />}
          <SettingsSwitch
            label={t("Quota alerts", "额度预警")}
            hint={t("Check every five minutes and notify on low or exhausted windows. Shared by this worker.", "每五分钟检查一次，额度不足或耗尽时通知。设置由工作机共享。")}
            value={draft.alerts}
            onValueChange={(alerts) => setDraft(d => ({ ...d, alerts, threshold: saved.threshold }))}
          />
          {draft.alerts && <SettingsInput
            label={t("Remaining threshold (%)", "剩余额度阈值（%）")}
            initialValue={String(saved.threshold)}
            error={fieldError("threshold") ? t("Enter an integer from 1 to 99.", "请输入 1 至 99 的整数。") : undefined}
            onChangeText={value => setDraft(d => ({ ...d, threshold: Number(value) }))}
          />}
          <SettingsAction
            label={t("Save settings", "保存设置")}
            hint={t("Changes apply to new sessions on this worker.", "仅影响此工作机上的新会话。")}
            error={saveError}
            actionLabel={saving ? t("Saving…", "保存中…")
              : (draft.ccMode === "bypassPermissions" && saved.ccMode !== "bypassPermissions") ||
                (["codexMode", "grokMode", "dshMode"] as const).some(k => draft[k] === "full-access" && saved[k] !== "full-access")
                ? t("Confirm full access", "确认默认完全访问") : t("Save", "保存")}
            disabled={!dirty || !parsed.success || saving || active !== null}
            onPress={() => parsed.success && void save(parsed.data)}
          />
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title={t("Connection checks", "连接检查")}>
        <SettingsCard>
          <SettingsAction
            label={t("Center", "中心机")}
            actionLabel={info.isPending ? t("Checking…", "检查中…") : t("Check", "检查")}
            hint={
              dirty
                ? t("Save changes before checking.", "请先保存设置。")
                : (worker?.host ?? t("Check the SSH connection and daemon protocol.", "检查 SSH 和守护进程协议。"))
            }
            error={info.error?.message}
            disabled={blocked}
            onPress={() => inspectWorker({ remote: true })}
          />
          <SettingsRow label={t("Center version", "中心机版本")}>
            <Text style={{ color: theme.colors.foreground }}>{worker?.centerVersion ?? t("Not checked", "尚未检查")}</Text>
          </SettingsRow>
          <SettingsRow label={t("Worker launcher", "工作机版本")}>
            <Text style={{ color: theme.colors.foreground }}>{worker?.version ?? "—"}</Text>
          </SettingsRow>
          {backends.map(
            (backend) =>
              saved[backend] && (
                <ActionRow
                  key={backend}
                  label={labels[backend]}
                  hint={
                    backend === "cc"
                      ? t("Check Claude via cli-remoted.", "通过守护进程检查 Claude。")
                      : backend === "grok" ? t("Check Grok ACP and the worker MCP connection.", "检查 Grok ACP 与工作机 MCP 连接。")
                      : backend === "dsh" ? t("Check DeepSeek account ACP and worker MCP.", "检查 DeepSeek 账号通道与工作机 MCP 连接。")
                      : t("Check the account, executor and worker sandbox.", "检查账号、执行器和工作机沙箱。")
                  }
                  action={backend}
                  active={active}
                  result={results[backend]}
                  disabled={blocked}
                  start={setActive}
                  theme={theme}
                />
              ),
          )}
          <ActionRow
            label={t("Sync from center", "从中心机同步")}
            hint={t("Fetch signed updates for this worker. Existing sessions keep their version.", "获取签名版本，已有会话继续使用原版本。")}
            action="sync"
            active={active}
            result={results.sync}
            disabled={blocked || worker?.role !== "worker"}
            start={setActive}
            theme={theme}
          />
          {active && <Running action={active} finish={finish} />}
        </SettingsCard>
      </SettingsSection>
    </>
  );
}

type Themed = Pick<PluginSurfaceProps, "theme">;
type Action = Backend | "sync";
type Outcome = { ok: boolean; output: string };

function Running({ action, finish }: { action: Action; finish(action: Action, result: Outcome): void }) {
  const subscription = useSubscription(operation, { action }, (result) => finish(action, result));
  useEffect(() => {
    if (subscription.status === "error") finish(action, { ok: false, output: subscription.error.message });
  }, [subscription, action, finish]);
  return null;
}

function ActionRow({
  action,
  active,
  label,
  hint,
  disabled,
  result,
  start,
  theme,
}: Themed & {
  action: Action;
  active: Action | null;
  label: string;
  hint: string;
  disabled: boolean;
  result?: Outcome;
  start(action: Action): void;
}) {
  const running = action === active;
  const t = useWords();
  return (
    <>
      <SettingsAction
        label={label}
        hint={hint}
        disabled={disabled}
        onPress={() => start(action)}
        actionLabel={action === "sync" ? (running ? t("Syncing…", "同步中…") : t("Sync", "同步")) : running ? t("Checking…", "检查中…") : t("Check", "检查")}
      />
      {!running && result && <Result theme={theme} {...result} />}
    </>
  );
}

function Result({ ok, output, theme }: Themed & { ok: boolean; output: string }) {
  const t = useWords();
  const missing = ok && output.startsWith("worker runtime: missing");
  if (missing) return <SettingsRow label={t("Codex not installed", "尚未安装 Codex")}>
    <Text style={{ color: theme.colors.statusWarning }}>
      {t("Execution and permissions have not been tested. Start Codex to install the runtime, then check again.",
        "尚未检查执行环境及权限。首次启动 Codex 时会安装执行包，之后请重新检查。")}
    </Text>
  </SettingsRow>;
  return (
    <SettingsRow label={ok ? t("Success", "成功") : t("Failed", "失败")}>
      <Text
        selectable
        style={{
          color: ok ? theme.colors.statusSuccess : theme.colors.statusDanger,
          fontFamily: Platform.select({ ios: "Menlo", android: "monospace", default: "monospace" }),
          fontSize: 12,
        }}
      >
        {output}
      </Text>
    </SettingsRow>
  );
}
