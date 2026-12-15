import type { PluginClientContext } from "@getpaseo/plugin/client";
import { ConnectionSettings } from "./client/connection-settings";
import { Dashboard, AgentConnection } from "./client/dashboard";
import { titles } from "./client/locale";

export default function contribute(client: PluginClientContext) {
  const icon = "Server";
  const settings = titles.message("settings");
  const dashboard = titles.message("dashboard");
  const agent = titles.message("agent");
  client.addSettingsScreen({ id: "connection", title: "cli-remote", icon, Component: ConnectionSettings });
  client.addWorkspacePanel({ id: "dashboard", title: dashboard, icon, Component: Dashboard, locations: ["workspace", "explorer"] });
  client.addAgentPanel({ id: "connection-status", title: agent, icon, Component: AgentConnection, locations: ["workspace", "explorer"] });
  client.addCommandCenterItem({
    id: "open-settings", title: settings, icon,
    keywords: ["codex", "claude", "grok", "dsh", "deepseek", "remote", "ssh", "host"],
    context: "global", onSelect: ({ openSettings }) => openSettings("connection"),
  });
  client.addCommandCenterItem({
    id: "open-dashboard", title: dashboard, icon, context: "workspace",
    onSelect({ workspaceLayout }) { workspaceLayout.open({ panelId: "dashboard" }); },
  });
  client.addCommandCenterItem({
    id: "open-session", title: agent, icon, context: "agent",
    onSelect({ workspaceLayout, agent }) {
      workspaceLayout.open({ panelId: "connection-status", params: { agentId: agent.id } });
    },
  });
  return () => {};
}
