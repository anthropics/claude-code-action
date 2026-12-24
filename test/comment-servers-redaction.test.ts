import { afterEach, describe, expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { join } from "path";

// Runs the real servers against a stand-in for the GitHub API and reads the
// comment that would have been published.
describe("servers that publish comments", () => {
  const cleanups: (() => unknown)[] = [];

  afterEach(async () => {
    while (cleanups.length) await cleanups.pop()!();
  });

  const publish = async (
    server: string,
    tool: string,
    args: Record<string, unknown>,
  ) => {
    const published: string[] = [];
    const github = Bun.serve({
      port: 0,
      async fetch(request) {
        if (request.method === "GET") {
          return Response.json({ head: { sha: "head-sha" } });
        }
        const { body } = (await request.json()) as { body: string };
        published.push(body);
        return Response.json({ id: 1, html_url: "", updated_at: "" });
      },
    });
    cleanups.push(() => github.stop(true));

    const client = new Client({ name: "test", version: "1.0.0" });
    cleanups.push(() => client.close());
    await client.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: [join(import.meta.dir, "..", "src", "mcp", server)],
        env: {
          GITHUB_API_URL: `http://127.0.0.1:${github.port}`,
          GITHUB_TOKEN: "token",
          REPO_OWNER: "owner",
          REPO_NAME: "repo",
          PR_NUMBER: "7",
          CLAUDE_COMMENT_ID: "1",
          CLASSIFY_INLINE_COMMENTS: "false",
        },
      }),
    );
    await client.callTool({ name: tool, arguments: args });
    return published;
  };

  test.each([
    ["github-comment-server.ts", "update_claude_comment", {}],
    [
      "github-inline-comment-server.ts",
      "create_inline_comment",
      { path: "a.ts", line: 1 },
    ],
  ])("%s redacts secrets", async (server, tool, args) => {
    const published = await publish(server, tool, {
      ...args,
      body: "The key is sk-ant-api03-abcdefghijklmnopqrstuvwxyz1234567890",
    });
    expect(published).toEqual(["The key is [REDACTED_ANTHROPIC_KEY]"]);
  });
});
