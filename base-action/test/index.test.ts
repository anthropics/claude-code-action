#!/usr/bin/env bun

import { expect, test } from "bun:test";
import { spawn } from "child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

test("removes the identity token when the run fails", async () => {
  const temp = mkdtempSync(join(tmpdir(), "base-action-"));
  let requests = 0;
  const server = Bun.serve({
    port: 0,
    fetch: () => {
      requests++;
      return Response.json({ value: "identity" });
    },
  });
  try {
    writeFileSync(join(temp, "output"), "");
    const child = spawn(
      process.execPath,
      [join(import.meta.dir, "../src/index.ts")],
      {
        stdio: "ignore",
        env: {
          PATH: process.env.PATH,
          HOME: temp,
          RUNNER_TEMP: temp,
          GITHUB_OUTPUT: join(temp, "output"),
          ACTIONS_ID_TOKEN_REQUEST_URL: `http://127.0.0.1:${server.port}/?a=1`,
          ACTIONS_ID_TOKEN_REQUEST_TOKEN: "request",
          ANTHROPIC_FEDERATION_RULE_ID: "fdrl_test",
          ANTHROPIC_ORGANIZATION_ID: "00000000-0000-0000-0000-000000000000",
          // No prompt, which fails the run
        },
      },
    );
    const code = await new Promise((resolve) => child.on("exit", resolve));
    expect(code).toBe(1);
    expect(requests).toBe(1);
    expect(existsSync(join(temp, "claude-workload-identity"))).toBe(false);
  } finally {
    server.stop(true);
    rmSync(temp, { recursive: true, force: true });
  }
});
