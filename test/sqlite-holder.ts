import { expect } from "bun:test";

// Hold a real reservation in a disposable child. Never signal a PID read
// from a file. Keep the child bounded even if the parent dies early.
export async function interruptWriter(root: string, lock: string, check: () => void | Promise<void>) {
  const holder = Bun.spawn([process.execPath, "--no-env-file", "-e", `
    import { Database } from "bun:sqlite";
    const db = new Database(process.env.LOCK);
    db.exec("BEGIN IMMEDIATE");
    console.log("ready");
    setTimeout(() => db.close(), 4000);
  `], { cwd: root, env: { HOME: root, LOCK: lock }, stdio: ["ignore", "pipe", "ignore"] });
  try {
    const { value } = await holder.stdout.getReader().read();
    expect(new TextDecoder().decode(value).trim()).toBe("ready");
    await check();
    expect(holder.exitCode).toBeNull();
  } finally {
    holder.kill("SIGKILL");
    await holder.exited;
  }
  expect(holder.signalCode).toBe("SIGKILL");
}
