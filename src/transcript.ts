import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import { basename, join } from "node:path";
import type { Backend } from "./backends";

// Bind new rows to the original workspace even when the transcript and
// settings are restored together under an otherwise valid directory.
export function transcriptOwner(backend: Backend, dir: string, id: string) {
  return createHash("sha256").update(JSON.stringify([backend, basename(dir), id])).digest("hex");
}

export function matchesTranscript(fd: number, backend: Backend, dir: string, id: string, cwd: string) {
  const info = fstatSync(fd);
  if (!info.isFile() || info.nlink !== 1 || !info.size) return false;
  // Worker creation markers are small. Old Codex headers can contain a
  // full escaped path. Never load an entire conversation to validate it.
  const prefix = Buffer.allocUnsafe(Math.min(512, info.size));
  let n = readSync(fd, prefix, 0, prefix.length, 0);
  let line = prefix.subarray(0, n);
  if (backend === "codex" && n < info.size && !line.includes(10)) {
    const large = Buffer.allocUnsafe(Math.min(32768, info.size));
    n = readSync(fd, large, 0, large.length, 0);
    line = large.subarray(0, n);
  }
  const end = line.indexOf(10);
  if (end < 0 && n < info.size) return false;
  let header;
  try { header = JSON.parse(line.toString("utf8", 0, end < 0 ? n : end)); }
  catch { return false; }
  if (!header || typeof header !== "object" || Array.isArray(header)) return false;
  if (header.owner !== undefined && header.owner !== transcriptOwner(backend, dir, id)) return false;
  if (backend !== "codex") return true;
  return (header.type === undefined || header.type === "thread") &&
    (header.id === undefined || header.id === id) && (header.cwd === undefined || header.cwd === cwd);
}

export function ownsTranscript(backend: Backend, dir: string, id: string, cwd: string) {
  if (typeof id !== "string" || !/^[\w-]+$/.test(id)) return false;
  try {
    const fd = openSync(join(dir, id + ".jsonl"), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try { return matchesTranscript(fd, backend, dir, id, cwd); }
    finally { closeSync(fd); }
  } catch { return false; }
}

// A failed append or a killed writer may leave a partial JSONL row. Keep
// its bytes intact and separate the next batch in the same append operation.
export function startLine(fd: number, size: number, batch: string) {
  if (!size || !batch) return batch;
  const last = Buffer.alloc(1);
  if (readSync(fd, last, 0, 1, size - 1) !== 1) throw new Error("transcript changed during append");
  return last[0] === 10 ? batch : "\n" + batch;
}
