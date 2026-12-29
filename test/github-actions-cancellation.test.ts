import { expect, test } from "bun:test";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

for (const tool of [
  { name: "get_ci_status", arguments: {} },
  { name: "get_workflow_run_details", arguments: { run_id: 1 } },
]) {
  test(`cancelling ${tool.name} aborts an in-flight page`, async () => {
    const controller = new AbortController();
    const aborted = Promise.withResolvers<void>();
    const api = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(request) {
        const url = new URL(request.url);
        if (url.pathname.endsWith("/pulls/1")) {
          return Response.json({ head: { sha: "abc" } });
        }
        if (!url.searchParams.has("page")) {
          url.searchParams.set("page", "2");
          const key = url.pathname.endsWith("/jobs") ? "jobs" : "workflow_runs";
          return Response.json(
            { total_count: 2, [key]: [{ id: 1 }] },
            { headers: { Link: `<${url}>; rel="next"` } },
          );
        }

        // Cancel only once Octokit has followed the link and is waiting for page 2.
        request.signal.addEventListener("abort", () => aborted.resolve());
        controller.abort();
        return aborted.promise.then(() => new Response());
      },
    });

    const client = new Client({ name: "test", version: "1" });
    try {
      await client.connect(
        new StdioClientTransport({
          command: process.execPath,
          args: [join(import.meta.dir, "../src/mcp/github-actions-server.ts")],
          stderr: "pipe",
          env: {
            GITHUB_API_URL: api.url.origin,
            GITHUB_TOKEN: "test",
            REPO_OWNER: "owner",
            REPO_NAME: "repo",
            PR_NUMBER: "1",
          },
        }),
      );
      const call = client.callTool(tool, undefined, {
        signal: controller.signal,
      });
      await expect(call).rejects.toThrow();
      await Promise.race([
        aborted.promise,
        Bun.sleep(1200).then(() => {
          throw new Error("GitHub request was not aborted");
        }),
      ]);
    } finally {
      aborted.resolve();
      api.stop(true);
      await client.close();
    }
  });
}
