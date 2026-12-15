import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "child_process";
import { mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join, resolve } from "path";

const SCRIPT = resolve(import.meta.dir, "../scripts/gh.sh");

describe("gh wrapper", () => {
  let dir: string;

  // Runs the wrapper with a stand-in gh that prints each argument on a line.
  const run = (...args: string[]) => {
    const result = spawnSync(SCRIPT, args, {
      env: {
        ...process.env,
        PATH: `${dir}:${process.env.PATH}`,
        GH_REPO: "owner/repo",
      },
      encoding: "utf8",
    });
    return {
      status: result.status,
      args: result.stdout.split("\n").slice(0, -1),
      stderr: result.stderr,
    };
  };

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "gh-wrapper-"));
    writeFileSync(join(dir, "gh"), `#!/bin/sh\nprintf '%s\\n' "$@"\n`, {
      mode: 0o755,
    });
  });

  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  test.each<[string[], string[]]>([
    [
      ["issue", "view", "123"],
      ["issue", "view", "123"],
    ],
    [
      ["issue", "view", "123", "--comments"],
      ["issue", "view", "123", "--comments"],
    ],
    [
      ["issue", "view", "--comments", "123"],
      ["issue", "view", "123", "--comments"],
    ],
    [
      ["issue", "list", "--state", "open", "--limit", "20"],
      ["issue", "list", "--state", "open", "--limit", "20"],
    ],
    [
      ["issue", "list", "--label=needs-triage", "--limit=5"],
      ["issue", "list", "--label=needs-triage", "--limit=5"],
    ],
    [
      ["label", "list", "--limit", "100"],
      ["label", "list", "--limit", "100"],
    ],
    [
      ["search", "issues", "bug in - --flag", "--limit", "10"],
      [
        "search",
        "issues",
        "bug in - --flag",
        "--repo",
        "owner/repo",
        "--limit",
        "10",
      ],
    ],
    [
      ["search", "issues", "bug", "--comments", "5"],
      ["search", "issues", "bug", "--repo", "owner/repo", "--comments", "5"],
    ],
  ])("passes %j to gh", (args, expected) => {
    expect(run(...args)).toEqual({ status: 0, args: expected, stderr: "" });
  });

  test.each<[string[], string]>([
    [["issue", "list", "--state", "--limit"], "must not start with '-'"],
    [["issue", "list", "--state=-x"], "must not start with '-'"],
    [["search", "issues", "bug", "--comments=-5"], "must not start with '-'"],
    [["search", "issues", "bug", "--comments", "many"], "only a number"],
    [["issue", "view", "123", "--comments=many"], "only a number"],
    [["search", "issues", "bug", "--comments"], "needs a value"],
    [["issue", "list", "--state"], "needs a value"],
  ])("refuses %j", (args, message) => {
    const result = run(...args);
    expect(result.status).toBe(1);
    expect(result.args).toEqual([]);
    expect(result.stderr).toContain(message);
  });
});
