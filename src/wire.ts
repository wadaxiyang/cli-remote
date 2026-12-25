import type { Readable } from "node:stream";

export const PROTOCOL = 2;
// Protocol v2 also uses "busy" for unrelated conditions such as updates.
export const ATTACHED = "session is already attached (set CLI_REMOTE_STEAL=1 to take over)";
export const CLAUDE_ATTACHED = "Claude session is already attached";
export const CATALOG_MAX_BYTES = 512 * 1024;
export const HANDSHAKE_MAX_BYTES = 64 * 1024;
export const DEFAULT_SPOOL_BYTES = 64 * 1024 * 1024;
export function spoolBytes() {
  const n = Number(Bun.env.CLI_REMOTE_SPOOL_BYTES);
  return Number.isSafeInteger(n) && n > 0 ? n : DEFAULT_SPOOL_BYTES;
}
export const REMOTE_PATH = `PATH="$HOME/.local/bin:$PATH"`;
// Recheck on the actual SSH connection before any transcript or project data.
export function centerGuard() {
  const id = process.env.CLI_REMOTE_CENTER_ID;
  return id ? '[ "$(cat "$HOME/.config/cli-remote/node-id")" = ' + quote(id) + ' ] || exit 125; ' : "";
}
export const agentPath = (name: "cc" | "codex") => {
  const root = `"$HOME/.cli-remote/agents/${name}/current"`;
  const bin = name === "cc" ? "claude" : "codex";
  return (name === "cc" ? "export DISABLE_AUTOUPDATER=1; " : "") +
    `if [ -L ${root} ]; then [ -x ${root}/bin/${bin} ] || exit 126; ` +
    `export PATH=${root}/bin:${root}/codex-path:"$HOME/.local/bin:$PATH"; else export ${REMOTE_PATH}; fi`;
};
export const quote = (s: string) => `'${s.replaceAll("'", `'\\''`)}'`;

export type SpawnSpec = { claude?: import("./claude/runtime").ClaudeBinding; argv: string[]; cwd: string; env: Record<string, string> };
export type ClientMsg =
  | { type: "hello"; codexEpoch?: number; attachKey?: string; centerId?: string; replay?: boolean; clientVersion?: string; protocol: number; id: string; out: number; worker?: import("./registry").Worker; spawn?: SpawnSpec; steal?: boolean; drain?: boolean }
  | { type: "in"; seq: number; line: string }
  | { type: "activity"; value: "idle" | "running" | "approval" }
  | { type: "history"; entry: import("./history-registration").Registration }
  | { type: "codexOwner"; owner?: string; shared: boolean }
  | { type: "codexAlive"; probe: number }
  | { type: "close" };
export type ServerMsg =
  | { type: "codexProbe"; probe: number }
  | { type: "drain" }
  | { type: "replayed"; out: number; bytes: number; lingerMs: number }
  | { type: "ok"; protocol: number; in: number; history?: true }
  | { type: "history_ack"; id: string }
  | { type: "error"; code: "gone" | "busy" | "refused"; message: string }
  | { type: "out"; seq: number; line: string; bytes?: number }
  | { type: "ack_in"; seq: number }
  | { type: "stderr"; text: string }
  | { type: "exit"; out: number; code: number | null; signal: NodeJS.Signals | null };
export type InstanceInfo = {
  activity?: "idle" | "running" | "approval"; detachedAt?: number;
  id: string; workerId?: string; state: "running" | "detached" | "exited"; pid?: number; cwd: string;
  started: number; baseSeq: number; outSeq: number; inSeq: number; bytes: number;
};
export type Control = { codexRecovery: import("./codex/recovery").RecoveryRequest } | { catalog: "grok" | "cc"; refresh: boolean; scope?: import("./claude/model-settings").Scope } | { versions: "all" | import("./backends").Backend } | { usage: import("./usage/report").Selection; refresh: boolean } | { version: true } | { status: true } | { kill: string } | { stop: true } | { reload: true };
export const encodeMsg = (msg: ClientMsg | ServerMsg): string => `${JSON.stringify(msg)}\n`;

const stripCr = (b: Buffer, start: number, end: number) =>
  b.toString("utf8", start, end > start && b[end - 1] === 13 ? end - 1 : end);

/** Splits streamed byte chunks on `\n` (stripping `\r`), decoding UTF-8 lines cleanly across chunk boundaries. */
export function createLineParser(
  onLine: (line: string) => void,
  onError?: (err: Error) => void,
  maxBytes = DEFAULT_SPOOL_BYTES,
) {
  const parts: Buffer[] = [];
  let bytes = 0, tailBuf: Buffer | undefined;
  let tailPos = 0, stopped = false, limit = maxBytes;

  // Keep ordinary splits and large reads zero-copy. With a trickle of tiny
  // reads the number of retained views must not grow by one per byte.
  const blockSize = 4096;
  let block: Buffer | undefined, used = 0;
  const append = (chunk: Buffer, start: number, end: number) => {
    if (block) {
      const copied = chunk.copy(block, used, start, end);
      used += copied;
      start += copied;
      if (used < blockSize) return;
      parts.push(block);
      block = undefined;
      used = 0;
    }
    if (start === end) return;
    if (parts.length < 8 || end - start >= blockSize) parts.push(chunk.subarray(start, end));
    else {
      block = Buffer.allocUnsafe(blockSize);
      used = chunk.copy(block, 0, start, end);
    }
  };
  const complete = () => {
    if (block) parts.push(block.subarray(0, used));
    block = undefined;
    used = 0;
    return stripCr(Buffer.concat(parts, bytes), 0, bytes);
  };

  const stop = (): Buffer => {
    stopped = true;
    const rest = tailBuf ? tailBuf.subarray(tailPos) : Buffer.alloc(0);
    parts.length = bytes = used = 0;
    tailBuf = block = undefined;
    tailPos = 0;
    return rest;
  };

  return {
    push(raw: Buffer | Uint8Array | string) {
      if (stopped) return;
      const c = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
      for (let start = 0; !stopped && start < c.length;) {
        const nl = c.indexOf(10, start);
        const end = nl < 0 ? c.length : nl;
        const span = end - start;
        if (bytes + span > limit) {
          stop();
          return onError?.(new Error(`line exceeds ${limit} bytes`));
        }
        if ((nl < 0 || bytes) && span) { append(c, start, end); bytes += span; }
        if (nl < 0) break;
        const line = bytes ? complete() : stripCr(c, start, end);
        parts.length = bytes = 0;
        tailBuf = c;
        tailPos = start = nl + 1;
        onLine(line);
      }
      tailBuf = undefined;
      tailPos = 0;
    },
    flush() {
      if (stopped || !bytes) return;
      const line = complete();
      parts.length = bytes = 0;
      if (line) onLine(line);
    },
    stop,
    setMaxBytes(n: number) { limit = n; },
  };
}

/** Reads one `\n`-delimited line, then detaches and passes the line plus any coalesced tail bytes. */
export function readLine(
  stream: Readable,
  onLine: (line: string | null, rest: Buffer, error?: Error) => void,
  maxBytes = HANDSHAKE_MAX_BYTES,
): () => void {
  let done = false;
  const off = () => {
    done = true;
    parser.stop();
    stream.off("data", parser.push).off("end", onEnd).off("close", onEnd).off("error", onErr);
  };
  const end = (line: string | null, rest: Buffer = Buffer.alloc(0), error?: Error) => {
    if (done) return;
    off();
    onLine(line, rest, error);
  };
  const parser = createLineParser((l) => end(l, parser.stop()), (e) => end(null, undefined, e), maxBytes);
  const onEnd = () => end(null);
  const onErr = (err: Error) => end(null, undefined, err);
  stream.on("data", parser.push).on("end", onEnd).on("close", onEnd).on("error", onErr);
  return off;
}

// Wire extensions are owned by the pinned upstreams. Inspect only the fields
// needed for the bridge, and round-trip everything else unchanged.
export type Frame = {
  jsonrpc?: "2.0";
  id?: string | number;
  method?: string;
  params?: Record<string, any>;
  result?: any;
  error?: unknown;
};

export function frames(input: Readable, handle: (frame: Frame) => void, fail: (e: Error) => void) {
  const parser = createLineParser(line => {
    if (!line.trim()) return;
    try {
      const frame = JSON.parse(line);
      if (!frame || typeof frame !== "object" || Array.isArray(frame)) throw new Error();
      handle(frame);
    } catch {
      parser.stop();
      fail(new Error("invalid protocol frame or failed to process it"));
    }
  }, fail);
  input.on("data", parser.push).on("end", parser.flush).on("error", fail);
}
