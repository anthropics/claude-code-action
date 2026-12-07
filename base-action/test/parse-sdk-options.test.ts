#!/usr/bin/env bun

import { describe, test, expect } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { parseSdkOptions } from "../src/parse-sdk-options";
import type { ClaudeOptions } from "../src/run-claude";

describe("parseSdkOptions", () => {
  describe("allowedTools merging", () => {
    test("should extract allowedTools from claudeArgs", () => {
      const options: ClaudeOptions = {
        claudeArgs: '--allowedTools "Edit,Read,Write"',
      };

      const result = parseSdkOptions(options);

      expect(result.sdkOptions.allowedTools).toEqual(["Edit", "Read", "Write"]);
      expect(result.sdkOptions.extraArgs?.["allowedTools"]).toBeUndefined();
    });

    test("should extract allowedTools from claudeArgs with MCP tools", () => {
      const options: ClaudeOptions = {
        claudeArgs:
          '--allowedTools "Edit,Read,mcp__github_comment__update_claude_comment"',
      };

      const result = parseSdkOptions(options);

      expect(result.sdkOptions.allowedTools).toEqual([
        "Edit",
        "Read",
        "mcp__github_comment__update_claude_comment",
      ]);
    });

    test("should accumulate multiple --allowedTools flags from claudeArgs", () => {
      // This simulates tag mode adding its tools, then user adding their own
      const options: ClaudeOptions = {
        claudeArgs:
          '--allowedTools "Edit,Read,mcp__github_comment__update_claude_comment" --model "claude-3" --allowedTools "Bash(npm install),mcp__github__get_issue"',
      };

      const result = parseSdkOptions(options);

      expect(result.sdkOptions.allowedTools).toEqual([
        "Edit",
        "Read",
        "mcp__github_comment__update_claude_comment",
        "Bash(npm install)",
        "mcp__github__get_issue",
      ]);
    });

    test("should merge allowedTools from both claudeArgs and direct options", () => {
      const options: ClaudeOptions = {
        claudeArgs: '--allowedTools "Edit,Read"',
        allowedTools: "Write,Glob",
      };

      const result = parseSdkOptions(options);

      expect(result.sdkOptions.allowedTools).toEqual([
        "Edit",
        "Read",
        "Write",
        "Glob",
      ]);
    });

    test("should deduplicate allowedTools when merging", () => {
      const options: ClaudeOptions = {
        claudeArgs: '--allowedTools "Edit,Read"',
        allowedTools: "Edit,Write",
      };

      const result = parseSdkOptions(options);

      expect(result.sdkOptions.allowedTools).toEqual(["Edit", "Read", "Write"]);
    });

    test("should use only direct options when claudeArgs has no allowedTools", () => {
      const options: ClaudeOptions = {
        claudeArgs: '--model "claude-3-5-sonnet"',
        allowedTools: "Edit,Read",
      };

      const result = parseSdkOptions(options);

      expect(result.sdkOptions.allowedTools).toEqual(["Edit", "Read"]);
    });

    test("should return undefined allowedTools when neither source has it", () => {
      const options: ClaudeOptions = {
        claudeArgs: '--model "claude-3-5-sonnet"',
      };

      const result = parseSdkOptions(options);

      expect(result.sdkOptions.allowedTools).toBeUndefined();
    });

    test("should remove allowedTools from extraArgs after extraction", () => {
      const options: ClaudeOptions = {
        claudeArgs: '--allowedTools "Edit,Read" --model "claude-3-5-sonnet"',
      };

      const result = parseSdkOptions(options);

      expect(result.sdkOptions.extraArgs?.["allowedTools"]).toBeUndefined();
      expect(result.sdkOptions.extraArgs?.["model"]).toBeUndefined();
      expect(result.sdkOptions.model).toBe("claude-3-5-sonnet");
    });

    test("should handle hyphenated --allowed-tools flag", () => {
      const options: ClaudeOptions = {
        claudeArgs: '--allowed-tools "Edit,Read,Write"',
      };

      const result = parseSdkOptions(options);

      expect(result.sdkOptions.allowedTools).toEqual(["Edit", "Read", "Write"]);
      expect(result.sdkOptions.extraArgs?.["allowed-tools"]).toBeUndefined();
    });

    test("should accumulate multiple --allowed-tools flags (hyphenated)", () => {
      // This is the exact scenario from issue #746
      const options: ClaudeOptions = {
        claudeArgs:
          '--allowed-tools "Bash(git log:*)" "Bash(git diff:*)" "Bash(git fetch:*)" "Bash(gh pr:*)"',
      };

      const result = parseSdkOptions(options);

      expect(result.sdkOptions.allowedTools).toEqual([
        "Bash(git log:*)",
        "Bash(git diff:*)",
        "Bash(git fetch:*)",
        "Bash(gh pr:*)",
      ]);
    });

    test("should preserve unquoted Bash(cmd:*) rules instead of collapsing to bare Bash", () => {
      // Regression: shell-quote tokenizes unquoted `(`/`)` as control ops and
      // `*` as a glob, which were filtered out — collapsing scoped rules like
      // `Bash(gh:*)` into bare `Bash` (= Bash(*), unrestricted shell).
      const options: ClaudeOptions = {
        claudeArgs: "--allowedTools View,Bash(gh:*),Bash(cat:*)",
      };

      const result = parseSdkOptions(options);

      expect(result.sdkOptions.allowedTools).toEqual([
        "View",
        "Bash(gh:*)",
        "Bash(cat:*)",
      ]);
      expect(result.sdkOptions.allowedTools).not.toContain("Bash");
    });

    test("should preserve unquoted space-separated Bash(cmd:*) rules", () => {
      const options: ClaudeOptions = {
        claudeArgs: "--allowed-tools Bash(gh:*) Bash(cat:*) Read(//tmp/**)",
      };

      const result = parseSdkOptions(options);

      expect(result.sdkOptions.allowedTools).toEqual([
        "Bash(gh:*)",
        "Bash(cat:*)",
        "Read(//tmp/**)",
      ]);
      expect(result.sdkOptions.allowedTools).not.toContain("Bash");
    });

    test("should preserve unquoted Tool(content) rules without glob chars", () => {
      const options: ClaudeOptions = {
        claudeArgs:
          "--allowedTools Read(~/file),WebFetch(domain:example.com),Edit",
      };

      const result = parseSdkOptions(options);

      expect(result.sdkOptions.allowedTools).toEqual([
        "Read(~/file)",
        "WebFetch(domain:example.com)",
        "Edit",
      ]);
    });

    test("should still preserve quoted Bash(cmd:*) rules (no regression)", () => {
      const options: ClaudeOptions = {
        claudeArgs: '--allowedTools "Bash(gh:*),Bash(cat:*)"',
      };

      const result = parseSdkOptions(options);

      expect(result.sdkOptions.allowedTools).toEqual([
        "Bash(gh:*)",
        "Bash(cat:*)",
      ]);
    });

    test("should merge quoted tag-mode tools with unquoted user tools without widening", () => {
      // Real-world shape: the action's tag mode wraps its own --allowedTools in
      // double quotes, then appends the user's claude_args (typically unquoted
      // in workflow YAML). Both halves must round-trip.
      const options: ClaudeOptions = {
        claudeArgs:
          '--permission-mode acceptEdits --allowedTools "Glob,Grep,Read,Bash(git add:*),Bash(git commit:*)" ' +
          "--model claude-opus-4-7\n" +
          "--allowedTools View,Bash(gh:*),Bash(printf:*),Bash(cat:*)",
      };

      const result = parseSdkOptions(options);

      expect(result.sdkOptions.allowedTools).toEqual([
        "Glob",
        "Grep",
        "Read",
        "Bash(git add:*)",
        "Bash(git commit:*)",
        "View",
        "Bash(gh:*)",
        "Bash(printf:*)",
        "Bash(cat:*)",
      ]);
      expect(result.sdkOptions.allowedTools).not.toContain("Bash");
    });

    test("should preserve unquoted disallowedTools rules without widening", () => {
      // Same bug class on the deny side: a scoped deny collapsing to bare
      // `Bash` would block all shell instead of the intended prefix.
      const options: ClaudeOptions = {
        claudeArgs: "--disallowedTools Bash(rm:*),Bash(sudo:*)",
      };

      const result = parseSdkOptions(options);

      expect(result.sdkOptions.disallowedTools).toEqual([
        "Bash(rm:*)",
        "Bash(sudo:*)",
      ]);
      expect(result.sdkOptions.disallowedTools).not.toContain("Bash");
    });

    test("should handle mixed camelCase and hyphenated allowedTools flags", () => {
      const options: ClaudeOptions = {
        claudeArgs: '--allowedTools "Edit,Read" --allowed-tools "Write,Glob"',
      };

      const result = parseSdkOptions(options);

      // Both should be merged - note: order depends on which key is found first
      expect(result.sdkOptions.allowedTools).toContain("Edit");
      expect(result.sdkOptions.allowedTools).toContain("Read");
      expect(result.sdkOptions.allowedTools).toContain("Write");
      expect(result.sdkOptions.allowedTools).toContain("Glob");
    });
  });

  describe("disallowedTools merging", () => {
    test("should extract disallowedTools from claudeArgs", () => {
      const options: ClaudeOptions = {
        claudeArgs: '--disallowedTools "Bash,Write"',
      };

      const result = parseSdkOptions(options);

      expect(result.sdkOptions.disallowedTools).toEqual(["Bash", "Write"]);
      expect(result.sdkOptions.extraArgs?.["disallowedTools"]).toBeUndefined();
    });

    test("keeps rules that share text after a comma", () => {
      const result = parseSdkOptions({
        claudeArgs: `--disallowedTools 'Bash(/x.sh {a,b}/*)' --disallowedTools 'Bash(git add {a,b}/*)'`,
        disallowedTools: "Bash(bun:*)",
      });

      expect(result.sdkOptions.disallowedTools?.join(",")).toBe(
        "Bash(/x.sh {a,b}/*),Bash(git add {a,b}/*),Bash(bun:*)",
      );
    });

    test("should merge disallowedTools from both sources", () => {
      const options: ClaudeOptions = {
        claudeArgs: '--disallowedTools "Bash"',
        disallowedTools: "Write",
      };

      const result = parseSdkOptions(options);

      expect(result.sdkOptions.disallowedTools).toEqual(["Bash", "Write"]);
    });
  });

  // Why both package.json files pin shell-quote to 1.9.0: from 1.10.0, parse()
  // loses the disallowedTools after the first value without an error, and throws
  // "Bad substitution" on the second. The fix in 1.11.0 is for quote(), which
  // this repository doesn't call.
  describe("disallowedTools after unusual quoting", () => {
    const cases: [string, string][] = [
      ["an escaped apostrophe in single quotes", String.raw`'Don\'t push'`],
      ["an unclosed ${ before a closed one", '"templates like ${a ${b}"'],
    ];

    for (const [name, value] of cases) {
      test(`should keep disallowedTools after ${name}`, () => {
        const result = parseSdkOptions({
          claudeArgs: `--append-system-prompt ${value} --disallowedTools 'Bash(git push:*)'`,
        });

        expect(result.sdkOptions.disallowedTools).toEqual(["Bash(git push:*)"]);
      });
    }
  });

  describe("mcp-config merging", () => {
    test("should pass through single mcp-config in extraArgs", () => {
      const options: ClaudeOptions = {
        claudeArgs: `--mcp-config '{"mcpServers":{"server1":{"command":"cmd1"}}}'`,
      };

      const result = parseSdkOptions(options);

      expect(result.sdkOptions.extraArgs?.["mcp-config"]).toBe(
        '{"mcpServers":{"server1":{"command":"cmd1"}}}',
      );
    });

    test("should merge multiple mcp-config flags with inline JSON", () => {
      // Simulates action prepending its config, then user providing their own
      const options: ClaudeOptions = {
        claudeArgs: `--mcp-config '{"mcpServers":{"github_comment":{"command":"node","args":["server.js"]}}}' --mcp-config '{"mcpServers":{"user_server":{"command":"custom","args":["run"]}}}'`,
      };

      const result = parseSdkOptions(options);

      const mcpConfig = JSON.parse(
        result.sdkOptions.extraArgs?.["mcp-config"] as string,
      );
      expect(mcpConfig.mcpServers).toHaveProperty("github_comment");
      expect(mcpConfig.mcpServers).toHaveProperty("user_server");
      expect(mcpConfig.mcpServers.github_comment.command).toBe("node");
      expect(mcpConfig.mcpServers.user_server.command).toBe("custom");
    });

    test("should merge three mcp-config flags", () => {
      const options: ClaudeOptions = {
        claudeArgs: `--mcp-config '{"mcpServers":{"server1":{"command":"cmd1"}}}' --mcp-config '{"mcpServers":{"server2":{"command":"cmd2"}}}' --mcp-config '{"mcpServers":{"server3":{"command":"cmd3"}}}'`,
      };

      const result = parseSdkOptions(options);

      const mcpConfig = JSON.parse(
        result.sdkOptions.extraArgs?.["mcp-config"] as string,
      );
      expect(mcpConfig.mcpServers).toHaveProperty("server1");
      expect(mcpConfig.mcpServers).toHaveProperty("server2");
      expect(mcpConfig.mcpServers).toHaveProperty("server3");
    });

    test("should handle mcp-config file path when no inline JSON exists", () => {
      const options: ClaudeOptions = {
        claudeArgs: `--mcp-config /tmp/user-mcp-config.json`,
      };

      const result = parseSdkOptions(options);

      expect(result.sdkOptions.extraArgs?.["mcp-config"]).toBe(
        "/tmp/user-mcp-config.json",
      );
    });

    test("should merge inline JSON configs when file path is also present", () => {
      // When action provides inline JSON and user provides a file path,
      // the inline JSON configs should be merged. The file path here is not
      // merged because /tmp/user-config.json does not exist, so this
      // exercises the read-failure fallback rather than proving file paths
      // in general can't be merged (see the "existing file" test below).
      const options: ClaudeOptions = {
        claudeArgs: `--mcp-config '{"mcpServers":{"github_comment":{"command":"node"}}}' --mcp-config '{"mcpServers":{"github_ci":{"command":"node"}}}' --mcp-config /tmp/user-config.json`,
      };

      const result = parseSdkOptions(options);

      // The inline JSON configs should be merged
      const mcpConfig = JSON.parse(
        result.sdkOptions.extraArgs?.["mcp-config"] as string,
      );
      expect(mcpConfig.mcpServers).toHaveProperty("github_comment");
      expect(mcpConfig.mcpServers).toHaveProperty("github_ci");
    });

    test("should merge an existing mcp-config file's servers with the action's inline config", () => {
      // Reproduces the real tag-mode shape (issue #1544): the action prepends
      // its own MCP config as inline JSON, then the user's --mcp-config points
      // at a real file on disk. Unlike the two tests above (which reference
      // nonexistent files and fall back to today's file-path passthrough),
      // this file exists and should be read and merged.
      const tempDir = mkdtempSync(join(tmpdir(), "mcp-config-test-"));
      const userConfigPath = join(tempDir, "user-mcp-config.json");
      try {
        writeFileSync(
          userConfigPath,
          JSON.stringify({
            mcpServers: {
              user_server: { command: "custom", args: ["run"] },
            },
          }),
        );

        const actionConfig = JSON.stringify({
          mcpServers: {
            github_comment: { command: "node", args: ["server.js"] },
          },
        });

        const options: ClaudeOptions = {
          claudeArgs: `--mcp-config '${actionConfig}' --mcp-config ${userConfigPath}`,
        };

        const result = parseSdkOptions(options);

        const mcpConfig = JSON.parse(
          result.sdkOptions.extraArgs?.["mcp-config"] as string,
        );
        expect(mcpConfig.mcpServers).toHaveProperty("github_comment");
        expect(mcpConfig.mcpServers).toHaveProperty("user_server");
        expect(mcpConfig.mcpServers.user_server.command).toBe("custom");
      } finally {
        rmSync(tempDir, { recursive: true, force: true });
      }
    });

    test("should fall back to passthrough when an existing mcp-config file has no mcpServers key", () => {
      const tempDir = mkdtempSync(join(tmpdir(), "mcp-config-test-"));
      const userConfigPath = join(tempDir, "no-mcp-servers.json");
      try {
        writeFileSync(userConfigPath, JSON.stringify({ notMcpServers: {} }));

        const actionConfig = JSON.stringify({
          mcpServers: {
            github_comment: { command: "node", args: ["server.js"] },
          },
        });

        const options: ClaudeOptions = {
          claudeArgs: `--mcp-config '${actionConfig}' --mcp-config ${userConfigPath}`,
        };

        const result = parseSdkOptions(options);

        const mcpConfig = JSON.parse(
          result.sdkOptions.extraArgs?.["mcp-config"] as string,
        );
        expect(mcpConfig.mcpServers).toHaveProperty("github_comment");
        expect(Object.keys(mcpConfig.mcpServers)).toHaveLength(1);
      } finally {
        rmSync(tempDir, { recursive: true, force: true });
      }
    });

    test("should fall back to passthrough (not corrupt the merge) when an existing mcp-config file's mcpServers is a string", () => {
      const tempDir = mkdtempSync(join(tmpdir(), "mcp-config-test-"));
      const userConfigPath = join(tempDir, "string-mcp-servers.json");
      try {
        writeFileSync(
          userConfigPath,
          JSON.stringify({ mcpServers: "not-an-object" }),
        );

        const actionConfig = JSON.stringify({
          mcpServers: {
            github_comment: { command: "node", args: ["server.js"] },
          },
        });

        const options: ClaudeOptions = {
          claudeArgs: `--mcp-config '${actionConfig}' --mcp-config ${userConfigPath}`,
        };

        const result = parseSdkOptions(options);

        const mcpConfig = JSON.parse(
          result.sdkOptions.extraArgs?.["mcp-config"] as string,
        );
        expect(mcpConfig.mcpServers).toHaveProperty("github_comment");
        // The corrupted-merge failure mode spreads the string char-by-char
        // into numeric keys ("0", "1", ...) - assert none of those exist.
        expect(mcpConfig.mcpServers).not.toHaveProperty("0");
        expect(mcpConfig.mcpServers).not.toHaveProperty("1");
      } finally {
        rmSync(tempDir, { recursive: true, force: true });
      }
    });

    test("should fall back to passthrough (not corrupt the merge) when an existing mcp-config file's mcpServers is an array", () => {
      const tempDir = mkdtempSync(join(tmpdir(), "mcp-config-test-"));
      const userConfigPath = join(tempDir, "array-mcp-servers.json");
      try {
        writeFileSync(
          userConfigPath,
          JSON.stringify({ mcpServers: ["not", "an", "object"] }),
        );

        const actionConfig = JSON.stringify({
          mcpServers: {
            github_comment: { command: "node", args: ["server.js"] },
          },
        });

        const options: ClaudeOptions = {
          claudeArgs: `--mcp-config '${actionConfig}' --mcp-config ${userConfigPath}`,
        };

        const result = parseSdkOptions(options);

        const mcpConfig = JSON.parse(
          result.sdkOptions.extraArgs?.["mcp-config"] as string,
        );
        expect(mcpConfig.mcpServers).toHaveProperty("github_comment");
        // The corrupted-merge failure mode spreads the array by index into
        // numeric keys ("0", "1", "2") - assert none of those exist.
        expect(mcpConfig.mcpServers).not.toHaveProperty("0");
        expect(mcpConfig.mcpServers).not.toHaveProperty("1");
        expect(mcpConfig.mcpServers).not.toHaveProperty("2");
      } finally {
        rmSync(tempDir, { recursive: true, force: true });
      }
    });

    test("should handle mcp-config with other flags", () => {
      const options: ClaudeOptions = {
        claudeArgs: `--mcp-config '{"mcpServers":{"server1":{}}}' --model claude-3-5-sonnet --mcp-config '{"mcpServers":{"server2":{}}}'`,
      };

      const result = parseSdkOptions(options);

      const mcpConfig = JSON.parse(
        result.sdkOptions.extraArgs?.["mcp-config"] as string,
      );
      expect(mcpConfig.mcpServers).toHaveProperty("server1");
      expect(mcpConfig.mcpServers).toHaveProperty("server2");
      expect(result.sdkOptions.extraArgs?.["model"]).toBeUndefined();
      expect(result.sdkOptions.model).toBe("claude-3-5-sonnet");
    });

    test("should handle real-world scenario: action config + user config", () => {
      // This is the exact scenario from the bug report
      const actionConfig = JSON.stringify({
        mcpServers: {
          github_comment: {
            command: "node",
            args: ["github-comment-server.js"],
          },
          github_ci: { command: "node", args: ["github-ci-server.js"] },
        },
      });
      const userConfig = JSON.stringify({
        mcpServers: {
          my_custom_server: { command: "python", args: ["server.py"] },
        },
      });

      const options: ClaudeOptions = {
        claudeArgs: `--mcp-config '${actionConfig}' --mcp-config '${userConfig}'`,
      };

      const result = parseSdkOptions(options);

      const mcpConfig = JSON.parse(
        result.sdkOptions.extraArgs?.["mcp-config"] as string,
      );
      // All servers should be present
      expect(mcpConfig.mcpServers).toHaveProperty("github_comment");
      expect(mcpConfig.mcpServers).toHaveProperty("github_ci");
      expect(mcpConfig.mcpServers).toHaveProperty("my_custom_server");
    });
  });

  describe("add-dir handling", () => {
    test("should accumulate multiple add-dir flags into additionalDirectories", () => {
      const options: ClaudeOptions = {
        claudeArgs: '--add-dir "/path/to/dir-a"\n--add-dir "/path/to/dir-b"',
      };

      const result = parseSdkOptions(options);

      expect(result.sdkOptions.additionalDirectories).toEqual([
        "/path/to/dir-a",
        "/path/to/dir-b",
      ]);
      expect(result.sdkOptions.extraArgs?.["add-dir"]).toBeUndefined();
    });

    test("should map a single add-dir flag to additionalDirectories", () => {
      const options: ClaudeOptions = {
        claudeArgs: '--add-dir "/path/to/dir"',
      };

      const result = parseSdkOptions(options);

      expect(result.sdkOptions.additionalDirectories).toEqual(["/path/to/dir"]);
      expect(result.sdkOptions.extraArgs?.["add-dir"]).toBeUndefined();
    });

    test("should preserve other extraArgs when extracting add-dir", () => {
      const options: ClaudeOptions = {
        claudeArgs: '--model "claude-3-5-sonnet" --add-dir "/path/to/dir"',
      };

      const result = parseSdkOptions(options);

      expect(result.sdkOptions.additionalDirectories).toEqual(["/path/to/dir"]);
      expect(result.sdkOptions.extraArgs?.["model"]).toBeUndefined();
      expect(result.sdkOptions.model).toBe("claude-3-5-sonnet");
      expect(result.sdkOptions.extraArgs?.["add-dir"]).toBeUndefined();
    });
  });

  describe("other extraArgs passthrough", () => {
    test("should pass through json-schema in extraArgs", () => {
      const options: ClaudeOptions = {
        claudeArgs: `--json-schema '{"type":"object"}'`,
      };

      const result = parseSdkOptions(options);

      expect(result.sdkOptions.extraArgs?.["json-schema"]).toBe(
        '{"type":"object"}',
      );
      expect(result.hasJsonSchema).toBe(true);
    });
  });

  describe("shell comment stripping", () => {
    test("should parse flags before and after a comment line", () => {
      const options: ClaudeOptions = {
        claudeArgs: "--model 'claude-haiku'\n# comment\n--allowed-tools 'Edit'",
      };

      const result = parseSdkOptions(options);

      expect(result.sdkOptions.extraArgs?.["model"]).toBeUndefined();
      expect(result.sdkOptions.model).toBe("claude-haiku");
      expect(result.sdkOptions.allowedTools).toEqual(["Edit"]);
    });

    test("should parse flags correctly when no comments are present", () => {
      const options: ClaudeOptions = {
        claudeArgs: "--model 'claude-haiku'",
      };

      const result = parseSdkOptions(options);

      expect(result.sdkOptions.extraArgs?.["model"]).toBeUndefined();
      expect(result.sdkOptions.model).toBe("claude-haiku");
    });

    test("should not strip inline # that appears inside a quoted value", () => {
      const options: ClaudeOptions = {
        claudeArgs: "--model 'claude-haiku' --prompt 'use color #ff0000'",
      };

      const result = parseSdkOptions(options);

      expect(result.sdkOptions.extraArgs?.["model"]).toBeUndefined();
      expect(result.sdkOptions.model).toBe("claude-haiku");
      expect(result.sdkOptions.extraArgs?.["prompt"]).toBe("use color #ff0000");
    });
  });

  describe("model handling", () => {
    test("should map --model from claudeArgs to sdkOptions.model", () => {
      const options: ClaudeOptions = {
        claudeArgs: "--model claude-haiku-4-5-20251001",
      };

      const result = parseSdkOptions(options);

      expect(result.sdkOptions.model).toBe("claude-haiku-4-5-20251001");
      expect(result.sdkOptions.extraArgs?.["model"]).toBeUndefined();
    });

    test("should prefer direct model option over --model from claudeArgs", () => {
      const options: ClaudeOptions = {
        model: "claude-sonnet-4-6",
        claudeArgs: "--model claude-haiku-4-5-20251001",
      };

      const result = parseSdkOptions(options);

      expect(result.sdkOptions.model).toBe("claude-sonnet-4-6");
      expect(result.sdkOptions.extraArgs?.["model"]).toBeUndefined();
    });
  });

  describe("max turns handling", () => {
    test("should map --max-turns from claudeArgs to sdkOptions.maxTurns", () => {
      const options: ClaudeOptions = {
        claudeArgs: "--max-turns 60",
      };

      const result = parseSdkOptions(options);

      expect(result.sdkOptions.maxTurns).toBe(60);
      expect(result.sdkOptions.extraArgs?.["max-turns"]).toBeUndefined();
    });

    test("should prefer the direct maxTurns option", () => {
      const options: ClaudeOptions = {
        maxTurns: "25",
        claudeArgs: "--max-turns 60",
      };

      const result = parseSdkOptions(options);

      expect(result.sdkOptions.maxTurns).toBe(25);
      expect(result.sdkOptions.extraArgs?.["max-turns"]).toBeUndefined();
    });
  });

  describe("environment variables passthrough", () => {
    test("should include OTEL environment variables in sdkOptions.env", () => {
      // Set up test environment variables
      const originalEnv = { ...process.env };
      process.env.CLAUDE_CODE_ENABLE_TELEMETRY = "1";
      process.env.OTEL_METRICS_EXPORTER = "otlp";
      process.env.OTEL_LOGS_EXPORTER = "otlp";
      process.env.OTEL_EXPORTER_OTLP_PROTOCOL = "http/json";
      process.env.OTEL_EXPORTER_OTLP_ENDPOINT = "https://example.com";
      process.env.OTEL_EXPORTER_OTLP_HEADERS =
        "Authorization=Bearer test-token";
      process.env.OTEL_METRIC_EXPORT_INTERVAL = "10000";
      process.env.OTEL_LOGS_EXPORT_INTERVAL = "5000";
      process.env.OTEL_RESOURCE_ATTRIBUTES = "department=test";

      try {
        const options: ClaudeOptions = {};
        const result = parseSdkOptions(options);

        // Verify OTEL env vars are passed through to sdkOptions.env
        expect(result.sdkOptions.env?.CLAUDE_CODE_ENABLE_TELEMETRY).toBe("1");
        expect(result.sdkOptions.env?.OTEL_METRICS_EXPORTER).toBe("otlp");
        expect(result.sdkOptions.env?.OTEL_LOGS_EXPORTER).toBe("otlp");
        expect(result.sdkOptions.env?.OTEL_EXPORTER_OTLP_PROTOCOL).toBe(
          "http/json",
        );
        expect(result.sdkOptions.env?.OTEL_EXPORTER_OTLP_ENDPOINT).toBe(
          "https://example.com",
        );
        expect(result.sdkOptions.env?.OTEL_EXPORTER_OTLP_HEADERS).toBe(
          "Authorization=Bearer test-token",
        );
        expect(result.sdkOptions.env?.OTEL_METRIC_EXPORT_INTERVAL).toBe(
          "10000",
        );
        expect(result.sdkOptions.env?.OTEL_LOGS_EXPORT_INTERVAL).toBe("5000");
        expect(result.sdkOptions.env?.OTEL_RESOURCE_ATTRIBUTES).toBe(
          "department=test",
        );
      } finally {
        // Restore original environment
        process.env = originalEnv;
      }
    });

    test("should set CLAUDE_CODE_ENTRYPOINT in sdkOptions.env", () => {
      const options: ClaudeOptions = {};
      const result = parseSdkOptions(options);

      expect(result.sdkOptions.env?.CLAUDE_CODE_ENTRYPOINT).toBe(
        "claude-code-github-action",
      );
    });

    test("should strip ACTIONS_ID_TOKEN_REQUEST_URL and ACTIONS_ID_TOKEN_REQUEST_TOKEN from env", () => {
      const originalEnv = { ...process.env };
      process.env.ACTIONS_ID_TOKEN_REQUEST_URL =
        "https://token.actions.githubusercontent.com";
      process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN = "secret-token-value";

      try {
        const options: ClaudeOptions = {};
        const result = parseSdkOptions(options);

        expect(
          result.sdkOptions.env?.ACTIONS_ID_TOKEN_REQUEST_URL,
        ).toBeUndefined();
        expect(
          result.sdkOptions.env?.ACTIONS_ID_TOKEN_REQUEST_TOKEN,
        ).toBeUndefined();
      } finally {
        process.env = originalEnv;
      }
    });

    test("should strip ALL_INPUTS from env", () => {
      const originalEnv = { ...process.env };
      process.env.ALL_INPUTS = JSON.stringify({
        anthropic_api_key: "sk-ant-test-key",
        github_token: "ghp_test_token",
      });

      try {
        const options: ClaudeOptions = {};
        const result = parseSdkOptions(options);

        expect(result.sdkOptions.env?.ALL_INPUTS).toBeUndefined();
      } finally {
        process.env = originalEnv;
      }
    });
  });
});

