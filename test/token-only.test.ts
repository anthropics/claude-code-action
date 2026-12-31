import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

const BASE = { id: 1 };
const FORK = { id: 2 };
const repository = {
  id: 1,
  name: "r",
  full_name: "o/r",
  owner: { login: "o" },
};
const writer = { login: "writer", type: "User" };
const outsider = { login: "outsider", type: "User" };
const botActor = { login: "dependabot[bot]", type: "Bot" };
const disallowedBot = { login: "random-app[bot]", type: "Bot" };

const pullRequest = (
  head: { id: number } | null,
  author: { login: string; type: string } = writer,
) => ({
  number: 7,
  user: author,
  head: { repo: head },
  base: { repo: BASE },
});

const parseOutputs = (file: string) =>
  Object.fromEntries(
    [
      ...readFileSync(file, "utf8").matchAll(
        /^([^=\n]+?)(?:=|<<(\S+)\n)(.*)$(?:\n\2$)?/gm,
      ),
    ].map(([, name, , value]) => [name, value]),
  );

async function runTokenOnly(
  eventName: string,
  event: object,
  {
    actor = "writer",
    pull,
    env = {},
  }: {
    actor?: string;
    pull?: object;
    env?: Record<string, string>;
  } = {},
) {
  const dir = mkdtempSync(join(tmpdir(), "token-only-"));
  const requests: string[] = [];
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(request) {
      const { pathname } = new URL(request.url);
      requests.push(pathname);
      if (pathname.startsWith("/users/")) {
        const type = pathname.toLowerCase().includes("bot") ? "Bot" : "User";
        return Response.json({ type });
      }
      if (pathname.endsWith("/permission")) {
        const isWriter = pathname.includes("/writer/");
        return Response.json({ permission: isWriter ? "write" : "read" });
      }
      return pull && pathname.endsWith("/pulls/7")
        ? Response.json(pull)
        : Response.json({}, { status: 404 });
    },
  });
  try {
    const outputFile = join(dir, "output");
    writeFileSync(outputFile, "");
    writeFileSync(join(dir, "env"), "");
    writeFileSync(join(dir, "event.json"), JSON.stringify(event));
    const child = Bun.spawn(
      [
        process.execPath,
        "run",
        join(import.meta.dir, "../src/entrypoints/run.ts"),
      ],
      {
        cwd: dir,
        stdout: "pipe",
        stderr: "pipe",
        env: {
          PATH: process.env.PATH,
          HOME: dir,
          RUNNER_TEMP: dir,
          GITHUB_EVENT_NAME: eventName,
          GITHUB_EVENT_PATH: join(dir, "event.json"),
          GITHUB_REPOSITORY: "o/r",
          GITHUB_ACTOR: actor,
          GITHUB_RUN_ID: "1",
          GITHUB_OUTPUT: outputFile,
          GITHUB_ENV: join(dir, "env"),
          GITHUB_API_URL: `http://127.0.0.1:${server.port}`,
          TOKEN_ONLY: "true",
          OVERRIDE_GITHUB_TOKEN: "t",
          ...env,
        },
      },
    );
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    return {
      exitCode,
      log: stdout + stderr,
      outputs: parseOutputs(outputFile),
      requests,
    };
  } finally {
    server.stop(true);
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("token_only mode", () => {
  test("hands off token for an authorised human writer on a same-repo PR with no trigger", async () => {
    const result = await runTokenOnly("pull_request", {
      action: "opened",
      repository,
      sender: writer,
      pull_request: pullRequest(BASE, writer),
    });

    expect(result.exitCode).toBe(0);
    expect(result.outputs.token_only_handed_off).toBe("true");
    expect(result.outputs.github_token).toBe("t");
    expect(result.log).toContain(
      "token_only is set, exiting after passing permission and actor checks",
    );
    expect(result.log).not.toContain("Preparing with mode:");
  });

  test("hands off token for an authorised human writer on workflow_dispatch", async () => {
    const result = await runTokenOnly("workflow_dispatch", {
      repository,
      sender: writer,
      workflow: "auto-merge.yml",
    });

    expect(result.exitCode).toBe(0);
    expect(result.outputs.token_only_handed_off).toBe("true");
    expect(result.outputs.github_token).toBe("t");
    expect(result.log).not.toContain("Preparing with mode:");
  });

  test.each([
    [
      "issue_comment",
      {
        action: "created",
        repository,
        sender: outsider,
        issue: { number: 7, user: outsider },
        comment: { id: 1, body: "hi", user: outsider },
      },
    ],
    [
      "pull_request_target",
      {
        action: "opened",
        repository,
        sender: outsider,
        pull_request: pullRequest(BASE, outsider),
      },
    ],
  ])(
    "refuses an outsider without write access on %s",
    async (eventName, event) => {
      const result = await runTokenOnly(eventName, event, {
        actor: "outsider",
      });

      expect(result.exitCode).toBe(1);
      expect(result.log).toContain(
        "Actor does not have write permissions to the repository",
      );
      expect(result.outputs.token_only_handed_off).toBeUndefined();
      expect(result.outputs.github_token).toBe("t");
    },
  );

  test("refuses workflow_run started by an outsider without write access", async () => {
    const result = await runTokenOnly(
      "workflow_run",
      {
        action: "completed",
        repository,
        sender: outsider,
        workflow_run: {
          id: 1,
          actor: outsider,
          head_repository: { ...BASE, full_name: "o/r" },
        },
      },
      { actor: "writer" },
    );

    expect(result.exitCode).toBe(1);
    expect(result.log).toContain(
      "Actor does not have write permissions to the repository",
    );
    expect(result.outputs.token_only_handed_off).toBeUndefined();
    expect(result.outputs.github_token).toBe("t");
  });

  test("refuses workflow_run from a fork owned by an outsider without write access", async () => {
    const result = await runTokenOnly(
      "workflow_run",
      {
        action: "completed",
        repository,
        sender: writer,
        workflow_run: {
          id: 1,
          actor: writer,
          head_repository: { ...FORK, full_name: "outsider/r" },
        },
      },
      { actor: "writer", env: { ALLOW_FORK_PRS: "true" } },
    );

    expect(result.exitCode).toBe(1);
    expect(result.log).toContain(
      "Actor does not have write permissions to the repository",
    );
    expect(result.outputs.token_only_handed_off).toBeUndefined();
    expect(result.outputs.github_token).toBe("t");
  });

  test("skips a fork pull_request with no credentials before any API call", async () => {
    const result = await runTokenOnly(
      "pull_request",
      {
        action: "opened",
        repository,
        sender: writer,
        pull_request: pullRequest(FORK, writer),
      },
      { env: { OVERRIDE_GITHUB_TOKEN: "" } },
    );

    expect(result.exitCode).toBe(0);
    expect(result.log).toContain("Skipped, because allow_fork_prs");
    expect(result.requests).toEqual([]);
    expect(result.outputs.token_only_handed_off).toBeUndefined();
    expect(result.outputs.github_token).toBeUndefined();
  });

  test("skips a fork pull_request_target without handing off the token when allow_fork_prs is off", async () => {
    const result = await runTokenOnly("pull_request_target", {
      action: "opened",
      repository,
      sender: writer,
      pull_request: pullRequest(FORK, writer),
    });

    expect(result.exitCode).toBe(0);
    expect(result.log).toContain("Skipped, because allow_fork_prs");
    expect(result.outputs.token_only_handed_off).toBeUndefined();
    expect(result.outputs.github_token).toBe("t");
  });

  test("skips a comment on a fork PR without handing off the token when allow_fork_prs is off", async () => {
    const result = await runTokenOnly(
      "issue_comment",
      {
        action: "created",
        repository,
        sender: writer,
        issue: { number: 7, pull_request: {}, user: outsider },
        comment: { id: 1, body: "hi", user: writer },
      },
      { pull: pullRequest(FORK, outsider) },
    );

    expect(result.exitCode).toBe(0);
    expect(result.log).toContain("Skipped, because allow_fork_prs");
    expect(result.outputs.token_only_handed_off).toBeUndefined();
    expect(result.outputs.github_token).toBe("t");
  });

  test.each([
    [
      "issues",
      {
        action: "opened",
        repository,
        sender: disallowedBot,
        issue: { number: 7, user: disallowedBot },
      },
    ],
    [
      "workflow_dispatch",
      {
        repository,
        sender: disallowedBot,
        workflow: "auto-merge.yml",
      },
    ],
  ])("refuses a disallowed bot on %s", async (eventName, event) => {
    const result = await runTokenOnly(eventName, event, {
      actor: disallowedBot.login,
    });

    expect(result.exitCode).toBe(1);
    expect(result.log).toContain("non-human actor");
    expect(result.outputs.token_only_handed_off).toBeUndefined();
    expect(result.outputs.github_token).toBe("t");
  });

  test("hands off token for an allowed bot on a same-repo PR authored by a writer", async () => {
    const result = await runTokenOnly(
      "pull_request",
      {
        action: "opened",
        repository,
        sender: botActor,
        pull_request: pullRequest(BASE, writer),
      },
      {
        actor: botActor.login,
        env: { ALLOWED_BOTS: "dependabot[bot]" },
      },
    );

    expect(result.exitCode).toBe(0);
    expect(result.outputs.token_only_handed_off).toBe("true");
    expect(result.outputs.github_token).toBe("t");
  });

  test("refuses an allowed bot on a same-repo PR authored by an outsider", async () => {
    const result = await runTokenOnly(
      "pull_request",
      {
        action: "opened",
        repository,
        sender: botActor,
        pull_request: pullRequest(BASE, outsider),
      },
      {
        actor: botActor.login,
        env: { ALLOWED_BOTS: "dependabot[bot]" },
      },
    );

    expect(result.exitCode).toBe(1);
    expect(result.log).toContain("its author does not have write access");
    expect(result.outputs.token_only_handed_off).toBeUndefined();
    expect(result.outputs.github_token).toBe("t");
  });
});
