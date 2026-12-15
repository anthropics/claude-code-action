import { closeSync, fstatSync, readFileSync } from "fs";

/**
 * Takes in the variables that action.yml passes through a pipe, which keeps them out of
 * the environment that the process starts with. Returns whether it got any.
 */
export function readPrivateEnv(): boolean {
  const fd = Number(process.env.ACTION_PRIVATE_ENV_FD);
  delete process.env.ACTION_PRIVATE_ENV_FD;
  if (!fd) return false;
  let entries: string;
  try {
    // Where a wrapper closed the pipe, the number can be that of a file of Bun's own,
    // such as /dev/urandom, which never ends.
    if (!fstatSync(fd).isFIFO()) throw new Error("not a pipe");
    entries = readFileSync(fd, "utf8");
    closeSync(fd);
  } catch {
    throw new Error(
      "The action's inputs could not be read from its script. If path_to_bun_executable is a wrapper for Bun, it must leave open file descriptors as they are.",
    );
  }
  for (const entry of entries.split("\0")) {
    const end = entry.indexOf("=");
    const value = entry.slice(end + 1);
    if (end > 0 && value) process.env[entry.slice(0, end)] = value;
  }
  return entries !== "";
}
