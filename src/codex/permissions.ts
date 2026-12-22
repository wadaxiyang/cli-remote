// Keep the upstream default unless the user selected a mode. Never accept a
// mode from the invoking shell's INITIAL_AGENT_MODE.
export const modes = ["read-only", "workspace-write", "agent", "full-access"] as const;
export type CodexMode = typeof modes[number];

export function parseMode(value?: string, previous?: CodexMode): CodexMode {
  if (previous || !modes.some(mode => mode === value)) {
    throw new Error("choose one Codex mode: " + modes.join(", "));
  }
  return value as CodexMode;
}

export function acpMode(mode: CodexMode) {
  return mode === "full-access" ? "agent-full-access" : mode;
}

// Match the bundled codex-acp's AgentMode.isAllowedBy. The upstream still
// enforces its requirements when opening a session and starting each turn.
export function allowedMode(requirements: unknown, mode: CodexMode): boolean {
  if (requirements === null) return true;
  if (!requirements || typeof requirements !== "object" || Array.isArray(requirements)) return false;
  const policy = requirements as Record<string, unknown>;
  const allows = (field: string, value: string) => {
    const allowed = policy[field];
    return allowed == null || (Array.isArray(allowed) && allowed.includes(value));
  };
  const full = mode === "full-access";
  return policy.allowLocal !== false && policy.allowedPermissionProfiles == null &&
    allows("allowedSandboxModes", full ? "danger-full-access" : mode === "read-only" ? "read-only" : "workspace-write") &&
    allows("allowedApprovalPolicies", full ? "never" : "on-request") &&
    allows("allowedApprovalsReviewers", mode === "agent" ? "auto_review" : "user");
}

// Codex accepts a u32 in milliseconds. Zero explicitly disables the deadline.
export function autoReviewTimeout(value = process.env.CLI_REMOTE_CODEX_AUTO_REVIEW_TIMEOUT_MS) {
  if (value === undefined) return 600_000;
  if (!/^\d+$/.test(value) || Number(value) > 0xffff_ffff)
    throw new Error("CLI_REMOTE_CODEX_AUTO_REVIEW_TIMEOUT_MS must be an integer from 0 to 4294967295");
  return Number(value);
}
