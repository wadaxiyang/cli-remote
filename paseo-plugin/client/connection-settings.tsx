import { type PluginSurfaceProps, usePaseo, useRpc, useSettings, useSubscription } from "@getpaseo/plugin/client";
import {
  SettingsAction,
  SettingsCard,
  SettingsInput,
  SettingsRow,
  SettingsSwitch,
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
  const paseo = usePaseo();
  const muted = { color: props.theme.colors.foregroundMuted };

  if (settings.status === "loading") return <Text style={muted}>Loading…</Text>;
  if (settings.status === "error") return <Text style={muted}>{settings.error}</Text>;
  if (settings.status === "invalid") {
    return (
      <SettingsSection title="Connection">
        <SettingsCard>
          <SettingsAction
            label="The saved settings are invalid"
            hint={settings.error}
            actionLabel="Reset"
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
      <SettingsSection title="Connection">
        <SettingsCard>
          <SettingsInput
            label="Center host"
            hint="Leave empty to use the worker's binding. Set ports and keys in ~/.ssh/config."
            placeholder="devbox"
            initialValue={saved.host}
            error={fieldError("host")}
            onChangeText={(host) => setDraft((d) => ({ ...d, host }))}
          />
          <SettingsInput
            label="SSH command"
            hint="Optional CLI_REMOTE_SSH override. Keep credentials out of this field."
            placeholder="ssh -p 2222"
            initialValue={saved.sshCommand}
            error={fieldError("sshCommand")}
            onChangeText={(sshCommand) => setDraft((d) => ({ ...d, sshCommand }))}
          />
          <SettingsInput
            label="Worker executable"
            hint="Use cli-remote or the absolute path to the executable on this Paseo host."
            placeholder="~/.local/bin/cli-remote"
            initialValue={saved.command}
            error={fieldError("command")}
            onChangeText={(command) => setDraft((d) => ({ ...d, command }))}
          />
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title="Providers">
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
            label="Grok Build (Remote)"
            hint="Not available yet"
            disabled
            value={false}
            onValueChange={() => {}}
          />
          <SettingsSwitch
            label="Codex daemon mode"
            value={draft.codexDaemon}
            disabled={!draft.codex}
            hint="Reconnect after SSH interruptions. Turning this off uses SSH reverse forwarding. Claude always uses the daemon."
            onValueChange={(codexDaemon) => setDraft((d) => ({ ...d, codexDaemon }))}
          />
          <SettingsAction
            label="Save settings"
            hint="Changes apply to new sessions on this worker."
            error={saveError}
            actionLabel={saving ? "Saving…" : "Save"}
            disabled={!dirty || !parsed.success || saving || active !== null}
            onPress={() => parsed.success && void save(parsed.data)}
          />
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title="Connection checks">
        <SettingsCard>
          <SettingsAction
            label="Center"
            actionLabel={info.isPending ? "Checking…" : "Check"}
            hint={
              dirty
                ? "Save changes before checking."
                : (worker?.host ?? "Check the SSH connection and daemon protocol.")
            }
            error={info.error?.message}
            disabled={blocked}
            onPress={() => inspectWorker({ remote: true })}
          />
          <SettingsRow label="Center version">
            <Text style={{ color: theme.colors.foreground }}>{worker?.centerVersion ?? "Not checked"}</Text>
          </SettingsRow>
          <SettingsRow label="Worker launcher">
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
                      ? "Check Claude via cli-remoted."
                      : "Check the account, executor and worker sandbox."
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
            label="Sync from center"
            hint="Fetch signed updates for this worker. Existing sessions keep their version."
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
  return (
    <>
      <SettingsAction
        label={label}
        hint={hint}
        disabled={disabled}
        onPress={() => start(action)}
        actionLabel={action === "sync" ? (running ? "Syncing…" : "Sync") : running ? "Checking…" : "Check"}
      />
      {!running && result && <Result theme={theme} {...result} />}
    </>
  );
}

function Result({ ok, output, theme }: Themed & { ok: boolean; output: string }) {
  return (
    <SettingsRow label={ok ? "Success" : "Failed"}>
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
