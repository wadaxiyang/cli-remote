import { lstatSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

export const policies = ["selective", "standard", "strict"] as const;
export type Privacy = typeof policies[number];
export function privacyEnv(mode: Privacy) {
  return {
    DISABLE_AUTOUPDATER: "1", CLAUDE_CODE_DISABLE_OFFICIAL_MARKETPLACE_AUTOINSTALL: "1",
    ...(mode === "selective" ? { DISABLE_TELEMETRY: "1" } : mode === "strict" ? { CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1" } : {}),
  };
}

// Only fixed categories and source classes may cross the diagnostic boundary.
// Do not serialize filenames, user-supplied keys, commands, URLs or raw JSON.
type Source = "account" | "managed" | "managed-dropin";
export type Finding = { source: Source; severity: "block" | "review"; category: string };
const object = (x: unknown): x is Record<string, unknown> => !!x && typeof x === "object" && !Array.isArray(x);
const disabled = new Set<unknown>([false, 0, "0", "false", "", null, undefined]);

export function auditSettings(config: string, mode: Privacy, system = "/etc/claude-code"): Finding[] {
  const findings = new Map<string, Finding>();
  function add(source: Source, category: string, block = true) {
    const severity = block ? "block" : "review";
    findings.set([source, category, severity].join("/"), { source, category, severity });
  }
  function scan(source: Source, path: string) {
    const flag = (category: string, block = true) => add(source, category, block);
    try {
      const st = lstatSync(path, { throwIfNoEntry: false });
      if (!st) return;
      if (!st.isFile() || st.size > 1048576) return flag("unsafe-settings");
      const data: unknown = JSON.parse(readFileSync(path, "utf8"));
      if (!object(data) || (data.env !== undefined && !object(data.env))) return flag("invalid-settings");
      if (data.apiKeyHelper || data.awsAuthRefresh || data.awsCredentialExport || data.gcpAuthRefresh) flag("credential-helper");
      if (data.hooks || data.statusLine || data.fileSuggestion) flag("executable-hook", false);
      if (data.enabledPlugins || data.extraKnownMarketplaces || data.mcpServers) flag("extensions", false);
      if ((object(data.permissions) && data.permissions.defaultMode === "bypassPermissions") || data.skipDangerousModePermissionPrompt) flag("permission-bypass");
      const fixed: Record<string, string | undefined> = privacyEnv(mode);
      for (const [name, value] of Object.entries(data.env ?? {})) {
        const key = name.toUpperCase();
        if (Object.hasOwn(fixed, key) && String(value) !== fixed[key]) flag("policy-override");
        if (key === "NODE_TLS_REJECT_UNAUTHORIZED" && String(value) !== "1") flag("network-or-certificate");
        if (["DISABLE_ERROR_REPORTING", "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC", "DISABLE_TELEMETRY"].includes(key) &&
            !Object.hasOwn(fixed, key) && value !== "" && value != null) flag("additional-opt-out", false);
        if (key === "CLAUDE_CODE_PROJECT_DIR_NAME" || key === "CLAUDE_CONFIG_DIR" || key === "HOME" || key === "PATH") flag("runtime-override");
        if (value === "" || value == null) continue;
        if (["DO_NOT_TRACK", "DISABLE_GROWTHBOOK", "CLAUDE_CODE_DISABLE_FEATURE_FLAGS"].includes(key) && !disabled.has(value)) flag("additional-opt-out", false);
        if ((key === "CLAUDE_CODE_ENABLE_TELEMETRY" || key === "CLAUDE_CODE_ENHANCED_TELEMETRY_BETA") && !disabled.has(value) ||
            key === "SENTRY_DSN" || /^OTEL_(EXPORTER_|.*_EXPORTER$|LOG_)/.test(key) && value !== "none") flag("telemetry-export");
        if (/^(ANTHROPIC_(.*_)?(BASE_URL|API_KEY|AUTH_TOKEN|API_KEY_FD)|CLAUDE_CODE_(OAUTH_TOKEN(_FD)?|USE_(BEDROCK|VERTEX|FOUNDRY|ANTHROPIC_AWS)|API_KEY_HELPER)|AWS_ACCESS_KEY_ID)$/.test(key)) flag("alternate-auth-or-api");
        if (/^(HTTPS?_PROXY|ALL_PROXY|NO_PROXY|NODE_EXTRA_CA_CERTS|SSL_CERT_(DIR|FILE)|CLAUDE_CODE_CLIENT_.*)$/.test(key)) flag("network-or-certificate");
        if (/^(LD_.*|BUN_OPTIONS|NODE_OPTIONS|CLI_REMOTE_.*)$/.test(key)) flag("runtime-override");
      }
    } catch { flag("invalid-settings"); }
  }
  scan("account", join(config, "settings.json"));
  scan("account", join(config, "settings.local.json"));
  scan("managed", join(system, "managed-settings.json"));
  const dropins = join(system, "managed-settings.d");
  try {
    const dir = lstatSync(dropins, { throwIfNoEntry: false });
    if (dir) {
      if (!dir.isDirectory()) add("managed-dropin", "unsafe-settings");
      else for (const name of readdirSync(dropins).sort()) {
        if (name.endsWith(".json") && !name.startsWith(".")) scan("managed-dropin", join(dropins, name));
      }
    }
  } catch { add("managed-dropin", "invalid-settings"); }
  return [...findings.values()];
}
