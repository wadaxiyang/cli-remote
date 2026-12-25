import { expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { faultTransport, until } from "./transport";

test("a Claude helper cannot consume the disconnect intended for the worker channel", async () => {
  const root = mkdtempSync(join(tmpdir(), "cli-remote-link-"));
  const link = faultTransport(root, "/bin/sh -c 'exec cat'");
  const cut = join(root, "cut");
  writeFileSync(join(root, "project-only"), "");
  const roles = join(root, "ssh-roles");
  mkdirSync(roles);
  const active = () => readdirSync(roles).map(name => name.replace(/^\d+\./, "")).sort();
  const cleanups: (() => Promise<void>)[] = [];
  async function attach(worker?: { id: string }) {
    const child = spawn(link.wrapper, ["cli-remoted attach"], {
      cwd: root, env: { HOME: root, PATH: "/usr/bin:/bin" },
    });
    const exited = once(child, "close");
    cleanups.push(async () => { child.stdin.end(); await exited; });
    const hello = JSON.stringify({ type: "hello", worker }) + "\n";
    let reply = "";
    child.stdout.on("data", chunk => { reply += chunk; });
    child.stdin.write(hello.slice(0, 4));
    child.stdin.write(hello.slice(4) + "ready\n");
    await until("echo", () => reply === hello + "ready\n");
    return { child, exited };
  }
  try {
    const helper = await attach();
    expect(active()).toEqual(["helper"]);
    // Keep only the helper polling for several 15 ms ticks. Even if a
    // project connection is late, the pending fault belongs to it alone.
    writeFileSync(cut, "");
    await Bun.sleep(120);
    expect(existsSync(cut)).toBeTrue();
    expect(helper.child.exitCode).toBeNull();
    rmSync(cut);
    const project = await attach({ id: "worker" });
    expect(active()).toEqual(["helper", "worker"]);
    await link.cut();
    await project.exited;
    expect(project.child.exitCode).toBe(255);
    expect(existsSync(cut)).toBeFalse();
    expect(helper.child.exitCode).toBeNull();
    expect(active()).toEqual(["helper"]);
    helper.child.stdin.end();
    await helper.exited;
    expect(active()).toEqual([]);
  } finally {
    try { await Promise.all(cleanups.map(close => close())); }
    finally { rmSync(root, { recursive: true, force: true }); }
  }
});
