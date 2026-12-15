import * as core from "@actions/core";
import { mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

type ExtraArgs = Record<string, string | null>;

const FLAG = "mcp-config";

/**
 * Moves the configuration of MCP servers, which can hold tokens, out of Claude Code's
 * arguments to a file. Call remove once Claude Code has read it.
 */
export function moveMcpConfigToFile(extraArgs: ExtraArgs | undefined): {
  extraArgs: ExtraArgs | undefined;
  remove: () => void;
} {
  let directory: string | undefined;
  const remove = () => {
    process.off("exit", remove);
    try {
      if (directory) rmSync(directory, { recursive: true, force: true });
    } catch {
      core.warning("Could not delete the file that holds the MCP config");
    }
  };

  let count = 0;
  const toFile = (value: string): string => {
    // It can also be the path of a file
    if (!value.trim().startsWith("{")) return value;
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
    const entries = Object.entries(extraArgs ?? {}).map(([flag, value]) => {
      if (flag === FLAG && value) return [flag, toFile(value)];
      // Written as --mcp-config={...}
      const inline = flag.startsWith(`${FLAG}=`);
      return inline
        ? [`${FLAG}=${toFile(flag.slice(FLAG.length + 1))}`, value]
        : [flag, value];
    });
    return {
      extraArgs: extraArgs && (Object.fromEntries(entries) as ExtraArgs),
      remove,
    };
  } catch (error) {
    remove();
    throw error;
  }
}
