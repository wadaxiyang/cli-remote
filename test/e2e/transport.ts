import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { quote } from "../../src/wire";

export async function until(label: string, check: () => boolean | Promise<boolean>, ms = 5000) {
  const end = performance.now() + ms;
  while (!await check()) {
    if (performance.now() >= end) throw Error("timeout: " + label);
    await Bun.sleep(20);
  }
}

// One controller per worker. PIDs are observations only, never signal targets.
export function faultTransport(dir: string, ssh: string) {
  const wrapper = join(dir, "transport");
  writeFileSync(wrapper, `#!/bin/sh
exec ${quote(process.execPath)} --no-env-file ${quote(join(import.meta.dir, "fault-transport.ts"))} ${quote(dir)} ${ssh} "$@"
`, { mode: 0o700 });
  async function cut(pid?: number) {
    const file = join(dir, pid ? "cut." + pid : "cut");
    writeFileSync(file, "");
    await until("SSH cut", () => !existsSync(file));
  }
  return {
    wrapper,
    cut,
    pid: () => Number(readFileSync(join(dir, "attach.pid"), "utf8")),
    async whileOffline<T>(action: () => Promise<T>) {
      const offline = join(dir, "offline");
      writeFileSync(offline, "");
      try {
        await cut();
        return await action();
      } finally { rmSync(offline, { force: true }); }
    },
  };
}
