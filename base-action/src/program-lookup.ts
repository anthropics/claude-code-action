const SETTING = "NoDefaultCurrentDirectoryInExePath";

let isSetByAction = false;

/** Windows otherwise looks for programs in the current directory before PATH. */
export function findProgramsOnPathOnly(platform = process.platform): void {
  if (platform !== "win32" || process.env[SETTING] !== undefined) return;
  process.env[SETTING] = "1";
  isSetByAction = true;
}

/**
 * Leaves that setting out of the session's environment, unless the workflow set it. It is
 * for the programs the action starts itself, and Claude Code decides about its own.
 */
export function withoutProgramLookup(
  env: Record<string, string | undefined>,
): Record<string, string | undefined> {
  const { [SETTING]: _, ...rest } = env;
  return isSetByAction ? rest : env;
}
