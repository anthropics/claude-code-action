import { execFileSync } from "child_process";
import { existsSync, lstatSync, readFileSync } from "fs";
import { join, posix, sep } from "path";

const REVIEW_COPIES = ".claude-pr";
// pinRestoredPaths in session-guard.ts writes this, and scripts/git-commit.sh reads it too.
const RESTORED_PATHS = join(import.meta.dir, "../../scripts/.restored-paths");

/** File systems can ignore case, and how a character is encoded. */
const fold = (path: string): string => path.normalize("NFKC").toLowerCase();

const isSameOrInside = (path: string, parent: string): boolean =>
  `${fold(path)}/`.startsWith(`${fold(parent)}/`);

/** Whether a path matches one of the two forms of pathspec that pinRestoredPaths writes. */
function matches(path: string, pathspec: string, orHolds: boolean): boolean {
  const name = pathspec.replace(/^:\([^)]*\)/, "");
  return name.startsWith("**/")
    ? fold(posix.basename(path)) === fold(name.slice("**/".length))
    : isSameOrInside(path, name) || (orHolds && isSameOrInside(name, path));
}

/**
 * The filter whose program git would run to store a file, other than Git LFS. The session
 * can edit .gitattributes, so this also counts the filters that files have without that.
 */
function filtersByPath(paths: string[], repoDir: string): Map<string, string> {
  // In a container, the checkout can belong to another user. These commands only read.
  const options = ["-c", "core.fsmonitor=false", "-c", "safe.directory=*"];
  const git = (args: string[], input?: string): string =>
    execFileSync("git", [...options, ...args], {
      cwd: repoDir,
      encoding: "utf8",
      input,
      stdio: "pipe",
      maxBuffer: Infinity,
      env: { ...process.env, LC_ALL: "C" },
    });
  const attributes = (source: string[]): string[] =>
    git(
      ["check-attr", ...source, "-z", "--stdin", "filter"],
      paths.map((path) => `${path}\0`).join(""),
    )
      .split("\0")
      .slice(0, -1);
  let fields: string[];
  try {
    fields = [...attributes([]), ...attributes(["--cached"])];
  } catch (error) {
    // Commits through the API don't need a checkout, or git.
    const { code, message } = error as { code?: string; message?: string };
    if (code === "ENOENT" || /not a git repository/.test(message ?? "")) {
      return new Map();
    }
    throw new Error("Could not check these files for git filters");
  }
  try {
    fields.push(...attributes(["--source=HEAD"]));
  } catch {
    // Git before 2.40 can't do this, and there can be no commit yet.
  }
  const hasProgram = (filter: string): boolean =>
    ["clean", "process"].some((key) => {
      try {
        return git(["config", `filter.${filter}.${key}`]).trim() !== "";
      } catch (error) {
        if ((error as { status?: number }).status === 1) return false; // Not set
        throw new Error("Could not check these files for git filters");
      }
    });
  const programs = new Map<string, boolean>();
  const filters = new Map<string, string>();
  // Each is a path, the attribute's name and its value
  for (let i = 0; i + 2 < fields.length; i += 3) {
    const filter = fields[i + 2]!;
    if (!programs.has(filter)) {
      programs.set(filter, filter !== "lfs" && hasProgram(filter));
    }
    if (programs.get(filter)) filters.set(fields[i]!, filter);
  }
  return filters;
}

/**
 * Stops a commit through the API from having what a commit with git leaves out or stores
 * differently: files that the action took from another branch, its copies of the pull
 * request's config, and files that a filter changes, for example by encrypting them.
 *
 * @param paths - Relative to the repository. For a link, also where it leads.
 */
export function checkCommitPaths(
  paths: string[],
  { repoDir = "", restoredPathsFile = RESTORED_PATHS, isDelete = false } = {},
): void {
  const names = paths.map((path) => path.split(sep).join("/"));
  const refuse = (refused: string[], reason: string): void => {
    if (refused.length > 0) {
      throw new Error(
        `${refused.join(", ")} can't be committed: ${reason} Nothing was committed. Leave these out and try again.`,
      );
    }
  };

  if (!isDelete) {
    refuse(
      names.filter((name) => isSameOrInside(name, REVIEW_COPIES)),
      "the action made these copies for reading.",
    );
  }
  const restored = existsSync(restoredPathsFile)
    ? readFileSync(restoredPathsFile, "utf8").split("\n").filter(Boolean)
    : [];
  refuse(
    names.filter((name) =>
      restored.some((spec) => matches(name, spec, isDelete)),
    ),
    "the action took them from another branch for this run.",
  );
  if (isDelete) {
    // Any directory can hold one of the files that a pattern names.
    refuse(
      names.filter(
        (name) =>
          restored.some((spec) => spec.includes("**/")) &&
          lstatSync(join(repoDir, name), {
            throwIfNoEntry: false,
          })?.isDirectory(),
      ),
      "it is a directory, so delete its files by name.",
    );
    return;
  }
  const filters = filtersByPath(names, repoDir);
  refuse(
    names.filter((name) => filters.has(name)),
    "a git filter changes what is stored for them, and commits through the API don't apply it.",
  );
}
