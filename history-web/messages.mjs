import { constants, closeSync, fstatSync, openSync, readFileSync } from "node:fs";
import { zstdDecompressSync } from "node:zlib";

function text(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((p) => ["input_text", "output_text", "text"].includes(p?.type) && typeof p.text === "string")
    .map((p) => p.text)
    .join("\n");
}

export function visible(backend, entry) {
  if (!entry || typeof entry !== "object") return;
  let role, body;
  if (backend === "codex") {
    // response_item may include injected context. Only use visible dialog events.
    if (entry.type !== "event_msg") return;
    const payload = entry.payload;
    if (payload?.type === "user_message") role = "user";
    if (payload?.type === "agent_message") role = "assistant";
    body = payload?.message;
  } else if (backend === "dsh") {
    if (entry.type === "user/message") {
      role = "user";
      body = entry.data?.content;
    }
    if (entry.type === "assistant/message") {
      role = "assistant";
      body = entry.data?.message?.content;
    }
  } else {
    if (entry.isMeta || entry.isSidechain || entry.isVisibleInTranscriptOnly || entry.toolUseResult) return;
    const msg = entry.message ?? entry;
    role = msg.role ?? entry.type;
    body = msg.content;
  }
  if (role !== "assistant" && role !== "user") return;
  const content = text(body);
  if (content.trim())
    return { role, text: content, time: typeof entry.timestamp === "string" ? entry.timestamp : null };
}

// A single oversized or unsupported transcript must not take down the viewer.
export function readMessages({ path, backend, identity }) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  const max = 32 * 1024 * 1024;
  try {
    const st = fstatSync(fd, { bigint: true });
    // The archive can still grow after catalog selection. A different inode
    // or a hard link to another project must never supply its contents.
    if (!st.isFile() || st.nlink !== 1n || st.uid !== BigInt(process.getuid()) ||
        (identity && (identity.dev !== st.dev || identity.ino !== st.ino || identity.birthtimeNs !== st.birthtimeNs)))
      return { error: "changed" };
    if (st.size > max) return { error: "size" };
    const source = readFileSync(fd);
    const data = /\.zst(d)?$/.test(path) ? zstdDecompressSync(source, { maxOutputLength: max }) : source;
    const messages = [];
    let skipped = 0;
    for (const line of data.toString("utf8").split("\n")) {
      if (!line) continue;
      try {
        const m = visible(backend, JSON.parse(line));
        if (m) messages.push(m);
      } catch {
        skipped++;
      }
    }
    return { messages, skipped };
  } finally {
    closeSync(fd);
  }
}
