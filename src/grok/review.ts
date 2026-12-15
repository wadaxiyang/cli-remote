import { isDeepStrictEqual } from "node:util";
import { z } from "zod";

// Private notification from the center guard. Grok does not send a separate
// "classifier approved" event. It dispatches tools/call only after its policy
// has allowed the operation (including any existing upstream grants).
export const autoNotification = "_cli_remote/grok_auto_hook";
export const hookSchema = z.object({
  sessionId: z.string().min(1), toolCallId: z.string().min(1),
  title: z.string().regex(/^worker(?:_[a-zA-Z0-9-]+)?__.+/),
  input: z.record(z.string(), z.unknown()),
});

export function autoHook(p: Record<string, unknown>) {
  if (p.permissionMode !== "auto" || p.toolInputTruncated !== false || typeof p.toolName !== "string") return;
  const title = p.toolName.replace(/^mcp__/, "");
  const raw = p.toolInput as Record<string, unknown> | null;
  // Grok's use_tool wrapper nests the actual MCP arguments.
  if (raw?.tool_name !== undefined && raw.tool_name !== p.toolName) return;
  const hook = hookSchema.safeParse({
    sessionId: p.sessionId, toolCallId: p.toolUseId, title,
    input: raw?.tool_name === p.toolName ? raw.tool_input : raw,
  });
  return hook.success ? hook.data : undefined;
}

export class GrokReview {
  private readonly pending = new Map<string, z.infer<typeof hookSchema>>();

  observe(hook: z.infer<typeof hookSchema>) {
    this.pending.set(hook.toolCallId, hook);
  }

  finish(id: string) { this.pending.delete(id); }

  // A permission prompt supersedes any Auto candidate, even if the client
  // declines it or Grok uses a different ID for the prompt.
  manual(id: string, title: string, input: unknown) {
    this.finish(id);
    for (const [key, hook] of this.pending) {
      if (hook.title === title && isDeepStrictEqual(hook.input, input)) this.finish(key);
    }
  }

  // Called only on the authenticated session's actual MCP request. A hook
  // alone never runs a tool. Missing or changed arguments require consent.
  consume(title: string, input: unknown) {
    for (const [id, hook] of this.pending) {
      if (hook.title === title && isDeepStrictEqual(hook.input, input)) {
        this.finish(id);
        return true;
      }
    }
    return false;
  }
}
