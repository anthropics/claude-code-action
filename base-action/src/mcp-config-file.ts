import * as core from "@actions/core";
import { mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

type ExtraArgs = Record<string, string | null>;

const FLAG = "mcp-config";

// Like the CLI, which takes anything else as the path of a file
function isJson(value: string): boolean {
  try {
    return value.trim().startsWith("{") && !!JSON.parse(value);
  } catch {
    return false;
  }
}

const hasCustomExecutable = () =>
  !!process.env.INPUT_PATH_TO_CLAUDE_CODE_EXECUTABLE;

// Text from people without write access can reach these runs
const isOpenToOthers = () =>
  !!process.env.ALLOWED_NON_WRITE_USERS || !!process.env.ALLOWED_BOTS;

/**
 * Moves the configuration of MCP servers, which can hold tokens, out of Claude Code's
 * arguments to a file. Call remove once Claude Code has read it.
 */
export function moveMcpConfigToFile(extraArgs: ExtraArgs | undefined): {
  extraArgs: ExtraArgs | undefined;
  remove: () => void;
} {
  // A wrapper can run Claude Code as another user or in a container, where it can't read
  // the action's files.
  const mustStay = hasCustomExecutable() && !isOpenToOthers();
  if (!extraArgs || mustStay) return { extraArgs, remove: () => {} };

  let directory: string | undefined;
  const remove = () => {
    try {
      if (directory) rmSync(directory, { recursive: true, force: true });
      process.off("exit", remove);
    } catch {
      core.warning("Could not delete the file that holds the MCP config");
    }
  };

  let count = 0;
  const toFile = (value: string): string => {
    if (!isJson(value)) return value;
    if (!directory) {
      const temp = process.env.RUNNER_TEMP || tmpdir();
      directory = mkdtempSync(join(temp, "claude-mcp-config-"));
      process.on("exit", remove); // A cancelled run only gets here
    }
    const file = join(directory, `mcp-config-${count++}.json`);
    writeFileSync(file, value, { mode: 0o600 });
    return file;
  };

  try {
    const entries = Object.entries(extraArgs).map(([flag, value]) => {
      if (flag === FLAG && value) return [flag, toFile(value)];
      // Written as --mcp-config={...}
      const isInline = flag.startsWith(`${FLAG}=`);
      return isInline
        ? [`${FLAG}=${toFile(flag.slice(FLAG.length + 1))}`, value]
        : [flag, value];
    });
    if (directory && hasCustomExecutable()) {
      core.warning(
        "With allowed_non_write_users or allowed_bots, the executable in path_to_claude_code_executable has to be able to read the MCP config from a file in RUNNER_TEMP. If it runs Claude Code as another user or in a container, MCP servers may not start.",
      );
    }
    return { extraArgs: Object.fromEntries(entries), remove };
  } catch {
    remove();
    core.warning(
      "Could not write the MCP config to a file, so it is in Claude Code's arguments",
    );
    return { extraArgs, remove: () => {} };
  }
}
