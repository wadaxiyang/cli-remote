import { expect, test } from "bun:test";
import { existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Sessions } from "../src/sessions";

function setup() {
  const home = mkdtempSync(join(tmpdir(), "cr-owner-"));
  const config = join(home, ".config/cli-remote"), state = join(home, "state");
  const project = join(home, "project"), worker = crypto.randomUUID();
  mkdirSync(config, { recursive: true });
  mkdirSync(project);
  writeFileSync(join(config, "node-id"), worker);
  const s = new Sessions("codex", "primary", project, worker, state);
  s.record("thread", { id: "thread" });
  const path = join(s.dir, ".recovery-key");
  const root = join(import.meta.dir, "..");
  const options = { cwd: project, env: { HOME: home, TMPDIR: home, XDG_STATE_HOME: state, PATH: process.env.PATH } };
  const args = [process.execPath, "--no-env-file", "-e", `
    import { recoveryOwner } from ${JSON.stringify(join(root, "src/codex/recovery.ts"))};
    try {
      const a = recoveryOwner("primary", "thread", true);
      if (a && a === recoveryOwner("primary", "thread", false)) console.log("consistent");
    } catch (e) { console.log(e.code ?? "denied"); }
  `];
  return { home, path, args, options, close: () => rmSync(home, { recursive: true, force: true }) };
}

test("an interrupted first Codex owner write leaves a retryable project", () => {
  const lab = setup();
  try {
    const owner = Bun.spawnSync(["/bin/bash", "-c", 'trap "" XFSZ; ulimit -f 0 || exit 1; exec "$@"', "owner", ...lab.args], lab.options);
    expect(owner.stdout.toString().trim()).toBe("EFBIG");
    expect(existsSync(lab.path)).toBeFalse();
    expect(readdirSync(join(lab.path, "..")).some(x => x.startsWith(".recovery-key."))).toBeFalse();
    expect(Bun.spawnSync(lab.args, lab.options).stdout.toString().trim()).toBe("consistent");
  } finally { lab.close(); }
});

test("Codex recovery rejects a linked owner file without logging its contents", () => {
  const lab = setup();
  try {
    expect(Bun.spawnSync(lab.args, lab.options).stdout.toString().trim()).toBe("consistent");
    linkSync(lab.path, join(lab.home, "second"));
    const owner = Bun.spawnSync(lab.args, lab.options);
    expect(owner.stdout.toString().trim()).toBe("denied");
    expect(owner.stderr.byteLength).toBe(0);
  } finally { lab.close(); }
});

test("concurrent first opens see complete worker, project and recovery markers", () => {
  const result = Bun.spawnSync([process.execPath, "--no-env-file", join(import.meta.dir, "../scripts/reliability-state.ts")], {
    env: { PATH: process.env.PATH, SOAK_ROUNDS: "20", SOAK_WORKERS: "6" },
  });
  expect(result.exitCode).toBe(0);
  expect(JSON.parse(result.stdout.toString())).toMatchObject({ attempts: 120, rejected: 0 });
});
