#!/usr/bin/env bun

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "fs";
import { tmpdir } from "os";
import { dirname, join } from "path";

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
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "private-env-"));
    useBun("");
  });

  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const wrapped = { INPUT_PATH_TO_BUN_EXECUTABLE: "/opt/bun" };

  const useBun = (first: string) =>
    writeFileSync(
      join(dir, "bun"),
      `#!/bin/bash\n${first}\n'${process.execPath}' "$@"\n`,
      { mode: 0o755 },
    );

  const run = (
    action: string,
    os: string,
    env: Record<string, string> = {},
    edit = (code: string) => code,
    cwd?: string,
  ) => {
    const { stdout } = spawnSync(
      "bash",
      [
        "--noprofile",
        "--norc",
        "-e",
        "-o",
        "pipefail",
        "-c",
        `${edit(script(action))}\nexec bun -e "$0"`,
        LEAKS,
      ],
      {
        encoding: "utf8",
        timeout: 4000,
        cwd,
        env: {
          ...process.env,
          PATH: `${dir}:${process.env.PATH}`,
          GITHUB_ACTION_PATH: dirname(join(import.meta.dir, action)),
          RUNNER_OS: os,
          ACTIONS_ID_TOKEN_REQUEST_TOKEN: "the-secret=",
          ALL_INPUTS: `{\n"a": "${"x".repeat(100_000)}"}`,
          ...env,
        },
      },
    );
    const lines = stdout.trim().split("\n");
    return {
      ...JSON.parse(lines.at(-1)!),
      hasWarning: lines.some((line) => line.startsWith("::warning::")),
    };
  };

  for (const action of ["../action.yml", "../base-action/action.yml"]) {
    test(`${action} keeps it out of the process's environment`, () => {
      const result = run(action, "Linux");
      expect(result.value).toBe("the-secret=");
      expect(result.inputs).toHaveLength(100_000 + 10);
      expect(result.fd).toBeUndefined();
      expect(result.exposed).toBe(false);
      expect(result.hasWarning).toBe(false);
    });

    test(`${action} keeps it out with a wrapper that leaves the pipe open`, () => {
      // It also reads its input, and looks for what it shouldn't get.
      useBun(
        `cat >/dev/null; env >> '${join(dir, "log")}'\ncase "$*" in *check-private-env*) exec >/dev/null 2>&1 ;; esac`,
      );
      const result = run(action, "Linux", wrapped);
      expect(result.value).toBe("the-secret=");
      expect(result.exposed).toBe(false);
      expect(result.hasWarning).toBe(false);
      expect(readFileSync(join(dir, "log"), "utf8")).not.toContain(
        "the-secret",
      );
    });

    test(`${action} keeps it out with a wrapper that closes other files`, () => {
      useBun("exec 4>&-");
      const result = run(action, "Linux", wrapped);
      expect(result.exposed).toBe(false);
      expect(result.hasWarning).toBe(false);
    });

    test(`${action} tries Bun in the action's directory`, () => {
      useBun(
        `case "$*" in *check-private-env*) pwd >'${join(dir, "log")}' ;; esac`,
      );
      const PATH = `./:${process.env.PATH}`;
      const result = run(action, "Linux", { ...wrapped, PATH }, undefined, dir);
      expect(result.exposed).toBe(false);
      expect(result.hasWarning).toBe(false);
      expect(realpathSync(readFileSync(join(dir, "log"), "utf8").trim())).toBe(
        realpathSync(dirname(join(import.meta.dir, action))),
      );
    });

    test(`${action} runs nothing but Bun from the PATH`, () => {
      const programs = join(dir, "programs");
      mkdirSync(programs);
      for (const name of ["cat", "grep", "mktemp", "rm"]) {
        writeFileSync(
          join(programs, name),
          `#!/bin/bash\necho ${name} >>'${join(dir, "log")}'\nexit 1\n`,
          { mode: 0o755 },
        );
      }
      const PATH = `${dir}::${process.env.PATH}`;
      const result = run(
        action,
        "Linux",
        { ...wrapped, PATH },
        undefined,
        programs,
      );
      expect(result.exposed).toBe(false);
      expect(result.hasWarning).toBe(false);
      expect(existsSync(join(dir, "log"))).toBe(false);
    });

    for (const [name, code] of [
      ["wrapper closes the pipe", "exec 3<&-"],
      ["wrapper puts a file in its place", "exec 3</dev/urandom"],
      ["wrapper hides that Bun failed", "exec 3<&-; trap 'exit 0' EXIT"],
      ["wrapper drops other variables", "unset ACTION_PRIVATE_ENV_FD"],
    ]) {
      test(`${action} starts Bun where a ${name}`, () => {
        useBun(code!);
        const result = run(action, "Linux", wrapped);
        expect(result.value).toBe("the-secret=");
        expect(result.inputs).toHaveLength(100_000 + 10);
        expect(result.hasWarning).toBe(true);
      });
    }

    test(`${action} starts Bun where the shell can't make the pipe`, () => {
      const result = run(action, "Linux", {}, (code) =>
        code.replace("<(", "<(("),
      );
      expect(result.value).toBe("the-secret=");
      expect(result.hasWarning).toBe(true);
    });
  }

  test("stops instead where people without write access can start runs", () => {
    useBun("exec 3<&-");
    const env = { ...wrapped, ALLOWED_NON_WRITE_USERS: "*" };
    expect(() => run("../action.yml", "Linux", env)).toThrow();
  });

  test("is left as it is on Windows", () => {
    expect(run("../base-action/action.yml", "Windows").value).toBe(
      "the-secret=",
    );
  });
});
