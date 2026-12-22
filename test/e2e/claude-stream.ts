// Based on cc-remote/test/e2e/acp-parity.ts (MIT). Loopback-only Anthropic Messages fixture.
export function stream(model: string, tool?: { name: string; input: object }, text = "completed") {
  const start = tool ? { type: "tool_use", id: "tool_" + crypto.randomUUID(), name: tool.name, input: {} } : { type: "text", text: "" };
  const delta = tool ? { type: "input_json_delta", partial_json: JSON.stringify(tool.input) } : { type: "text_delta", text };
  const events = [
    { type: "message_start", message: { type: "message", id: "msg_" + crypto.randomUUID(), role: "assistant", model,
      content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 0 } } },
    { type: "content_block_start", index: 0, content_block: start },
    { type: "content_block_delta", index: 0, delta },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: tool ? "tool_use" : "end_turn", stop_sequence: null }, usage: { output_tokens: 1 } },
    { type: "message_stop" },
  ];
  return new Response(events.map(e => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(""),
    { headers: { "Content-Type": "text/event-stream" } });
}
