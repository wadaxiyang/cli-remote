import { TeamPanel } from "./client/team";
import type { PluginClientContext } from "@getpaseo/plugin/client";
import { ConnectionSettings } from "./client/connection-settings";
import { Sidebar, Preflight } from "./client/overview";
import { Overview, Dashboard, AgentConnection, RetryFooter } from "./client/dashboard";
import { titles } from "./client/locale";

export default function contribute(client: PluginClientContext) {
  const icon = "Server";
  const settings = titles.message("settings");
  const dashboard = titles.message("dashboard");
  const agent = titles.message("agent");
  client.addSidebarHeaderItem({ id: "remote", title: "cli-remote", Component: Sidebar });
  client.addScreen({ id: "overview", title: titles.message("overview"), Component: Overview });
  client.addChatFooterItem({ id: "retry", Component: RetryFooter });
  client.addComposerItem({ id: "preflight", Component: Preflight });
  client.addCommandCenterItem({
    id: "open-overview", title: titles.message("overview"), icon, context: "global",
    onSelect: ({ openScreen }) => openScreen({ screenId: "overview" }),
  });
  client.addSettingsScreen({ id: "connection", title: "cli-remote", icon, Component: ConnectionSettings });
  client.addWorkspacePanel({ id: "dashboard", title: dashboard, icon, Component: Dashboard, locations: ["workspace", "explorer"] });
  const team = titles.message("team");
  client.addWorkspacePanel({ id: "team", title: team, icon, Component: TeamPanel, locations: ["workspace", "explorer"] });
  client.addCommandCenterItem({
    id: "open-team", title: team, icon, context: "workspace",
    onSelect({ workspaceLayout }) { workspaceLayout.open({ panelId: "team" }); },
  });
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
