import type { Report } from "./dashboard";
import { ids } from "./settings";

export const fullMode = "agent-full-access";

// Only offer a change for a real sandbox failure. Text from the chat,
// tool output, and unrelated failures are never triggers.
export function canOfferFullAccess(report?: Report) {
  if (!report) return false;
  const check = (name: string) => report.checks.find(c => c.name === name)?.result;
  return (check("codex sandbox") === "fail" || check("codex sandbox") === "warn") &&
    check("codex full access") === "ok" && check("ssh") === "ok" &&
    !report.checks.some(c => c.result === "fail" && !["codex", "codex sandbox"].includes(c.name));
}

type Target = { agent: { provider: string | null; mode: string | null }; setMode(mode: string): Promise<void> };

export async function confirmFullAccess(target: Target, report: Report, confirmedMode: string) {
  if (target.agent.provider !== ids.codex || target.agent.mode !== confirmedMode ||
      confirmedMode === fullMode || !canOfferFullAccess(report)) throw new Error("Session permissions changed");
  await target.setMode(fullMode);
}
