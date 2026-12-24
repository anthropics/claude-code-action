import { expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import path from "node:path";

test("workflow details distinguish queued jobs from running steps across pages", async () => {
  const jobs = [
    { id: 1, name: "Build", status: "queued", conclusion: null },
    {
      id: 2,
      name: "Test",
      status: "in_progress",
      conclusion: null,
      steps: [
        {
          number: 1,
          name: "Install",
          status: "completed",
          conclusion: "success",
        },
        { number: 2, name: "Test", status: "in_progress", conclusion: null },
        { number: 3, name: "Upload", status: "queued", conclusion: null },
      ],
    },
    {
      id: 3,
      name: "Lint",
      status: "completed",
      conclusion: "failure",
      steps: [
        {
          number: 1,
          name: "Check",
          status: "completed",
          conclusion: "failure",
        },
      ],
    },
  ];
  const api = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      const url = new URL(req.url);
      if (url.pathname !== "/repos/test/repo/actions/runs/42/jobs") {
        return new Response(null, { status: 404 });
      }
      const secondPage = url.searchParams.get("page") === "2";
      return Response.json(
        { total_count: 3, jobs: secondPage ? jobs.slice(1) : jobs.slice(0, 1) },
        {
          headers: secondPage
            ? {}
            : { link: `<${url.origin}${url.pathname}?page=2>; rel="next"` },
        },
      );
    },
  });
  const client = new Client({ name: "test", version: "1.0.0" });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [
      path.resolve(import.meta.dir, "../src/mcp/github-actions-server.ts"),
    ],
    env: {
      GITHUB_API_URL: api.url.origin,
      REPO_OWNER: "test",
      REPO_NAME: "repo",
      PR_NUMBER: "1",
      GITHUB_TOKEN: "test",
    },
    stderr: "ignore",
  });
  try {
    await client.connect(transport);
    const response = await client.callTool({
      name: "get_workflow_run_details",
      arguments: { run_id: 42 },
    });
    expect(response.isError).toBeFalsy();
    const [block] = response.content as { type: string; text: string }[];
    expect(block?.type).toBe("text");
    const result = JSON.parse(block!.text);
    expect(result.jobs).toEqual([
      {
        id: 1,
        name: "Build",
        status: "queued",
        conclusion: null,
        failed_steps: [],
      },
      {
        id: 2,
        name: "Test",
        status: "in_progress",
        conclusion: null,
        current_step: { number: 2, name: "Test" },
        failed_steps: [],
      },
      {
        id: 3,
        name: "Lint",
        status: "completed",
        conclusion: "failure",
        failed_steps: [{ number: 1, name: "Check" }],
      },
    ]);
  } finally {
    await client.close();
    api.stop(true);
  }
});