describe("fallbackPermissionMode", () => {
  const fallback = (claudeArgs: string) =>
    parseSdkOptions({ claudeArgs, fallbackPermissionMode: "acceptEdits" })
      .fallbackPermissionMode;

  test("applies when auto mode is the mode asked for", () => {
    expect(fallback("--permission-mode auto")).toBe("acceptEdits");
  });

  test("applies when a later flag asks for auto mode", () => {
    expect(fallback("--permission-mode default --permission-mode auto")).toBe(
      "acceptEdits",
    );
  });

  test("does not override a mode set after auto", () => {
    expect(
      fallback("--permission-mode auto --permission-mode default"),
    ).toBeUndefined();
  });

  test("does not override a mode set with an equals sign", () => {
    expect(
      fallback("--permission-mode auto --permission-mode=default"),
    ).toBeUndefined();
  });

  test("applies when auto mode is set with an equals sign", () => {
    expect(fallback("--permission-mode=auto")).toBe("acceptEdits");
    expect(fallback("--permission-mode default --permission-mode=auto")).toBe(
      "acceptEdits",
    );
  });

  test("does not apply with no mode", () => {
    expect(fallback("--model x")).toBeUndefined();
  });

  test("is unset unless the caller asks for it", () => {
    expect(
      parseSdkOptions({ claudeArgs: "--permission-mode auto" })
        .fallbackPermissionMode,
    ).toBeUndefined();
  });
});
