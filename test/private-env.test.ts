#!/usr/bin/env bun

import { describe, expect, test } from "bun:test";
import { spawnSync } from "child_process";
import { readFileSync } from "fs";
import { join } from "path";

const LEAKS = `
  import { readFileSync } from "fs";
  import { readPrivateEnv } from "${join(import.meta.dir, "../base-action/src/private-env.ts")}";
  readPrivateEnv();
  const environ = process.platform === "linux" ? readFileSync("/proc/self/environ", "latin1") : "";
  console.log(JSON.stringify({
    value: process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN,
    inputs: process.env.ALL_INPUTS,
    fd: process.env.ACTION_PRIVATE_ENV_FD,
    exposed: environ.includes("the-secret"),
  }));`;

// The part of an action's script that passes the variables on
function script(action: string): string {
  const text = readFileSync(join(import.meta.dir, action), "utf8");
  return text.match(/^ +private_env=[\s\S]*?^ +fi$/m)![0];
}

describe.skipIf(process.platform === "win32")("private environment", () => {
  const run = (action: string, os: string) => {
    const { stdout } = spawnSync(
      "bash",
      [
        "--noprofile",
        "--norc",
        "-e",
        "-o",
        "pipefail",
        "-c",
        `${script(action)}\nexec "$0" -e "$1"`,
        process.execPath,
        LEAKS,
      ],
      {
        encoding: "utf8",
        env: {
          ...process.env,
          RUNNER_OS: os,
          ACTIONS_ID_TOKEN_REQUEST_TOKEN: "the-secret=",
          ALL_INPUTS: `{\n"a": "${"x".repeat(100_000)}"}`,
        },
      },
    );
    return JSON.parse(stdout);
  };

  for (const action of ["../action.yml", "../base-action/action.yml"]) {
    test(`${action} keeps it out of the process's environment`, () => {
      const result = run(action, "Linux");
      expect(result.value).toBe("the-secret=");
      expect(result.inputs).toHaveLength(100_000 + 10);
      expect(result.fd).toBeUndefined();
      expect(result.exposed).toBe(false);
    });
  }

  test("is left as it is on Windows", () => {
    expect(run("../base-action/action.yml", "Windows").value).toBe(
      "the-secret=",
    );
  });
});
