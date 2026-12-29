import { describe, expect, it, beforeAll, afterAll } from "bun:test";
import { validatePathWithinRepo } from "../src/mcp/path-validation";
import { resolve } from "path";
import { mkdir, writeFile, symlink, rm, realpath } from "fs/promises";
import { tmpdir } from "os";

type TreeEntry = {
  path: string;
  mode: string;
  type: string;
  sha: string | null;
};

async function callMcpServerTools(
  repoDir: string,
  githubApiUrl: string,
  toolCalls: Array<{ name: string; arguments: Record<string, unknown> }>,
): Promise<Array<Record<string, unknown>>> {
  const proc = Bun.spawn(["bun", "run", "src/mcp/github-file-ops-server.ts"], {
    cwd: resolve(import.meta.dir, ".."),
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
    env: {
      ...process.env,
      REPO_OWNER: "test-owner",
      REPO_NAME: "test-repo",
      BRANCH_NAME: "main",
      REPO_DIR: repoDir,
      GITHUB_TOKEN: "test-token",
      GITHUB_API_URL: githubApiUrl,
    },
  });

  const reader = proc.stdout.getReader();
  const decoder = new TextDecoder();
  let buffer = "";

  const readJsonRpcMessage = async (
    expectedId: number,
  ): Promise<Record<string, unknown>> => {
    while (true) {
      let newlineIdx = buffer.indexOf("\n");
      while (newlineIdx !== -1) {
        const line = buffer.slice(0, newlineIdx).trim();
        buffer = buffer.slice(newlineIdx + 1);
        if (line.startsWith("{")) {
          const parsed = JSON.parse(line) as Record<string, unknown>;
          if (parsed.id === expectedId) {
            return parsed;
          }
        }
        newlineIdx = buffer.indexOf("\n");
      }
      const { value, done } = await reader.read();
      if (done) {
        const stderrText = await new Response(proc.stderr).text();
        throw new Error(
          `MCP server closed before responding to id=${expectedId}. stderr: ${stderrText}`,
        );
      }
      buffer += decoder.decode(value, { stream: true });
    }
  };

  const send = (msg: Record<string, unknown>) => {
    proc.stdin.write(JSON.stringify(msg) + "\n");
  };

  try {
    send({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2024-11-05",
        capabilities: {},
        clientInfo: { name: "repro-test", version: "1.0.0" },
      },
    });
    await readJsonRpcMessage(1);

    send({
      jsonrpc: "2.0",
      method: "notifications/initialized",
    });

    const responses: Array<Record<string, unknown>> = [];
    let nextId = 2;
    for (const call of toolCalls) {
      const id = nextId++;
      send({
        jsonrpc: "2.0",
        id,
        method: "tools/call",
        params: {
          name: call.name,
          arguments: call.arguments,
        },
      });
      responses.push(await readJsonRpcMessage(id));
    }
    return responses;
  } finally {
    proc.stdin.end();
    proc.kill();
    await proc.exited;
  }
}

