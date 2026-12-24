import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";

// These run the real servers against a stand-in for the GitHub API and read
// what they would have sent.
const cleanups: (() => unknown)[] = [];

afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

async function call(
  server: string,
  tool: string,
  args: Record<string, unknown>,
  env: Record<string, string>,
) {
  const sent: any[] = [];
  const sha = "sha";
  const github = Bun.serve({
    port: 0,
    async fetch(request) {
      if (request.method !== "GET") sent.push(await request.json());
      // Holds what each of the servers reads from an answer
      return Response.json({
        sha,
        head: { sha },
        object: { sha },
        tree: { sha },
        author: {},
      });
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
        ...env,
      },
    }),
  );
  const { error } = await client.callTool({ name: tool, arguments: args });
  return { sent, error };
}

describe("servers that publish comments", () => {
  test.each([
    ["github-comment-server.ts", "update_claude_comment", {}],
    [
      "github-inline-comment-server.ts",
      "create_inline_comment",
      { path: "a.ts", line: 1 },
    ],
  ])("%s redacts secrets", async (server, tool, args) => {
    const body = "The key is sk-ant-api03-abcdefghijklmnopqrstuvwxyz1234567890";
    const { sent } = await call(
      server,
      tool,
      { ...args, body },
      {
        PR_NUMBER: "7",
        CLAUDE_COMMENT_ID: "1",
        CLASSIFY_INLINE_COMMENTS: "false",
      },
    );
    expect(sent.map((comment) => comment.body)).toEqual([
      "The key is [REDACTED_ANTHROPIC_KEY]",
    ]);
  });
});

describe("github-file-ops-server.ts", () => {
  let env: Record<string, string>;

  beforeEach(async () => {
    const dir = await mkdtemp(join(tmpdir(), "file-ops-server-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const repo = join(dir, "repo");
    env = { REPO_DIR: repo, BRANCH_NAME: "branch" };
    await mkdir(join(repo, ".git"), { recursive: true });
    await mkdir(join(repo, ".claude-pr"));
    await writeFile(join(dir, "outside.txt"), "outside");
    await writeFile(join(repo, "file.txt"), "text");
    await writeFile(join(repo, ".git", "config"), "token");
    await writeFile(join(repo, ".claude-pr", "CLAUDE.md"), "copy");
    await symlink(join(dir, "outside.txt"), join(repo, "link.txt"));
  });

  test("commits a file", async () => {
    const { sent, error } = await call(
      "github-file-ops-server.ts",
      "commit_files",
      { files: ["file.txt"], message: "Add it" },
      env,
    );
    expect(error).toBeUndefined();
    expect(sent[0].tree).toEqual([
      { path: "file.txt", mode: "100644", type: "blob", content: "text" },
    ]);
  });

  test.each([
    ["commit_files", "../outside.txt", "outside the repository root"],
    ["commit_files", "link.txt", "outside the repository root"],
    ["commit_files", ".git/config", "git's own files"],
    ["commit_files", ".claude-pr/CLAUDE.md", "copies for reading"],
    ["delete_files", "../outside.txt", "outside the repository root"],
    ["delete_files", "link.txt", "outside the repository root"],
    ["delete_files", ".git/config", "git's own files"],
  ])("%s refuses %s", async (tool, path, reason) => {
    const { sent, error } = await call(
      "github-file-ops-server.ts",
      tool,
      { files: [path], paths: [path], message: "Change it" },
      env,
    );
    expect(error).toContain(reason);
    expect(sent).toEqual([]);
  });
});
