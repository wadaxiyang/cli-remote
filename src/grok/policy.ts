import type { ChildProcessByStdio } from "node:child_process";
import { PassThrough, type Readable, type Writable } from "node:stream";
import { frames } from "../wire";
import { autoHook, autoNotification } from "./review";

// Answer Grok's blocking PreToolUse callback on the center, before the SSH
// channel. An interrupted worker connection must never delay a denial.
export function guardedOutput(app: ChildProcessByStdio<Writable, Readable, null>, stop: () => void) {
  const output = new PassThrough();
  frames(app.stdout, frame => {
    if (frame.method !== "_x.ai/hooks/run") {
      if (frame.method === autoNotification) return;
      output.write(JSON.stringify(frame) + "\n");
      return;
    }
    const p = frame.params;
    const name = p?.toolName;
    const allow = p?.hookCallbackId === "cli-remote" && p.hookEventName === "pre_tool_use" &&
      typeof name === "string" && (/^(?:mcp__)?worker(?:_[a-zA-Z0-9-]+)?__/.test(name) ||
        name === "GetDynamicTools" || name === "search_tool");
    const result = allow ? { decision: "continue" } : {
      decision: "deny", systemMessage: "Use MCP worker tools only. Local tools cannot access this project.",
    };
    // The hook precedes the upstream permission decision. Report the actual
    // mode and input before Grok can dispatch the call, without waiting on SSH.
    const hook = allow && autoHook(p);
    if (hook) output.write(JSON.stringify({ jsonrpc: "2.0", method: autoNotification, params: hook }) + "\n");
    app.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: frame.id, result }) + "\n");
  }, stop);
  return output;
}
