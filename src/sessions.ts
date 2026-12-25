import { Database } from "bun:sqlite";
import { createHash, randomUUID } from "node:crypto";
import { closeSync, constants, createReadStream, fstatSync, lstatSync, openSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { join } from "node:path";
import type { WorkerMode } from "./worker-acp/permissions";
import { sessionMetadata, shortTitle } from "./history";
import { atomicWrite } from "./distribution/files";
import { publishOnce, workspaceGuard, workspaceState } from "./platform";
import { matchesTranscript, ownsTranscript, startLine, transcriptOwner } from "./transcript";

type Metadata = { permissionId?: string; title?: string; instructionHash?: string; clientPromptHash?: string; mode?: WorkerMode };

// Only a thread created in this workspace can be resumed. The remote
// thread is authoritative; never import arbitrary IDs from the server list.
export class Sessions {
  readonly dir: string;
  readonly present: () => boolean;
  constructor(private readonly backend: "codex" | "grok" | "dsh", readonly host: string, readonly cwd: string, machine?: string, state?: string) {
    this.dir = workspaceState(backend, host, cwd, machine, state);
    this.present = workspaceGuard(backend, this.dir, cwd);
  }

  ids() {
    if (!this.present()) return [];
    return readdirSync(this.dir).filter(name => name.endsWith(".jsonl")).map(name => name.slice(0, -6)).filter(id => this.owns(id));
  }

  owns(id: string) {
    return this.present() && ownsTranscript(this.backend, this.dir, id, this.cwd);
  }

  // Reserve a new worker-ACP ID exclusively. An empty reservation cannot be
  // listed or resumed as a legacy session with default permissions.
  create(id: string, mode: WorkerMode) {
    if (typeof id !== "string" || !/^[\w-]+$/.test(id) || !this.present()) throw new Error("invalid session ID");
    const file = join(this.dir, id + ".jsonl");
    const fd = openSync(file, "wx", 0o600);
    try {
      const folder = join(this.dir, "meta"), settings = join(folder, id + ".json");
      const info = lstatSync(folder, { throwIfNoEntry: false });
      if ((info && !info.isDirectory()) || lstatSync(settings, { throwIfNoEntry: false }) ||
          lstatSync(join(this.dir, id + ".permission"), { throwIfNoEntry: false }))
        throw new Error("invalid or existing session metadata");
      const permissionId = randomUUID();
      atomicWrite(settings, JSON.stringify({ mode, permissionId }));
      const owner = transcriptOwner(this.backend, this.dir, id);
      writeFileSync(fd, JSON.stringify({ created: new Date().toISOString(), permissionId, owner }) + "\n");
    } catch (error) {
      rmSync(file, { force: true });
      throw error;
    } finally { closeSync(fd); }
  }

  metadata(id: string): Metadata {
    if (!this.owns(id)) return {};
    return sessionMetadata(this.dir, id, this.backend !== "codex");
  }

  // Keep only a fingerprint on the worker. Opening history alone must never
  // mark a new set of instructions as delivered to the model.
  promptChange(id: string, text: string | undefined) {
    if (!text) return;
    const hash = createHash("sha256").update(text).digest("hex");
    if (hash !== this.metadata(id).clientPromptHash) return { hash, text };
  }

  // Atomic rename alone cannot serialize two read-modify-write operations.
  // Use one SQLite reservation per workspace, as for worker downloads. The
  // lock stores no session data and the OS releases it on process exit.
  private editMetadata(id: string, edit: (meta: Metadata) => void) {
    if (!this.owns(id)) throw new Error("unknown session");
    const lock = join(this.dir, ".metadata.lock");
    const info = lstatSync(lock, { throwIfNoEntry: false });
    if (info && (!info.isFile() || info.nlink !== 1)) throw new Error("invalid session metadata lock");
    const db = new Database(lock);
    try {
      db.exec("PRAGMA busy_timeout=250; BEGIN IMMEDIATE");
      if (!this.owns(id)) throw new Error("unknown session");
      const meta = this.metadata(id);
      edit(meta);
      // A legacy session must not return to its original Auto default if a
      // later, explicit mode is lost. Bind before publishing the new mode.
      if (this.backend !== "codex" && meta.mode && meta.permissionId === undefined) {
        meta.permissionId = randomUUID();
        writeFileSync(join(this.dir, id + ".permission"), meta.permissionId, { flag: "wx", mode: 0o600 });
      }
      atomicWrite(join(this.dir, "meta", id + ".json"), JSON.stringify(meta));
    } finally { db.close(); }
  }

  saveMetadata(id: string, changes: Pick<Metadata, "mode" | "clientPromptHash">) {
    this.editMetadata(id, meta => Object.assign(meta, changes));
  }

  finish(id: string, user: string, assistant: string | undefined, hash?: string | null, clientPromptHash?: string) {
    if (!this.owns(id)) throw new Error("unknown session");
    // Validate the transcript/permission pair before appending visible text.
    // Re-read under the lock below, since another client may change modes.
    this.metadata(id);
    // DSH resumes without history. Keep visible text only. Grok replays its own transcript.
    this.record(id, { updatedAt: new Date().toISOString(), ...(assistant !== undefined && { user, assistant }) });
    // Never write back permissions sampled before appending the turn.
    this.editMetadata(id, meta => {
      if (!meta.title) meta.title = shortTitle(user);
      if (hash !== undefined) meta.instructionHash = hash ?? undefined;
      if (clientPromptHash) meta.clientPromptHash = clientPromptHash;
    });
  }

  async *history(id: string) {
    if (!this.owns(id)) return;
    // Pin the checked file before yielding to the event loop. Opening by
    // path asynchronously after the ownership check can pick up a new file.
    const file = join(this.dir, id + ".jsonl");
    const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    let stream;
    try {
      if (!matchesTranscript(fd, this.backend, this.dir, id, this.cwd)) return;
      stream = createReadStream(file, { fd });
      const reader = createInterface({ input: stream, crlfDelay: Infinity });
      for await (const line of reader) {
        let turn;
        try { turn = JSON.parse(line); } catch { continue; }
        if (typeof turn?.user === "string" && turn.user) yield { sessionUpdate: "user_message_chunk" as const, content: { type: "text" as const, text: turn.user as string } };
        if (typeof turn?.assistant === "string" && turn.assistant) yield { sessionUpdate: "agent_message_chunk" as const, content: { type: "text" as const, text: turn.assistant as string } };
      }
    } finally {
      if (stream) stream.destroy();
      else closeSync(fd);
    }
  }

  record(id: string, entry: object, exclusive = false) {
    if (typeof id !== "string" || !/^[\w-]+$/.test(id) || !this.present()) throw new Error("invalid thread ID");
    const file = join(this.dir, id + ".jsonl");
    if (exclusive) {
      const line = JSON.stringify({ ...entry, owner: transcriptOwner(this.backend, this.dir, id) }) + "\n";
      if (!publishOnce(file, line)) throw new Error("existing session transcript");
      return;
    }
    const fd = openSync(file, constants.O_RDWR | constants.O_APPEND |
      constants.O_CREAT | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
    try {
      const info = fstatSync(fd);
      if (!info.isFile() || info.nlink !== 1 || (info.size && !matchesTranscript(fd, this.backend, this.dir, id, this.cwd)))
        throw new Error("invalid session transcript");
      writeFileSync(fd, startLine(fd, info.size, JSON.stringify(entry) + "\n"));
    } finally { closeSync(fd); }
  }
}
