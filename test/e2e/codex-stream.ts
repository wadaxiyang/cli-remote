// Loopback-only Responses stream for the official App Server.
export function codexStream(model: string, item: object, id: string) {
  const response = { id: "resp_" + id, model, status: "completed", output: [item] };
  const events = [
    { type: "response.created", response: { ...response, status: "in_progress", output: [] } },
    { type: "response.output_item.added", output_index: 0, item },
    { type: "response.output_item.done", output_index: 0, item },
    { type: "response.completed", response },
  ];
  return new Response(events.map(e => "event: " + e.type + "\ndata: " + JSON.stringify(e) + "\n\n").join(""), {
    headers: { "Content-Type": "text/event-stream" },
  });
}

// Never synchronize the external plugin catalog in a local model fixture.
// It can add thousands of unrelated files during a resource measurement.
export function codexConfig(port: number | undefined) {
  if (!port) throw Error("missing local model port");
  return `model="gpt-5.4"
model_provider="mock"
check_for_update_on_startup=false
features.plugins=false
features.remote_plugin=false
[model_providers.mock]
name="mock"
base_url="http://127.0.0.1:${port}/v1"
wire_api="responses"
`;
}