describe("P03: validatePathWithinRepo .git guard & github-file-ops-server relative path", () => {
  let testDir: string;
  let realRepoDir: string;
  let linkRepoDir: string;

  beforeAll(async () => {
    testDir = resolve(tmpdir(), `p03-path-slice-git-guard-${Date.now()}`);
    const rawRealRepo = resolve(testDir, "real-repo-canonical-workspace");
    linkRepoDir = resolve(testDir, "link-repo");

    await mkdir(resolve(rawRealRepo, ".git", "hooks"), { recursive: true });
    await mkdir(resolve(rawRealRepo, "src"), { recursive: true });
    await writeFile(resolve(rawRealRepo, ".git", "config"), "[core]\n");
    await writeFile(
      resolve(rawRealRepo, "src", "app.ts"),
      "export const ok = true;\n",
    );
    await symlink(".git", resolve(rawRealRepo, "git-dir-link"));
    await symlink(rawRealRepo, linkRepoDir);

    realRepoDir = await realpath(rawRealRepo);
  });

  afterAll(async () => {
    await rm(testDir, { recursive: true, force: true });
  });

  describe("Bug 1: non-existent .git paths must not bypass validatePathWithinRepo guard", () => {
    it("rejects non-existent .git/hooks/pre-commit", async () => {
      await expect(
        validatePathWithinRepo(".git/hooks/pre-commit", realRepoDir),
      ).rejects.toThrow(/git's own files/);
    });

    it("rejects non-existent .git/newfile", async () => {
      await expect(
        validatePathWithinRepo(".git/newfile", realRepoDir),
      ).rejects.toThrow(/git's own files/);
    });

    it("rejects non-existent file through a symlink to .git", async () => {
      await expect(
        validatePathWithinRepo("git-dir-link/newfile", realRepoDir),
      ).rejects.toThrow(/git's own files/);
    });
  });

  describe("Bug 2: symlinked REPO_DIR must not corrupt git tree paths via string .slice()", () => {
    it("emits exact repo-relative path 'src/app.ts' for commit_files and delete_files when REPO_DIR is symlinked", async () => {
      const capturedTrees: TreeEntry[][] = [];

      const mockGitHub = Bun.serve({
        port: 0,
        async fetch(req) {
          const url = new URL(req.url);
          if (
            req.method === "GET" &&
            url.pathname === "/repos/test-owner/test-repo/git/ref/heads/main"
          ) {
            return Response.json({ object: { sha: "base-commit-sha" } });
          }
          if (
            req.method === "GET" &&
            url.pathname ===
              "/repos/test-owner/test-repo/git/commits/base-commit-sha"
          ) {
            return Response.json({ tree: { sha: "base-tree-sha" } });
          }
          if (
            req.method === "POST" &&
            url.pathname === "/repos/test-owner/test-repo/git/blobs"
          ) {
            return Response.json({ sha: "blob-sha-1" });
          }
          if (
            req.method === "POST" &&
            url.pathname === "/repos/test-owner/test-repo/git/trees"
          ) {
            const body = (await req.json()) as { tree: TreeEntry[] };
            capturedTrees.push(body.tree);
            return Response.json({ sha: "new-tree-sha" });
          }
          if (
            req.method === "POST" &&
            url.pathname === "/repos/test-owner/test-repo/git/commits"
          ) {
            return Response.json({
              sha: "new-commit-sha",
              message: "test commit",
              author: { name: "test", date: "2026-12-16T00:00:00Z" },
            });
          }
          if (
            req.method === "PATCH" &&
            url.pathname === "/repos/test-owner/test-repo/git/refs/heads/main"
          ) {
            return Response.json({ ref: "refs/heads/main" });
          }
          return new Response(`Unhandled ${req.method} ${url.pathname}`, {
            status: 404,
          });
        },
      });

      try {
        const canonicalFilePath = resolve(realRepoDir, "src", "app.ts");
        const responses = await callMcpServerTools(
          linkRepoDir,
          `http://127.0.0.1:${mockGitHub.port}`,
          [
            {
              name: "commit_files",
              arguments: {
                files: [canonicalFilePath],
                message: "commit canonical path under symlinked REPO_DIR",
              },
            },
            {
              name: "delete_files",
              arguments: {
                paths: [canonicalFilePath],
                message: "delete canonical path under symlinked REPO_DIR",
              },
            },
            {
              name: "delete_files",
              arguments: {
                paths: ["src/already-removed.ts"],
                message:
                  "delete already-removed relative path under symlinked REPO_DIR",
              },
            },
          ],
        );

        expect(responses).toHaveLength(3);
        for (const resp of responses) {
          const result = resp.result as { isError?: boolean } | undefined;
          expect(result?.isError).not.toBe(true);
        }

        expect(capturedTrees).toHaveLength(3);
        expect(capturedTrees[0]?.[0]?.path).toBe("src/app.ts");
        expect(capturedTrees[1]?.[0]?.path).toBe("src/app.ts");
        expect(capturedTrees[2]?.[0]?.path).toBe("src/already-removed.ts");
      } finally {
        mockGitHub.stop(true);
      }
    });
  });
});
