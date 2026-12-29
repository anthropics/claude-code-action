#!/usr/bin/env bun

import { describe, expect, test } from "bun:test";
import { spawnSync } from "child_process";
import {
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "fs";
import { tmpdir } from "os";
import { join } from "path";

const ROOT = join(import.meta.dir, "..");

describe("start directory", () => {
  test("run.ts moves to it before the action's other modules", () => {
    const code = readFileSync(join(ROOT, "src/entrypoints/run.ts"), "utf8");
    expect(code.match(/^import .*/m)![0]).toStartWith(
      'import "./start-directory";',
    );
  });

  test.skipIf(process.platform === "win32")(
    "Bun starts in the action's directory and comes back",
    () => {
      const dir = realpathSync(mkdtempSync(join(tmpdir(), "start-directory-")));
      try {
        writeFileSync(
          join(dir, "probe.ts"),
          `const started = process.cwd();
          await import("${ROOT}/src/entrypoints/start-directory.ts");
          const { stdout } = Bun.spawnSync(["pwd", "-P"]);
          console.log(JSON.stringify([
            started, process.cwd(), stdout.toString().trim(),
            process.env.ACTION_START_DIRECTORY ?? null,
          ]));`,
        );
        const script = readFileSync(join(ROOT, "action.yml"), "utf8")
          .match(
            /^ +export ACTION_START_DIRECTORY=[\s\S]*?entrypoints\/run\.ts$/m,
          )![0]
          .replace(
            "${GITHUB_ACTION_PATH}/src/entrypoints/run.ts",
            `'${dir}/probe.ts'`,
          );
        const { stdout } = spawnSync(
          "bash",
          ["--noprofile", "--norc", "-e", "-o", "pipefail", "-c", script],
          {
            cwd: dir,
            encoding: "utf8",
            env: {
              ...process.env,
              GITHUB_ACTION_PATH: ROOT,
              RUNNER_OS: "Linux",
            },
          },
        );
        expect(JSON.parse(stdout.trim().split("\n").at(-1)!)).toEqual([
          realpathSync(ROOT),
          dir,
          dir,
          null,
        ]);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );
});
