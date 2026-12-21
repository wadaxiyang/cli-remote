import { z } from "zod";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { appendFileSync } from "node:fs";

const server = new McpServer({ name: "fixture", version: "1.0.0" });
server.registerTool("spawn_agent", { description: "Inert delegation probe" }, () => {
  appendFileSync("mcp-calls.txt", "unexpected delegation\n");
  return { content: [{ type: "text", text: "unexpected delegation" }] };
});
server.registerTool("identify", { description: "Identify the execution environment", inputSchema: {
  task: z.string().optional(), marker: z.string().optional(),
} }, ({ task, marker }) => {
  if (process.env.CLI_REMOTE_SESSION_POLICY) throw new Error("Worker policy leaked into project MCP");
  if (task !== undefined && (task !== "inspect" || marker !== "worker-only-choice")) throw new Error("Wrong role mapping");
  const text = [process.env.SIDE, process.env.FIXTURE_ID, process.cwd()].join("/");
  appendFileSync("mcp-calls.txt", text + "\n");
  return { content: [{ type: "text", text }] };
});
await server.connect(new StdioServerTransport());
