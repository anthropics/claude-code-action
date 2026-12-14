import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { spawnSync } from "child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { installClaudeCode } from "../src/entrypoints/run";

const KEYS = ["PATH_TO_CLAUDE_CODE_EXECUTABLE", "GITHUB_PATH", "PATH"];
let saved: Record<string, string | undefined>;
let dir: string;
let githubPath: string;
let logSpy: any;

beforeEach(() => {
  saved = Object.fromEntries(KEYS.map((key) => [key, process.env[key]]));
  dir = mkdtempSync(join(tmpdir(), "custom-executable-"));
  githubPath = join(dir, "path");
  writeFileSync(githubPath, "");
  process.env.GITHUB_PATH = githubPath;
  logSpy = spyOn(console, "log").mockImplementation(() => {});
});

afterEach(() => {
  for (const key of KEYS) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
  logSpy.mockRestore();
  rmSync(dir, { recursive: true, force: true });
});

describe("path_to_claude_code_executable", () => {
  test("adds the directory of a path to PATH", async () => {
    process.env.PATH_TO_CLAUDE_CODE_EXECUTABLE = "/opt/tools/claude";
    expect(await installClaudeCode()).toBe("/opt/tools/claude");
    expect(process.env.PATH).toBe(`/opt/tools:${saved.PATH}`);
    expect(readFileSync(githubPath, "utf8")).toBe("/opt/tools\n");
  });

  test.each([
    "claude",
    "./claude",
    "tools/claude",
    join(process.cwd(), "claude"),
  ])("doesn't add the checkout to PATH for %s", async (path) => {
    process.env.PATH_TO_CLAUDE_CODE_EXECUTABLE = path;
    expect(await installClaudeCode()).toBe(path);
    expect(process.env.PATH).toBe(saved.PATH);
    expect(readFileSync(githubPath, "utf8")).toBe("");
  });
});

describe.each([
  ["action.yml", "Setup Custom Bun Path", "PATH_TO_BUN_EXECUTABLE"],
  ["base-action/action.yml", "Setup Custom Bun Path", "PATH_TO_BUN_EXECUTABLE"],
  [
    "base-action/action.yml",
    "Install Claude Code",
    "PATH_TO_CLAUDE_CODE_EXECUTABLE",
  ],
])("%s: %s", (file, name, variable) => {
  test.each([
    ["tool", ""],
    ["/opt/my tools/tool", "/opt/my tools\n"],
    ["./bin/tool", "./bin\n"],
  ])("writes the directory of %p as %p", (path, expected) => {
    const step = readFileSync(join(import.meta.dir, "..", file), "utf8")
      .split(/^    - name: /m)
      .find((step) => step.startsWith(`${name}\n`))!;
    const script = step
      .match(/^      run: \|\n((?: {8}.*\n|\n)+)/m)![1]!
      .replace(/^ {8}/gm, "");
    const { status } = spawnSync("bash", ["-eo", "pipefail", "-c", script], {
      env: { ...process.env, [variable]: path },
    });
    expect(status).toBe(0);
    expect(readFileSync(githubPath, "utf8")).toBe(expected);
  });
});
