import { expect } from "bun:test";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { workspaceId } from "../../src/platform";

export function historyFixture(center: string, worker: string, host: string, cwd: string) {
  const dir = join(center, ".cli-remote/history-web/auto");
  const config = join(worker, ".config/cli-remote");
  const paseo = join(worker, ".paseo/projects");
  for (const path of [dir, config, paseo]) mkdirSync(path, { recursive: true, mode: 0o700 });
  writeFileSync(join(config, "machine.json"), JSON.stringify({ role: "worker", host, lazy: true }));
  const view = { projectId: "repo", project: "Project", workspaceId: "test-workspace", workspace: "topic" };
  writeFileSync(join(paseo, "workspaces.json"), JSON.stringify([{ ...view, cwd, title: "topic", secret: "private" }]));
  writeFileSync(join(paseo, "projects.json"), JSON.stringify([{ projectId: "repo", displayName: "Project" }]));
  const rows = () => readdirSync(dir).filter(name => name.endsWith(".json")).map(name =>
    JSON.parse(readFileSync(join(dir, name), "utf8")));
  return {
    empty() { expect(rows()).toEqual([]); },
    check(backend: string, id: string, count: number) {
      const node = (path: string) => readFileSync(join(path, ".config/cli-remote/node-id"), "utf8").trim();
      const match = rows().filter(row => row.id === id);
      expect(match.length).toBeGreaterThanOrEqual(count);
      for (const row of match) expect(row).toEqual({
        center: node(center), worker: node(worker), backend, cwd, id, view,
        runtime: backend === "cc" ? expect.stringMatching(/^[a-f0-9]{64}$/) : "-",
        scope: workspaceId(host, node(worker), cwd, node(center)), updated: expect.any(Number),
      });
    },
  };
}
