import { readdirSync } from "fs";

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

const MCP_TOOL = "mcp__github_ci__get_ci_status";

// How Claude Code got its MCP config, and how many config files there are now
function logConfig() {
  const command =
    process.platform === "win32"
      ? [
          "powershell",
          "-NoProfile",
          "-Command",
          "Get-CimInstance Win32_Process | ForEach-Object CommandLine",
        ]
      : ["ps", "-axww", "-o", "args"];
  const args = Bun.spawnSync(command).stdout.toString();
  if (/--mcp-config[= ]"?[^\s"{]*claude-mcp-config-/.test(args))
    console.log("config as: file");
  if (/--mcp-config[= ]"?\{/.test(args)) console.log("config as: argument");
  const files = readdirSync(process.env.RUNNER_TEMP!).filter((name) =>
    name.startsWith("claude-mcp-config-"),
  );
  console.log("config files now:", files.length);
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
    const names = (body.tools ?? []).map((t: any) => t.name);
    if (!names.includes("Bash"))
      return stream({ type: "text", text: "done" }, body.model);
    logConfig();
    for (const r of results)
      if (r.tool_use_id === "toolu_1")
        console.log("command result:", !!r.is_error, JSON.stringify(r.content));
      else {
        const ok =
          !r.is_error && JSON.stringify(r.content).includes("total_runs");
        console.log("get_ci_status:", ok ? "ok" : "failed");
      }
    console.log(
      "MCP tools:",
      names.filter((n: string) => n.startsWith("mcp__")),
    );
    if (results.length === 1)
      return stream(
        { type: "tool_use", id: "toolu_2", name: MCP_TOOL, input: {} },
        body.model,
      );
    if (results.length > 1)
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
