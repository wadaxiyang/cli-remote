import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readdirSync, realpathSync, statSync } from "node:fs";
import { hostname } from "node:os";
import { isAbsolute, join } from "node:path";
import { home } from "../platform";

// Only a thread created in this workspace can be resumed. The remote Codex
// thread is authoritative; never import arbitrary IDs from the server list.
export class Sessions {
  private readonly dir: string;
  constructor(host: string, readonly cwd: string, machine = hostname(),
    state = process.env.XDG_STATE_HOME || join(home, ".local/state")) {
    if (!isAbsolute(cwd) || !statSync(cwd).isDirectory()) throw new Error("invalid project directory");
    const scope = createHash("sha256").update(JSON.stringify([host, machine, realpathSync(cwd)])).digest("hex");
    this.dir = join(state, "cli-remote", "codex", scope);
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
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
