import { realpathSync } from "fs";
import { resolve, sep } from "path";

/** The form that Claude Code's permission rules take for an absolute path. */
export function toRulePath(directory: string): string {
  const path =
    sep === "\\"
      ? directory
          .replaceAll("\\", "/")
          .replace(/^([a-z]):/i, (_, drive) => `/${drive.toLowerCase()}`)
      : directory;
  return `/${path.replace(/[\\*?[\]]/g, "\\$&")}`;
}

/** Rules that keep Claude's file tools from reading what is in a directory. */
export function denyReadRules(directory: string, files: string): string[] {
  const directories = new Set([resolve(directory)]);
  try {
    directories.add(realpathSync(directory));
  } catch {
    // It doesn't exist yet
  }
  return [...directories].map((path) => `Read(${toRulePath(path)}/${files})`);
}
