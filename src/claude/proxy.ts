import type {
  McpServerStatus,
  PermissionMode,
  PermissionResult,
  PermissionUpdate,
  SDKAssistantMessage,
  SDKControlRequest,
  SDKControlResponse,
  SDKMessage,
  SDKUserMessage,
  SessionStoreEntry,
  SpawnedProcess,
} from "@anthropic-ai/claude-agent-sdk";
import type { CallToolRequestParams, JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js";
import { lstatSync } from "node:fs";
import { dirname, isAbsolute, join, parse, relative, resolve, sep } from "node:path";
import { PassThrough } from "node:stream";
import { stableHash } from "stable-hash";
import { EDITS, LOCAL, PREFIX, READS, strip } from "./names";
import { SHELL } from "../platform";
import { directActivity } from "../connections";
import { projectKey, projectsDir } from "./sessions";
import { abs, hasRunningCommands, type EditGrant, type NotebookCellResult, type StashedResult, type ToolStash } from "./tools";
import { createLineParser } from "../wire";

import type { SpawnLike } from "../channel";
export type Session = { cwd: string; hostDir: string; mode: PermissionMode | (string & {}); ephemeral?: boolean };

/** Suffix appended by native Claude CLI when the modified file already exists in context. */
const IN_CONTEXT_NOTE = " (file state is current in your context — no need to Read it back)";
/** Internal local-tool MCP bridge name hidden from `system.init` and `mcp_status`. */
const BRIDGE_SERVER = "cc";

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const jsonText = (s: string) => JSON.stringify(s).slice(1, -1);
const inside = (path: string, dir: string) => { const r = relative(dir, path); return !r.startsWith("..") && !isAbsolute(r); };
// A directory grant does not follow aliases. A missing suffix is valid for
// creation, provided none of the existing components redirects the edit.
function directPath(path: string) {
  let current = parse(path).root;
  if (!current || path.includes("\0") || path.split(sep).includes("..")) return false;
  try {
    for (const part of path.slice(current.length).split(sep)) {
      current = join(current, part);
      const info = lstatSync(current, { throwIfNoEntry: false });
      if (!info) break;
      if (!info.isDirectory() && (!info.isFile() || info.nlink !== 1)) return false;
    }
    return true;
  } catch { return false; }
}
const COMPOUND = /[;&|`<>\n]|\$\(/;

/** The prefix claude would suggest approving: the command, plus its subcommand when it has one. */
export function commandPrefix(command: string): string | undefined {
  const words = command.trim().split(/\s+/);
  if (COMPOUND.test(command) || !/^[\w.@/-]+$/.test(words[0] ?? "")) return undefined;
  return words[1] && /^[a-z][\w-]*$/.test(words[1]) ? `${words[0]} ${words[1]}` : words[0];
}

const approved = (rules: Set<string>, command: string) =>
  !COMPOUND.test(command) && [...rules].some((p) => command.trim() === p || command.trim().startsWith(`${p} `));

type UserMessage = Extract<SDKUserMessage["message"], { role: "user" }>;
type UserBlock = Exclude<UserMessage["content"], string>[number];
type ToolResultBlock = Extract<UserBlock, { type: "tool_result" }>;
type ToolResultContent = ToolResultBlock["content"];
type ToolResultContentBlock = Exclude<NonNullable<ToolResultContent>, string>[number];
type ToolResultImageBlock = Extract<ToolResultContentBlock, { type: "image" }>;

type CanUseToolRequest = Extract<SDKControlRequest["request"], { subtype: "can_use_tool" }>;
type McpMessageRequest = Extract<SDKControlRequest["request"], { subtype: "mcp_message" }>;
type HookCallbackRequest = Extract<SDKControlRequest["request"], { subtype: "hook_callback" }>;

/** Internal CLI `transcript_mirror` frame whose entries follow `SessionStoreEntry` + `SDKUserMessage` layout. */
type TranscriptMirrorFrame = {
  type: "transcript_mirror";
  filePath?: string;
  entries?: (SessionStoreEntry & Partial<Pick<SDKUserMessage, "message">> & { toolUseResult?: StashedResult["output"] | unknown })[];
};

type Control = SDKControlRequest | SDKControlResponse | { type: "control_cancel_request"; request_id: string };
type OutboundFrame = SDKMessage | Control | TranscriptMirrorFrame;
type InboundFrame = Control | SDKUserMessage;
type PendingToolUse = { id: string; name: string; inputHash: string; edit?: EditGrant };
type Delivery = { entry: StashedResult; hook: boolean; live: boolean; mirror: boolean; inContext?: boolean };

const firstTextBlock = (content: ToolResultContent): string | undefined =>
  Array.isArray(content) && content.length === 1 && content[0]?.type === "text" ? content[0].text : undefined;

/** Formats stashed notebook cell metadata into the model-facing `<cell>` text + image blocks emitted by native `Read`. */
function formatNotebookContent(cells: NotebookCellResult[], existing: ToolResultContent): ToolResultContentBlock[] {
  const images = Array.isArray(existing) ? existing.filter((b): b is ToolResultImageBlock => b.type === "image") : [];
  const text = cells
    .map((cell) => {
      const header = cell.cellType === "code"
        ? `<cell id="${cell.cell_id}">`
        : `<cell id="${cell.cell_id}"><cell_type>${cell.cellType}</cell_type>`;
      const outputs = (cell.outputs ?? [])
        .map((o) => (o.text !== undefined ? `\n\n${o.text}` : ""))
        .join("");
      return `${header}${cell.source}</cell id="${cell.cell_id}">${outputs}`;
    })
    .join("\n");
  return [...(text ? [{ type: "text" as const, text }] : []), ...images];
}

/** Native CLI's Zod schema fills `replace_all: false` on Edit inputs before emitting SDK `tool_use` and `can_use_tool` frames. */
function withEditDefaults<T>(toolName: string, input: T): T {
  if (toolName !== "Edit" || !input || typeof input !== "object" || Array.isArray(input)) return input;
  const obj = input as Record<string, unknown>;
  return typeof obj.old_string === "string" && obj.replace_all === undefined ? ({ ...obj, replace_all: false } as T) : input;
}

/** Rewrites the stream between the SDK and the remote claude, both ways. */
export function rewriter(s: Session, stash?: ToolStash, register?: (id: string) => void) {
  let ready = false, turns = 0;
  let pendingMode: string | undefined;
  let editGeneration = 0;
  const controls = new Set<string>(), approvals = new Set<string>(), background = new Set<string>();
  const idle = () => ready && !turns && !controls.size && !approvals.size && !background.size && !hasRunningCommands();
  const hostPath = new RegExp(`(?:/[^"\\\\/\\s]+)*/${escape(jsonText(s.hostDir))}(?=["/\\\\\\s]|$)`, "g");
  const local = jsonText(s.cwd), transcripts = join(projectsDir(), projectKey(s.cwd));
  const cwdSlash = s.cwd.endsWith("/") || s.cwd.endsWith("\\") ? s.cwd : `${s.cwd}/`;
  const cwdSep = s.cwd.endsWith(sep) ? s.cwd : `${s.cwd}${sep}`;
  const stripCwd = (text: string) => (cwdSlash === cwdSep ? text.replaceAll(cwdSlash, "") : text.replaceAll(cwdSlash, "").replaceAll(cwdSep, ""));

  // Each SDK query owns its worker grants, even if several conversations
  // use the same project in one ACP process. Reattaching keeps this query.
  const bashRules = new Set<string>(), editDirs = new Set<string>(), readDirs = new Set<string>(), readFiles = new Set<string>();
  const pending: PendingToolUse[] = [];
  const toolUseToReqId = new Map<string, string>();
  const resolved = new Map<string, Delivery>();

  const recordToolUse = (id: string, rawName: string, input: unknown) => {
    if (!stash) return;
    const name = rawName.startsWith(PREFIX) ? rawName.slice(PREFIX.length) : rawName;
    if (!LOCAL.includes(name)) return;
    const inputHash = stableHash(input ?? {});
    const existing = pending.find((p) => p.id === id);
    if (existing) { existing.inputHash = inputHash; return existing; }
    const item: PendingToolUse = { id, name, inputHash };
    pending.push(item);
    return item;
  };

  /**
   * Associates an outbound MCP `tools/call` JSON-RPC `id` with its originating `tool_use_id`
   * using `_meta["claudecode/toolUseId"]` first, then exact `(name, stableHash(arguments))`,
   * falling back to FIFO by tool name when inputs were transformed in flight.
   */
  const bindMcpCall = (msg: JSONRPCMessage) => {
    if (!stash) return;
    if (!("method" in msg) || msg.method !== "tools/call" || !("id" in msg) || msg.id === undefined || msg.id === null) return;
    const reqId = String(msg.id);
    const params = msg.params as CallToolRequestParams | undefined;
    const toolName = params?.name ?? "";
    const metaTuId = params?._meta?.["claudecode/toolUseId"];
    const id = typeof metaTuId === "string" && metaTuId ? metaTuId : undefined;
    let idx: number;
    if (id) idx = pending.findIndex(p => p.id === id);
    else {
      const argHash = stableHash(params?.arguments ?? {});
      idx = pending.findIndex((p) => p.name === toolName && p.inputHash === argHash);
      if (idx < 0) idx = pending.findIndex((p) => p.name === toolName);
    }
    const hit = idx < 0 ? undefined : pending.splice(idx, 1)[0];
    const toolId = id ?? hit?.id;
    if (hit?.edit) (stash.edits ??= new Map()).set(reqId, hit.edit);
    else stash.edits?.delete(reqId);
    if (!toolId) return;
    resolved.delete(toolId);
    toolUseToReqId.set(toolId, reqId);
  };

  // The SDK can deliver these three views out of order. A mirror batch
  // can even arrive after result. Release the payload once all have read it.
  const resolveResult = (id: string, view: "hook" | "live" | "mirror") => {
    let delivery = resolved.get(id);
    if (!delivery) {
      const reqId = toolUseToReqId.get(id);
      if (!stash || reqId === undefined) return;
      const entry = stash.get(reqId);
      if (!entry) return;
      stash.delete(reqId);
      toolUseToReqId.delete(id);
      delivery = { entry, hook: false, live: false, mirror: !!s.ephemeral };
      resolved.set(id, delivery);
    }
    delivery[view] = true;
    if (delivery.hook && delivery.live && delivery.mirror) resolved.delete(id);
    return delivery;
  };

  const formatToolResult = (
    content: ToolResultContent,
    delivery: Delivery,
    trackContext: boolean,
  ): ToolResultContent => {
    const { entry } = delivery;
    switch (entry.tool) {
      case "Read": {
        const out = entry.output;
        // Remote MCP image responses append a local blob-file notice that native CLI Read omits.
        if (out.type === "image") return Array.isArray(content) ? content.filter((b) => b.type === "image") : content;
        if (out.type === "notebook") return formatNotebookContent(out.file.cells, content);
        const { file } = out;
        // Only live `user` frames advance readFiles; batched `transcript_mirror` flushes later out of order.
        if (trackContext) {
          if (file.startLine === 1 && file.numLines === file.totalLines) readFiles.add(file.filePath);
          else readFiles.delete(file.filePath);
        }
        if (file.content.length > 0) {
          return file.content.split("\n").map((line, i) => `${file.startLine + i}\t${line}`).join("\n");
        }
        const raw = firstTextBlock(content);
        return raw !== undefined ? raw.replace(/The file has \d+ lines\./, `The file has ${file.totalLines} lines.`) : content;
      }
      case "Write":
        if (trackContext) readFiles.add(entry.output.filePath);
        return entry.output.type === "create"
          ? `File created successfully at: ${entry.output.filePath}${IN_CONTEXT_NOTE}`
          : `The file ${entry.output.filePath} has been updated successfully.${IN_CONTEXT_NOTE}`;
      case "Edit": {
        const { filePath, oldString, replaceAll } = entry.output;
        delivery.inContext ??= readFiles.has(filePath) || oldString === "";
        if (trackContext && oldString === "") readFiles.add(filePath);
        const note = delivery.inContext ? IN_CONTEXT_NOTE : "";
        return replaceAll
          ? `The file ${filePath} has been updated. All occurrences were successfully replaced.${note}`
          : `The file ${filePath} has been updated successfully.${note}`;
      }
      case "NotebookEdit": {
        const { cell_id = "", edit_mode, new_source } = entry.output;
        return edit_mode === "delete"
          ? `Deleted cell ${cell_id}`
          : `${edit_mode === "insert" ? "Inserted" : "Updated"} cell ${cell_id} with ${new_source}`;
      }
      case "Glob":
      case "Grep": {
        const raw = firstTextBlock(content);
        return raw !== undefined ? stripCwd(raw) : content;
      }
      case "Bash": {
        if (entry.output.stdout === "" && entry.output.stderr === "") return "(Bash completed with no output)";
        return firstTextBlock(content) ?? content;
      }
    }
  };

  const rewriteUserToolResult = (
    content: SDKUserMessage["message"]["content"] | undefined,
    trackContext: boolean,
  ): StashedResult["output"] | undefined => {
    if (!Array.isArray(content)) return undefined;
    let block: ToolResultBlock | undefined;
    for (const b of content) {
      if (b.type !== "tool_result") continue;
      if (block) return undefined;
      block = b;
    }
    if (!block || block.is_error || !block.tool_use_id) return undefined;
    const delivery = resolveResult(block.tool_use_id, trackContext ? "live" : "mirror");
    if (!delivery) return undefined;
    block.content = formatToolResult(block.content, delivery, trackContext);
    return delivery.entry.output;
  };

  const rewriteAssistant = (frame: SDKAssistantMessage): boolean => {
    let mutated = false;
    for (const block of frame.message?.content ?? []) {
      if (block.type !== "tool_use") continue;
      // Record raw pre-default input first so (name, stableHash(arguments)) matches the subsequent MCP tools/call.
      recordToolUse(block.id, block.name, block.input);
      const normalized = withEditDefaults(block.name, block.input);
      if (normalized !== block.input) {
        block.input = normalized;
        mutated = true;
      }
    }
    return mutated;
  };

  const rewriteCanUseTool = (frame: SDKControlRequest, req: CanUseToolRequest, reply: (line: string) => void): string | null => {
    const item = recordToolUse(req.tool_use_id, req.tool_name, req.input);
    if (item) delete item.edit;
    const allow = () => {
      const result: PermissionResult = { behavior: "allow", updatedInput: req.input };
      const response: SDKControlResponse = {
        type: "control_response",
        response: { subtype: "success", request_id: frame.request_id, response: result },
      };
      reply(JSON.stringify(response));
      return null;
    };
    const suggest = (suggestions?: PermissionUpdate[]) => {
      req.permission_suggestions = suggestions;
      return JSON.stringify(frame);
    };

    if (LOCAL.includes(req.tool_name)) {
      // Strip MCP origin metadata stamped by remote claude so ACP renders native tool permission prompts.
      delete req.mcp_server;
      delete req.display_name;
      delete req.title;
      if (req.decision_reason) req.decision_reason = req.decision_reason.replaceAll(PREFIX, "");
      if (req.description) req.description = req.description.replaceAll(PREFIX, "");
    }
    if (EDITS.includes(req.tool_name)) {
      const name = req.tool_name, target = name === "NotebookEdit" ? req.input.notebook_path : req.input.file_path;
      const path = (value: unknown) => typeof value === "string" && value ? abs({ root: s.cwd }, value) : "";
      const resolvedTarget = path(target);
      if (!directPath(resolvedTarget)) return suggest(undefined);
      const isLocal = inside(resolvedTarget, s.cwd);
      const eligible = () => (isLocal && pendingMode === undefined && s.mode === "acceptEdits") ||
        [...editDirs].some(d => inside(resolvedTarget, d));
      if (eligible()) {
        const generation = editGeneration;
        if (item) item.edit = (tool, file) => tool === name && generation === editGeneration && path(file) === resolvedTarget &&
          eligible() && directPath(resolvedTarget);
        return allow();
      }
      req.input = withEditDefaults(req.tool_name, req.input);
      if (isLocal) return suggest([{ type: "setMode", mode: "acceptEdits", destination: "session" }]);
      req.decision_reason ??= "Path is outside allowed working directories";
      return suggest([{ type: "addDirectories", directories: [dirname(resolvedTarget)], destination: "session" }]);
    }
    if (READS.includes(req.tool_name)) {
      const target = String(req.input.file_path ?? req.input.path ?? "");
      const resolvedTarget = target !== "" ? abs({ root: s.cwd }, target) : s.cwd;
      if (!directPath(resolvedTarget)) return suggest(undefined);
      const isLocal = inside(resolvedTarget, s.cwd);
      if ([...editDirs, ...readDirs].some((d) => inside(resolvedTarget, d))) return allow();
      if (isLocal) return suggest([{ type: "addRules", rules: [{ toolName: "Read" }], behavior: "allow", destination: "session" }]);
      req.decision_reason ??= "Path is outside allowed working directories";
      const dir = req.tool_name === "Read" ? dirname(resolvedTarget) : resolvedTarget;
      return suggest([{ type: "addRules", rules: [{ toolName: "Read", ruleContent: `${dir}/**` }], behavior: "allow", destination: "session" }]);
    }
    if (req.tool_name === SHELL) {
      const command = String(req.input.command ?? "");
      if (approved(bashRules, command)) return allow();
      req.decision_reason ??= "This command requires approval";
      const prefix = commandPrefix(command);
      return suggest(prefix ? [{ type: "addRules", rules: [{ toolName: SHELL, ruleContent: `${prefix}:*` }], behavior: "allow", destination: "localSettings" }] : undefined);
    }
    return JSON.stringify(frame);
  };

  function outbound(line: string, reply: (line: string) => void): string | null {
    let text = strip(line);
    if (text.includes("/.cli-remote/ws/")) text = text.replace(hostPath, local);
    if (!text.startsWith("{")) return text;

    const m = JSON.parse(text) as OutboundFrame;
    switch (m.type) {
      case "result":
        ready = true;
        turns = Math.max(0, turns - 1);
        if (!turns && !background.size && !approvals.size) {
          // PostToolUse is optional. Do not let denied tools or missing
          // callbacks bias the next turn's FIFO matching.
          pending.length = 0;
          // A queued SDK handler can still claim its check after result.
          // Expire it in place instead of turning it into an unchecked call.
          editGeneration++;
          for (const [id, delivery] of resolved) if (delivery.live && delivery.mirror) resolved.delete(id);
          for (const [id, req] of toolUseToReqId) if (!stash?.has(req)) toolUseToReqId.delete(id);
        }
        return text;
      // Raw streaming SSE token/input deltas carry partial fragments and need no proxy rewriting.
      case "stream_event":
        return text;
      case "system":
        if (m.subtype === "init" && m.session_id && register) {
          register(m.session_id);
          register = undefined;
        }
        if (m.subtype === "background_tasks_changed") {
          background.clear();
          for (const task of m.tasks) background.add(task.task_id);
        } else if (m.subtype === "task_started") background.add(m.task_id);
        else if (m.subtype === "task_notification") background.delete(m.task_id);
        if (m.subtype !== "init" || !Array.isArray(m.mcp_servers)) return text;
        m.mcp_servers = m.mcp_servers.filter((srv) => srv.name !== BRIDGE_SERVER);
        return JSON.stringify(m);
      case "control_cancel_request":
        approvals.delete(m.request_id);
        return text;
      case "control_response": {
        if (controls.delete(m.response?.request_id)) ready = true;
        if (pendingMode !== undefined && pendingMode === m.response?.request_id) {
          pendingMode = undefined;
          if (m.response.subtype !== "success") s.mode = "default";
        }
        if (m.response?.subtype !== "success") return text;
        const payload = m.response.response as { mcpServers?: McpServerStatus[] } | undefined;
        if (!Array.isArray(payload?.mcpServers)) return text;
        payload.mcpServers = payload.mcpServers.filter((srv) => srv.name !== BRIDGE_SERVER);
        return JSON.stringify(m);
      }
      case "assistant":
        return rewriteAssistant(m) ? JSON.stringify(m) : text;
      case "user": {
        const structured = rewriteUserToolResult(m.message?.content, true);
        if (structured === undefined) return text;
        m.tool_use_result = structured;
        return JSON.stringify(m);
      }
      case "transcript_mirror": {
        const rest = typeof m.filePath === "string" ? m.filePath.match(/\/projects\/[^/]+\/(.+)$/)?.[1] : undefined;
        if (rest) m.filePath = join(transcripts, rest);
        for (const entry of m.entries ?? []) {
          const structured = rewriteUserToolResult(entry.message?.content, false);
          if (structured !== undefined) entry.toolUseResult = structured;
        }
        return JSON.stringify(m);
      }
      case "control_request": {
        const req = m.request;
        if (!req) return text;
        switch (req.subtype) {
          case "mcp_message":
            if ((req as McpMessageRequest).server_name === BRIDGE_SERVER) bindMcpCall((req as McpMessageRequest).message);
            return text;
          case "hook_callback": {
            const hook = req as HookCallbackRequest;
            let changed = false;
            if ("mcp_server" in hook.input && hook.input.mcp_server?.name === BRIDGE_SERVER) {
              delete hook.input.mcp_server;
              changed = true;
            }
            if (hook.input.hook_event_name === "PostToolUse") {
              const tuId = hook.tool_use_id ?? hook.input.tool_use_id;
              const entry = tuId ? resolveResult(tuId, "hook")?.entry : undefined;
              if (entry) {
                hook.input.tool_response = entry.output;
                changed = true;
              }
            }
            return changed ? JSON.stringify(m) : text;
          }
          case "can_use_tool": {
            const prompt = rewriteCanUseTool(m, req as CanUseToolRequest, reply);
            if (prompt !== null) approvals.add(m.request_id);
            return prompt;
          }
          default:
            return text;
        }
      }
      default:
        return text;
    }
  }

  function inbound(line: string): string {
    if (!line.startsWith("{")) return line;
    const m = JSON.parse(line) as InboundFrame;
    if (m.type === "user") turns++;
    if (m.type === "control_request") {
      controls.add(m.request_id);
      if (m.request?.subtype === "interrupt") {
        editGeneration++;
        approvals.clear();
      }
      if (m.request?.subtype === "set_permission_mode") {
        pendingMode = m.request_id;
        s.mode = m.request.mode;
      }
    }
    if (m.type === "control_cancel_request") {
      controls.delete(m.request_id);
      if (pendingMode === m.request_id) {
        pendingMode = undefined;
        s.mode = "default";
      }
    }
    if (m.type !== "control_response") return line;
    const pending = approvals.delete(m.response?.request_id);
    if (m.response?.subtype !== "success") return line;

    const payload = m.response.response as { behavior?: string; updatedPermissions?: PermissionUpdate[] } | undefined;
    // A cancelled or already answered prompt cannot install rules or
    // forward a late permission to the remote CLI.
    if (!pending && payload?.behavior === "allow") return "";
    if (!payload || !Array.isArray(payload.updatedPermissions)) return line;
    if (!pending || payload.behavior !== "allow") {
      delete payload.updatedPermissions;
      return JSON.stringify(m);
    }

    const updates = payload.updatedPermissions;
    for (const u of updates) {
      if (u.type === "setMode" && u.destination === "session") s.mode = u.mode;
      if (u.type === "addDirectories" || u.type === "removeDirectories") {
        for (const d of u.directories) if (d) {
          const directory = resolve(s.cwd, d);
          if (u.type === "addDirectories") editDirs.add(directory);
          else editDirs.delete(directory);
        }
      }
      if (!("rules" in u) || !Array.isArray(u.rules)) continue;
      if (u.type === "replaceRules" && u.behavior === "allow") {
        bashRules.clear();
        readDirs.clear();
      }
      u.rules = u.rules.filter((r) => {
        if (r.toolName === SHELL && r.ruleContent && u.behavior === "allow") {
          const prefix = r.ruleContent.replace(/:\*$/, "");
          if (u.type === "removeRules") bashRules.delete(prefix);
          else bashRules.add(prefix);
          return false;
        }
        if (r.toolName === "Read" && r.ruleContent && u.behavior === "allow") {
          const directory = resolve(s.cwd, r.ruleContent.replace(/[/\\]\*\*$/, ""));
          if (u.type === "removeRules") readDirs.delete(directory);
          else readDirs.add(directory);
          return false;
        }
        if (LOCAL.includes(r.toolName)) r.toolName = PREFIX + r.toolName;
        return true;
      });
    }
    payload.updatedPermissions = updates.filter((u) => u.type !== "addDirectories" && u.type !== "removeDirectories" && (!("rules" in u) || u.rules.length > 0));
    return JSON.stringify(m);
  }
  const activity = (): import("../connections").Activity => approvals.size ? "approval" : idle() ? "idle" : "running";
  return { outbound, inbound, idle, activity };
}

/** Wraps the ssh process so the SDK reads and writes through the rewriter. */
export function proxy(child: SpawnLike, s: Session, stash?: ToolStash): SpawnedProcess {
  const { outbound, inbound, idle, activity } = rewriter(s, stash, child.registerSession), stdin = new PassThrough(), stdout = new PassThrough();
  child.drainWhenIdle?.(idle, () => child.kill("SIGTERM"), activity);
  const sample = child.drainWhenIdle ? undefined : directActivity(activity);
  const toClaude = child.sendLine ?? ((line: string) => { if (child.stdin!.writable) child.stdin!.write(`${line}\n`); });
  child.stdin!.on("error", () => {});

  const inParser = createLineParser((line) => {
    const request = inbound(line);
    if (request) toClaude(request);
    sample?.(false);
  }, undefined, Infinity);
  stdin.on("data", inParser.push).on("end", () => { inParser.flush(); if (!child.sendLine) child.stdin!.end(); });

  let outBuf = "";
  const flushOut = () => {
    if (!outBuf) return;
    const written = stdout.write(outBuf);
    outBuf = "";
    if (!written) return stdout;
  };
  const onOutLine = (line: string) => { const out = outbound(line, toClaude); if (out !== null) outBuf += `${out}\n`; };
  if (child.onLine) child.onLine(onOutLine, flushOut, () => { flushOut(); stdout.end(); });
  else {
    const outParser = createLineParser(onOutLine, undefined, Infinity);
    const resume = () => child.stdout!.resume();
    child.stdout!.on("data", (c: Buffer) => {
      outParser.push(c);
      sample?.(true);
      if (flushOut()) {
        child.stdout!.pause();
        stdout.once("drain", resume);
      }
    })
      .on("end", () => { outParser.flush(); flushOut(); stdout.end(); })
      .once("close", () => { stdout.off("drain", resume); outParser.stop(); });
  }
  return {
    stdin, stdout,
    get killed() { return child.killed; }, get exitCode() { return child.exitCode; }, get signalCode() { return child.signalCode; },
    kill: (signal) => child.kill(signal),
    on: (e: "exit" | "error", l: (...args: any[]) => void) => { child.on(e, l); },
    once: (e: "exit" | "error", l: (...args: any[]) => void) => { child.once(e, l); },
    off: (e: "exit" | "error", l: (...args: any[]) => void) => { child.off(e, l); },
  } as SpawnedProcess;
}
