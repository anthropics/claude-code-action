// Temporary: stands in for the model on runners where this repository doesn't run Claude.
// It asks for one shell command, then ends the turn.
type Block =
  | { type: "text"; text: string }
  | { type: "tool_use"; id: string; name: string; input: object };

function stream(block: Block, model: string) {
  const events: string[] = [];
  const add = (type: string, data: object = {}) =>
    events.push(
      `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`,
    );
  add("message_start", {
    message: {
      id: "msg_1",
      type: "message",
      role: "assistant",
      model,
      content: [],
      stop_reason: null,
      stop_sequence: null,
      usage: { input_tokens: 1, output_tokens: 1 },
    },
  });
  if (block.type === "text") {
    add("content_block_start", {
      index: 0,
      content_block: { type: "text", text: "" },
    });
    add("content_block_delta", {
      index: 0,
      delta: { type: "text_delta", text: block.text },
    });
  } else {
    add("content_block_start", {
      index: 0,
      content_block: { ...block, input: {} },
    });
    add("content_block_delta", {
      index: 0,
      delta: {
        type: "input_json_delta",
        partial_json: JSON.stringify(block.input),
      },
    });
  }
  add("content_block_stop", { index: 0 });
  add("message_delta", {
    delta: {
      stop_reason: block.type === "text" ? "end_turn" : "tool_use",
      stop_sequence: null,
    },
    usage: { output_tokens: 1 },
  });
  add("message_stop");
  return new Response(events.join(""), {
    headers: { "content-type": "text/event-stream" },
  });
}

Bun.serve({
  port: 8787,
  hostname: "127.0.0.1",
  async fetch(request) {
    if (!new URL(request.url).pathname.endsWith("/v1/messages"))
      return Response.json({});
    const body = (await request.json()) as any;
    const results = body.messages
      .flatMap((m: any) => (Array.isArray(m.content) ? m.content : []))
      .filter((c: any) => c.type === "tool_result");
    for (const r of results)
      console.log("command result:", !!r.is_error, JSON.stringify(r.content));
    const canRun = (body.tools ?? []).some((t: any) => t.name === "Bash");
    if (!canRun || results.length > 0)
      return stream({ type: "text", text: "done" }, body.model);
    return stream(
      {
        type: "tool_use",
        id: "toolu_1",
        name: "Bash",
        input: { command: process.env.COMMAND, description: "Commit and push" },
      },
      body.model,
    );
  },
});
