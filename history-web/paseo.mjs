// Optional, executed via stdin by the worker's existing Paseo Node installation.
import { readFileSync, readdirSync, realpathSync, lstatSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
const root = join(homedir(), ".paseo");
function json(file) {
  try {
    const st = lstatSync(file);
    if (st.isFile() && st.size < 8 * 1024 * 1024 && realpathSync(file) === file)
      return JSON.parse(readFileSync(file, "utf8"));
  } catch {}
}
const projects = json(join(root, "projects/projects.json"));
const spaces = json(join(root, "projects/workspaces.json"));
if (!Array.isArray(projects) || !Array.isArray(spaces)) process.exit(2);
for (const dir of readdirSync(join(root, "agents"), { withFileTypes: true })) {
  if (!dir.isDirectory()) continue;
  const base = join(root, "agents", dir.name);
  for (const name of readdirSync(base)) {
    if (!name.endsWith(".json")) continue;
    const agent = json(join(base, name));
    const backend = /^cli-remote-(cc|codex|grok|dsh)$/.exec(agent?.provider)?.[1];
    const handle = agent?.persistence?.metadata?.pluginProviderPersistence;
    if (!backend || handle?.version !== 1 || !handle.data?.sessionId) continue;
    const space = spaces.find((w) => w.workspaceId === agent.workspaceId);
    if (!space || space.cwd !== agent.cwd) continue;
    const project = projects.find((p) => p.projectId === space.projectId);
    if (!project) continue;
    console.log(
      "paseo\t" +
        JSON.stringify({
          backend,
          id: handle.data.sessionId,
          cwd: space.cwd,
          project: project.customName || project.displayName,
          projectId: project.projectId,
          workspace: space.title || space.displayName || space.branch,
          workspaceId: space.workspaceId,
          title: agent.title,
          model: agent.runtimeInfo?.model,
        }),
    );
  }
}
