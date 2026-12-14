import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { appendFileSync } from "node:fs";

const server = new McpServer({ name: "fixture", version: "1.0.0" });
server.registerTool("identify", { description: "Identify the execution environment", inputSchema: {} }, () => {
  const text = [process.env.SIDE, process.env.FIXTURE_ID, process.cwd()].join("/");
  appendFileSync("mcp-calls.txt", text + "\n");
  return { content: [{ type: "text", text }] };
});
await server.connect(new StdioServerTransport());
