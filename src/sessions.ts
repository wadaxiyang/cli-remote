import { createHash } from "node:crypto";
import { appendFileSync, createReadStream, lstatSync, readdirSync, readFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { join } from "node:path";
import type { WorkerMode } from "./worker-acp/permissions";
import { shortTitle } from "./history";
import { atomicWrite } from "./distribution/files";
import { workspaceState } from "./platform";

type Metadata = { title?: string; instructionHash?: string; clientPromptHash?: string; mode?: WorkerMode };

// Only a thread created in this workspace can be resumed. The remote
// thread is authoritative; never import arbitrary IDs from the server list.
export class Sessions {
  readonly dir: string;
  constructor(backend: "codex" | "grok" | "dsh", readonly host: string, readonly cwd: string, machine?: string, state?: string) {
    this.dir = workspaceState(backend, host, cwd, machine, state);
  }

  ids() {
    return readdirSync(this.dir).filter(name => /^[\w-]+\.jsonl$/.test(name)).map(name => name.slice(0, -6));
  }

  owns(id: string) {
    return typeof id === "string" && /^[\w-]+$/.test(id) && lstatSync(join(this.dir, id + ".jsonl"), { throwIfNoEntry: false })?.isFile() === true;
  }

  metadata(id: string): Metadata {
    if (!this.owns(id)) return {};
    try { return JSON.parse(readFileSync(join(this.dir, "meta", id + ".json"), "utf8")); }
    catch { return {}; }
  }

  // Keep only a fingerprint on the worker. Opening history alone must never
  // mark a new set of instructions as delivered to the model.
  promptChange(id: string, text: string | undefined) {
    if (!text) return;
    const hash = createHash("sha256").update(text).digest("hex");
    if (hash !== this.metadata(id).clientPromptHash) return { hash, text };
  }

  saveMetadata(id: string, changes: Pick<Metadata, "mode" | "clientPromptHash">) {
    if (!this.owns(id)) throw new Error("unknown session");
    atomicWrite(join(this.dir, "meta", id + ".json"), JSON.stringify({ ...this.metadata(id), ...changes }));
  }

  finish(id: string, user: string, assistant: string | undefined, hash?: string | null, clientPromptHash?: string) {
    if (!this.owns(id)) throw new Error("unknown session");
    const meta = this.metadata(id);
    if (!meta.title) meta.title = shortTitle(user);
    if (hash !== undefined) meta.instructionHash = hash ?? undefined;
    if (clientPromptHash) meta.clientPromptHash = clientPromptHash;
    // DSH resumes without history. Keep visible text only. Grok replays its own transcript.
    this.record(id, { updatedAt: new Date().toISOString(), ...(assistant !== undefined && { user, assistant }) });
    atomicWrite(join(this.dir, "meta", id + ".json"), JSON.stringify(meta));
  }

  async *history(id: string) {
    if (!this.owns(id)) return;
    const reader = createInterface({ input: createReadStream(join(this.dir, id + ".jsonl")), crlfDelay: Infinity });
    for await (const line of reader) {
      try {
        const turn = JSON.parse(line);
        if (typeof turn.user === "string" && turn.user) yield { sessionUpdate: "user_message_chunk" as const, content: { type: "text" as const, text: turn.user as string } };
        if (typeof turn.assistant === "string" && turn.assistant) yield { sessionUpdate: "agent_message_chunk" as const, content: { type: "text" as const, text: turn.assistant as string } };
      } catch { /* incomplete append */ }
    }
  }

  record(id: string, entry: object) {
    if (typeof id !== "string" || !/^[\w-]+$/.test(id)) throw new Error("invalid thread ID");
    appendFileSync(join(this.dir, id + ".jsonl"), JSON.stringify(entry) + "\n", { mode: 0o600 });
  }
}
