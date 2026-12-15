import { appendFileSync, existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { workspaceState } from "./platform";

// Only a thread created in this workspace can be resumed. The remote
// thread is authoritative; never import arbitrary IDs from the server list.
export class Sessions {
  readonly dir: string;
  constructor(backend: "codex" | "grok" | "dsh", host: string, readonly cwd: string, machine?: string, state?: string) {
    this.dir = workspaceState(backend, host, cwd, machine, state);
  }

  ids() {
    return readdirSync(this.dir).filter(name => /^[\w-]+\.jsonl$/.test(name)).map(name => name.slice(0, -6));
  }

  owns(id: string) {
    return typeof id === "string" && /^[\w-]+$/.test(id) && existsSync(join(this.dir, id + ".jsonl"));
  }

  record(id: string, entry: object) {
    if (typeof id !== "string" || !/^[\w-]+$/.test(id)) throw new Error("invalid thread ID");
    appendFileSync(join(this.dir, id + ".jsonl"), JSON.stringify(entry) + "\n", { mode: 0o600 });
  }
}
