#!/usr/bin/env bun

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { moveMcpConfigToFile } from "../src/mcp-config-file";

const CONFIG = '{"mcpServers":{"a":{"command":"b","env":{"TOKEN":"c"}}}}';

describe("moveMcpConfigToFile", () => {
  const originalEnv = { ...process.env };
  let temp: string;

  beforeEach(() => {
    temp = mkdtempSync(join(tmpdir(), "mcp-config-"));
    process.env.RUNNER_TEMP = temp;
    delete process.env.INPUT_PATH_TO_CLAUDE_CODE_EXECUTABLE;
    delete process.env.ALLOWED_NON_WRITE_USERS;
    delete process.env.ALLOWED_BOTS;
  });

  afterEach(() => {
    rmSync(temp, { recursive: true, force: true });
    process.env = { ...originalEnv };
  });

  test("moves the config to a file that only this user can read", () => {
    const { extraArgs, remove } = moveMcpConfigToFile({
      "mcp-config": CONFIG,
      model: "m",
      verbose: null,
    });
    const file = extraArgs!["mcp-config"]!;
    expect(readFileSync(file, "utf8")).toBe(CONFIG);
    if (process.platform !== "win32") {
      expect(statSync(file).mode & 0o777).toBe(0o600);
    }
    expect(extraArgs).toEqual({
      "mcp-config": file,
      model: "m",
      verbose: null,
    });
    remove();
    expect(readdirSync(temp)).toEqual([]);
  });

  test("moves one that is written with an equals sign", () => {
    const { extraArgs, remove } = moveMcpConfigToFile({
      [`mcp-config=${CONFIG}`]: null,
    });
    const [flag] = Object.keys(extraArgs!);
    expect(readFileSync(flag!.replace("mcp-config=", ""), "utf8")).toBe(CONFIG);
    remove();
    expect(readdirSync(temp)).toEqual([]);
  });

  test.each<Record<string, string | null> | undefined>([
    undefined,
    {},
    { "mcp-config": "/a/config.json" },
    { "mcp-config": "{a}/config.json" },
    { "mcp-config=/a/config.json": null },
  ])("leaves other arguments as they are: %p", (args) => {
    expect(moveMcpConfigToFile(args).extraArgs).toEqual(args);
    expect(readdirSync(temp)).toEqual([]);
  });

  test("leaves it where a wrapper for Claude Code may not read files", () => {
    process.env.INPUT_PATH_TO_CLAUDE_CODE_EXECUTABLE = "/a/claude";
    const args = { "mcp-config": CONFIG };
    expect(moveMcpConfigToFile(args).extraArgs).toEqual(args);

    for (const name of ["ALLOWED_NON_WRITE_USERS", "ALLOWED_BOTS"]) {
      process.env[name] = "*";
      const { extraArgs, remove } = moveMcpConfigToFile(args);
      expect(extraArgs).not.toEqual(args);
      remove();
      delete process.env[name];
    }
  });

  test("leaves it where the file can't be written", () => {
    process.env.RUNNER_TEMP = join(temp, "missing");
    const args = { "mcp-config": CONFIG };
    expect(moveMcpConfigToFile(args).extraArgs).toEqual(args);
  });

  test("deletes the file when the process exits first", () => {
    const { status, stderr } = spawnSync(
      process.execPath,
      [
        "-e",
        `import { readdirSync } from "fs";
        import { moveMcpConfigToFile } from "${join(import.meta.dir, "../src/mcp-config-file.ts")}";
        moveMcpConfigToFile({ "mcp-config": ${JSON.stringify(CONFIG)} });
        process.exit(readdirSync(process.env.RUNNER_TEMP).length);`,
      ],
      { encoding: "utf8", env: process.env },
    );
    expect(stderr).toBe("");
    expect(status).toBe(1);
    expect(readdirSync(temp)).toEqual([]);
  });
});
