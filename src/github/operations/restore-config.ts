import * as core from "@actions/core";
import { execFileSync } from "child_process";
import { randomUUID } from "crypto";
import {
  appendFileSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "fs";
import { dirname, join, posix, relative, sep } from "path";
import { fetchDepthArgs } from "./fetch-depth";

// Paths that are both PR-controllable and read from cwd at CLI startup.
//
// Deliberately excluded from the CLI's broader auto-edit blocklist:
//   .git/        — not tracked by git; PR commits cannot place files there.
//                  Restoring it would also undo the PR checkout entirely.
//   .gitconfig   — git reads ~/.gitconfig and .git/config, never cwd/.gitconfig.
//   .bashrc etc. — shells source these from $HOME; checkout cannot reach $HOME.
//   .vscode/.idea— IDE config; nothing in the CLI's startup path reads them.
export const SENSITIVE_PATHS = [
  ".claude",
  ".mcp.json",
  ".claude.json",
  ".gitmodules",
  ".ripgreprc",
  "CLAUDE.md",
  "CLAUDE.local.md",
  "AGENTS.md",
  ".husky",
];

const CLAUDE_PR_EXCLUDE_PATTERN = "/.claude-pr/";

function isSameOrInside(child: string, parent: string): boolean {
  return child === parent || child.startsWith(`${parent}${sep}`);
}

// Repository paths (relative to cwd, `/`-separated) that a link may resolve
// to: `files` are tracked files whose working-tree content is unchanged from
// HEAD, `dirs` are directories that contain at least one tracked file.
type TrackedPaths = { files: Set<string>; dirs: Set<string> };

// Built from the superproject only: `git ls-files` reports a submodule as a
// single entry, so paths inside a checked-out submodule are in neither set and
// links into one are recorded as placeholders.
function listTrackedPaths(): TrackedPaths {
  const gitPathList = (args: string[]) =>
    execFileSync("git", args, {
      encoding: "utf8",
      maxBuffer: Infinity,
      // Git's warnings can name files.
      stdio: ["ignore", "pipe", "pipe"],
    })
      .split("\0")
      .filter(Boolean);
  const modified = new Set(
    gitPathList([
      "diff",
      "--name-only",
      "-z",
      "--relative",
      "--ignore-submodules",
      "HEAD",
      "--",
    ]),
  );
  const tracked: TrackedPaths = { files: new Set(), dirs: new Set() };
  for (const file of gitPathList(["ls-files", "-z"])) {
    if (!modified.has(file)) {
      tracked.files.add(file);
    }
    for (
      let dir = posix.dirname(file);
      dir !== "." && !tracked.dirs.has(dir);
      dir = posix.dirname(dir)
    ) {
      tracked.dirs.add(dir);
    }
  }
  return tracked;
}

// The snapshot is scoped to tracked repository content and never contains
// links. An entry is copied with its content only when all of these hold:
//   1. its real target (through any links) lies inside the working tree;
//   2. no component of the target's path inside the tree is `.git`, and the
//      target is not inside the snapshot directory itself;
//   3. the target does not contain a directory already on the entry's own
//      path (which would recurse);
//   4. if the entry is reached through a link (it is one, or a directory above
//      it inside the sensitive path is), a file target must be tracked in the
//      checkout with its content unchanged from HEAD, and a directory target
//      must contain at least one tracked file (see listTrackedPaths). Directory
//      targets that pass are descended into and their children are checked
//      individually.
// Files and directories at their literal, non-linked location are unaffected
// by rule 4 and are copied as-is. Every other entry — targets outside the
// tree, dangling or looping links, git metadata, submodule contents, untracked
// or locally modified files reached through a link — is recorded as a
// placeholder file (see recordPlaceholder), so nothing in the snapshot
// resolves anywhere else.
function shouldSnapshotContent(
  entryPath: string,
  workTreeRealPath: string,
  tracked: TrackedPaths,
): boolean {
  try {
    const targetRealPath = realpathSync(entryPath);
    if (!isSameOrInside(targetRealPath, workTreeRealPath)) {
      return false;
    }
    const targetParts = relative(workTreeRealPath, targetRealPath).split(sep);
    if (targetParts.includes(".git") || targetParts[0] === ".claude-pr") {
      return false;
    }
    for (let dir = dirname(entryPath); ; dir = dirname(dir)) {
      if (isSameOrInside(realpathSync(dir), targetRealPath)) {
        return false;
      }
      if (dir === dirname(dir)) {
        break;
      }
    }
    const literalPath = join(
      workTreeRealPath,
      relative(process.cwd(), entryPath),
    );
    if (targetRealPath === literalPath) {
      return true;
    }
    const targetRepoPath = targetParts.join("/");
    return statSync(targetRealPath).isDirectory()
      ? tracked.dirs.has(targetRepoPath)
      : tracked.files.has(targetRepoPath);
  } catch {
    return false;
  }
}

// Writes a short regular file at `dest` describing the entry that was left
// out, so the snapshot records that something was there without linking to it.
function recordPlaceholder(src: string, dest: string): void {
  console.warn(
    `Snapshot: ${src} not included in snapshot; recording a placeholder`,
  );
  let description = "is not included in this snapshot";
  try {
    description = `was a symbolic link to ${JSON.stringify(readlinkSync(src))}; the link target is not included in this snapshot`;
  } catch {
    // Not a link (or no longer present).
  }
  mkdirSync(dirname(dest), { recursive: true });
  writeFileSync(dest, `Snapshot placeholder: ${src} ${description}.\n`);
}

/**
 * Copies a sensitive path into the review snapshot. Entries that pass the
 * check above are copied dereferenced (reviewers see the effective content);
 * every other entry is recorded as a placeholder file, never as a link.
 * Applies per entry, including links nested inside a real directory.
 */
function snapshotSensitivePath(
  src: string,
  dest: string,
  workTreeRealPath: string,
  tracked: TrackedPaths,
): void {
  const excluded: Array<{ src: string; dest: string }> = [];
  const keepOrExclude =
    (keep: (entry: string) => boolean) =>
    (entrySrc: string, entryDest: string) => {
      if (keep(entrySrc)) {
        return true;
      }
      excluded.push({ src: entrySrc, dest: entryDest });
      return false;
    };
  try {
    cpSync(src, dest, {
      recursive: true,
      dereference: true,
      filter: keepOrExclude((entry) =>
        shouldSnapshotContent(entry, workTreeRealPath, tracked),
      ),
    });
  } catch (error) {
    // Dangling links are normally caught by the filter above. If a target
    // disappears between that check and the copy, the dereferencing copy
    // throws ENOENT; start over without following links, recording every link
    // as a placeholder, instead of failing the restore.
    if (
      !(error instanceof Error && "code" in error && error.code === "ENOENT")
    ) {
      throw error;
    }
    rmSync(dest, { recursive: true, force: true });
    excluded.length = 0;
    cpSync(src, dest, {
      recursive: true,
      filter: keepOrExclude((entry) => !lstatSync(entry).isSymbolicLink()),
    });
  }

  for (const entry of excluded) {
    recordPlaceholder(entry.src, entry.dest);
  }
}

/** File systems can ignore case. */
const isPackageJson = (name: Buffer): boolean =>
  /^package\.json$/i.test(name.toString().normalize("NFKC"));

const isTaken = (path: Buffer): boolean =>
  lstatSync(path, { throwIfNoEntry: false }) !== undefined;

function freePath(path: Buffer): Buffer {
  for (let i = 2; ; i++) {
    const free = Buffer.concat([path, Buffer.from(`-${i}`)]);
    if (!isTaken(free)) return free;
  }
}

/**
 * The path for a review copy. A package.json gets another name, so that npm doesn't take
 * it for one of this repository's packages. It always gets the same one: another file
 * that has it makes way. Nothing that is there is lost.
 */
export function reviewCopyPath(path: Buffer, content?: Buffer): Buffer {
  const isRenamed = isPackageJson(path.subarray(path.lastIndexOf("/") + 1));
  const copy = isRenamed ? Buffer.concat([path, Buffer.from(".txt")]) : path;
  if (!isTaken(copy)) return copy;
  if (
    content &&
    lstatSync(copy).isFile() &&
    readFileSync(copy).equals(content)
  ) {
    return copy;
  }
  if (!isRenamed) return freePath(copy);
  renameSync(copy, freePath(copy));
  return copy;
}

/** Gives the review copies in a directory that need another name that name. */
function renamePackageJsonCopies(dir: Buffer): void {
  const pathOf = (name: Buffer) => Buffer.concat([dir, Buffer.from("/"), name]);
  for (const name of readdirSync(dir, { encoding: "buffer" })) {
    if (!isPackageJson(name)) continue;
    const path = pathOf(name);
    try {
      renameSync(path, reviewCopyPath(path));
    } catch {
      // The new name can be too long.
      core.warning("Left out a package.json from the copies for review");
      rmSync(path, { recursive: true, force: true });
    }
  }
  for (const name of readdirSync(dir, { encoding: "buffer" })) {
    const path = pathOf(name);
    if (lstatSync(path).isDirectory()) renamePackageJsonCopies(path);
  }
}

export function ensureClaudePrExcludedFromGit(): void {
  const excludePath = execFileSync(
    "git",
    ["rev-parse", "--git-path", "info/exclude"],
    { encoding: "utf8" },
  ).trim();

  const excludeContents = existsSync(excludePath)
    ? readFileSync(excludePath, "utf8")
    : "";

  if (excludeContents.split(/\r?\n/).includes(CLAUDE_PR_EXCLUDE_PATTERN)) {
    return;
  }

  mkdirSync(dirname(excludePath), { recursive: true });

  const prefix =
    excludeContents.length === 0 || excludeContents.endsWith("\n") ? "" : "\n";
  appendFileSync(excludePath, `${prefix}${CLAUDE_PR_EXCLUDE_PATTERN}\n`);
}

function headHistoryLength(): number {
  const head = execFileSync("git", ["rev-parse", "--verify", "HEAD^{commit}"], {
    encoding: "utf8",
  }).trim();
  return Number(
    execFileSync("git", ["rev-list", "--count", head, "--"], {
      encoding: "utf8",
    }),
  );
}

/**
 * Fetching a branch into a shallow checkout cuts HEAD's history at that branch's tip if
 * it is in there. Returns a function that fetches HEAD's history again if it was cut
 * since. No path from HEAD is longer than its number of commits.
 */
export function keepHeadHistory(): () => void {
  const before = headHistoryLength();
  return () => {
    if (headHistoryLength() >= before) return;
    try {
      const head = execFileSync("git", ["rev-parse", "HEAD"], {
        encoding: "utf8",
      }).trim();
      fetchRef(head, before);
    } catch {
      // For example, a commit that an earlier step made isn't on the remote.
      core.warning(
        "Could not fetch the checked-out history again, so comparing with the base branch can fail.",
      );
    }
  };
}

function fetchRef(ref: string, depth: number): void {
  // --no-recurse-submodules: a .gitmodules file must not start a submodule fetch,
  // whatever fetch.recurseSubmodules says.
  execFileSync(
    "git",
    [
      "fetch",
      "origin",
      ref,
      ...fetchDepthArgs(depth),
      // Following tags would cut a shallow history at each tag it fetches.
      "--no-tags",
      "--no-recurse-submodules",
    ],
    {
      stdio: "inherit",
      env: process.env,
    },
  );
}

export function fetchBranch(branch: string): void {
  // In full, so that a tag of the same name isn't fetched instead and the
  // remote-tracking branch is updated whatever the checkout's refspec covers.
  fetchRef(`+refs/heads/${branch}:refs/remotes/origin/${branch}`, 1);
}

// A .gitattributes that a sparse checkout leaves out stays marked as left out while
// useAttributesFrom has one on disk.
const KEEP_SPARSE = ["-c", "sparse.expectFilesOutsideOfPatterns=true"];

// File names can be any bytes. Latin-1 keeps each one intact.
function gitBytes(args: string[], input = ""): Buffer {
  return execFileSync("git", [...KEEP_SPARSE, ...args], {
    input: Buffer.from(input, "latin1"),
    stdio: ["pipe", "pipe", "pipe"],
    maxBuffer: Infinity,
  });
}

const listSensitive = (args: string[], paths = SENSITIVE_PATHS): string[] =>
  gitBytes([...args, "-z", "--", ...paths])
    .toString("latin1")
    .split("\0")
    .filter(Boolean);

const isAttributesFile = (path: string): boolean =>
  path.endsWith("/.gitattributes");

/** The filter that git applies to each file. */
function filtersOf(paths: string[]): Map<string, string> {
  if (paths.length === 0) return new Map();
  const fields = gitBytes(
    ["check-attr", "-z", "--stdin", "filter"],
    paths.map((path) => `${path}\0`).join(""),
  )
    .toString("latin1")
    .split("\0");
  // "<path> filter <value>", each ended by a NUL
  return new Map(
    paths.map((_, i) => [fields[i * 3]!, fields[i * 3 + 2]!] as const),
  );
}

// What check-attr prints if a file has no filter, and also if its filter has that name.
const MAYBE_NO_FILTER = ["unspecified", "unset", "set"];

/** Whether git runs a program that can change files as it writes them. */
function changesFiles(filter: string): boolean {
  return ["smudge", "process"].some((key) => {
    try {
      const command = gitBytes(["config", "--get", `filter.${filter}.${key}`]);
      return !["", "cat"].includes(command.toString().trim());
    } catch {
      return false;
    }
  });
}

/**
 * Whether a filter changed a file, beyond the conversions that git does itself, such
 * as of line endings. The attributes that it was written with must be in place.
 */
function isChangedByFilter(path: string, oid: string, filter: string): boolean {
  const content = readFileSync(Buffer.from(path, "latin1"));
  if (content.equals(gitBytes(["cat-file", "blob", oid]))) return false;

  const [name, file] = [filter, path].map((text) => {
    const bytes = Buffer.from(text, "latin1");
    // Arguments can't hold other bytes.
    return bytes.equals(Buffer.from(bytes.toString()))
      ? bytes.toString()
      : undefined;
  });
  if (name === undefined) return true;
  if (!changesFiles(name)) return false;
  // For -c, the name ends at the first "=", so this filter can't be turned off.
  if (file === undefined || name.includes("=")) return true;

  const prefix = gitBytes(["rev-parse", "--show-prefix"])
    .toString()
    .replace(/\r?\n$/, "");
  const unfiltered = gitBytes([
    ...["smudge=", "process=", "required=false"].flatMap((setting) => [
      "-c",
      `filter.${name}.${setting}`,
    ]),
    "cat-file",
    "--filters",
    `--path=${prefix}${file}`,
    oid,
  ]);
  return !content.equals(unfiltered);
}

/**
 * The restored files that the base branch's filters changed, with their filters. Its
 * attributes must be in place.
 */
function filesChangedByFilters(ref: string): Map<string, string> {
  const files = listSensitive(["ls-tree", "-r", ref]).flatMap((entry) => {
    const [info = "", path = ""] = entry.split(/\t(.*)/s);
    const [mode = "", , oid = ""] = info.split(" ");
    return mode.startsWith("100") &&
      lstatSync(Buffer.from(path, "latin1"), {
        throwIfNoEntry: false,
      })?.isFile()
      ? [{ path, oid }]
      : [];
  });
  const filters = filtersOf(files.map(({ path }) => path));
  // Git LFS keeps large files elsewhere, so what it writes isn't secret.
  const notSecret = [
    "lfs",
    ...MAYBE_NO_FILTER.filter((name) => !changesFiles(name)),
  ];
  return new Map(
    files.flatMap(({ path, oid }) => {
      const filter = filters.get(path)!;
      return !notSecret.includes(filter) && isChangedByFilter(path, oid, filter)
        ? [[path, filter] as const]
        : [];
    }),
  );
}

/**
 * Whether git reads attributes for any of the files from a .gitattributes that is only
 * in the index. `git add` drops those in the folders that it covers, so one that covers
 * some folders can leave any mix of them. It keeps those that a sparse checkout leaves
 * out, which aren't listed here.
 */
function hasDroppableAttributes(paths: string[]): boolean {
  return gitBytes([
    "ls-files",
    "--deleted",
    "-z",
    "--",
    ":(top,glob)**/.gitattributes",
  ])
    .toString("latin1")
    .split("\0")
    .filter(Boolean)
    .map((file) => posix.dirname(file))
    .some((dir) =>
      paths.some(
        (path) =>
          posix.relative(dir, posix.dirname(path)).split("/")[0] !== "..",
      ),
    );
}

/**
 * Throws if git could now store a file that the base branch's filter changed, as one
 * that decrypts does, without that filter.
 */
function checkFilters(baseBranch: string, changed: Map<string, string>): void {
  const paths = [...changed.keys()];
  if (paths.length === 0) return;
  const unclear = MAYBE_NO_FILTER.find((name) =>
    [...changed.values()].includes(name),
  );
  if (unclear) {
    throw new Error(
      `${baseBranch} uses a filter named "${unclear}" for Claude's config. Git reports that name for files without a filter too, so this can't check that a commit would use the filter. Give the filter another name.`,
    );
  }
  // First, because the filters can be right only thanks to such a file.
  if (hasDroppableAttributes(paths)) {
    throw new Error(
      `A .gitattributes file in or above a folder of Claude's config is in git's index but not on disk, so a commit could drop it and store that config unfiltered. Make sure that ${baseBranch} has the file too or that the pull request doesn't, for example by updating the pull request if its base branch no longer has it. If an earlier step deleted the file, restore it.`,
    );
  }
  const current = filtersOf(paths);
  if (paths.some((path) => current.get(path) !== changed.get(path))) {
    throw new Error(
      `The pull request's .gitattributes has other filters for Claude's config than ${baseBranch}, so a commit could store that config unfiltered. Use the same filters for these files as ${baseBranch}, for example by updating the pull request.`,
    );
  }
}

/**
 * Whether `ref` has files at a sensitive path, apart from unchanged ones that a sparse
 * checkout leaves out. Checkout fails if there are none.
 */
function hasFilesToRestore(ref: string, path: string): boolean {
  // "<tag> <mode> <oid> <stage>\t<path>" and "<mode> <type> <oid>\t<path>"
  const parse = (entry: string) => {
    const [info = "", name = ""] = entry.split(/\t(.*)/s);
    return { fields: info.split(" "), name };
  };
  const leftOut = new Set(
    listSensitive(["ls-files", "-t", "--stage"], [path])
      .map(parse)
      .filter(({ fields }) => fields[0] === "S")
      .map(({ fields, name }) => `${fields[1]} ${fields[2]} ${name}`),
  );
  return listSensitive(["ls-tree", "-r", ref], [path])
    .map(parse)
    .some(
      ({ fields: [mode, , oid], name }) =>
        !leftOut.has(`${mode} ${oid} ${name}`),
    );
}

/** Checks out a sensitive path, which stays deleted if there is nothing to restore. */
function checkOutPath(ref: string, baseBranch: string, path: string): void {
  const checkOut = (...config: string[]) =>
    execFileSync(
      "git",
      [...KEEP_SPARSE, ...config, "checkout", ref, "--", path],
      // Filters can write a lot.
      { stdio: "pipe", maxBuffer: Infinity },
    );
  try {
    checkOut();
    return;
  } catch {
    if (!hasFilesToRestore(ref, path)) return;
  }
  // A post-checkout hook that fails also makes a checkout fail that worked. Any other
  // failure can leave out hooks and deny rules, and the run must not go on without them.
  try {
    checkOut("-c", "core.hooksPath=/dev/null");
  } catch {
    throw new Error(
      `Could not restore Claude's config from ${baseBranch}. Check that git can write these files in this job, including any filters that the branch's .gitattributes sets for them, such as Git LFS.`,
    );
  }
}

type BaseAttributes = {
  /** Index entries that were removed, for the caller's `git reset` to bring back. */
  removed: string[];
  putBack: () => void;
};

/**
 * Makes `git checkout <ref> -- <path>` write the sensitive paths, which must be gone
 * from disk, with the .gitattributes files of `ref` and not the checked-out commit's.
 * That command reads each one from disk, or from the index if it isn't on disk.
 * If this throws, the run stops, because without the config it would go on without
 * its hooks and deny rules.
 */
function useAttributesFrom(ref: string): BaseAttributes {
  // The files above the sensitive paths, from the working directory up to the root of
  // the repository, where they differ.
  const prefix = gitBytes(["rev-parse", "--show-prefix"])
    .toString()
    .replace(/\r?\n$/, "");
  const depth = prefix.split("/").length - 1;
  const files = Array.from({ length: depth + 1 }, (_, up) => {
    const path = `${"../".repeat(up)}.gitattributes`;
    const inRepo = posix.join(prefix, path);
    const [mode = "", , oid] = gitBytes([
      "ls-tree",
      "--full-tree",
      ref,
      "--",
      inRepo,
    ])
      .toString()
      .split(/\s/);
    // Git ignores one that is a link. An empty file keeps git from using the index's.
    const content =
      oid && mode.startsWith("100")
        ? gitBytes(["cat-file", "blob", oid])
        : Buffer.alloc(0);
    const stats = lstatSync(path, { throwIfNoEntry: false });
    const isSame = stats
      ? stats.isFile() && readFileSync(path).equals(content)
      : !oid && gitBytes(["ls-files", "--", path]).length === 0;
    return { path, content, isSame, backup: `${path}-${randomUUID()}` };
  }).filter(({ isSame }) => !isSame);

  // Below them, checkout uses the files of `ref`, but it keeps index entries that `ref`
  // doesn't have.
  const inRef = new Set(listSensitive(["ls-tree", "-r", "--name-only", ref]));
  const removed = listSensitive(["ls-files"]).filter(
    (path) => isAttributesFile(path) && !inRef.has(path),
  );

  const replaced: typeof files = [];
  const putBack = () => {
    const errors: unknown[] = [];
    for (const { path, backup } of replaced) {
      try {
        rmSync(path, { recursive: true, force: true });
        if (lstatSync(backup, { throwIfNoEntry: false })) {
          renameSync(backup, path);
        }
      } catch (error) {
        errors.push(error);
      }
    }
    if (errors.length > 0) throw errors[0];
  };
  try {
    for (const file of files) {
      if (lstatSync(file.path, { throwIfNoEntry: false })) {
        renameSync(file.path, file.backup);
      }
      replaced.push(file);
      writeFileSync(file.path, file.content, { flag: "wx" });
    }
    if (removed.length > 0) {
      gitBytes(
        ["update-index", "--force-remove", "-z", "--stdin"],
        removed.map((path) => `${path}\0`).join(""),
      );
    }
  } catch (error) {
    try {
      putBack();
    } catch {
      // The first error says why.
    }
    throw error;
  }
  return { removed, putBack };
}

/**
 * `git checkout <ref> -- <path>` stages the restored files. Unstage so the revert
 * doesn't silently leak into commits the CLI makes later. This also brings back the
 * index entries that useAttributesFrom removed.
 */
function unstageSensitivePaths(hasRemovedEntries: boolean): void {
  try {
    execFileSync("git", ["reset", "--", ...SENSITIVE_PATHS], {
      stdio: "pipe",
      maxBuffer: Infinity,
    });
  } catch {
    // Nothing was staged, or paths don't exist on HEAD — either is fine. But a
    // commit would delete the PR's files whose entries were removed.
    if (hasRemovedEntries) {
      throw new Error("Could not put the pull request's index entries back");
    }
  }
}

/**
 * Restores security-sensitive config paths from the PR base branch, or from the
 * branch that chooseConfigBranch picks in its place.
 *
 * The CLI's non-interactive mode trusts cwd: it reads `.mcp.json`,
 * `.claude/settings.json`, and `.claude/settings.local.json` from the working
 * directory and acts on them before any tool-permission gating — executing
 * hooks (including SessionStart), setting env vars (NODE_OPTIONS, LD_PRELOAD,
 * PATH), running apiKeyHelper/awsAuthRefresh shell commands, and auto-approving
 * MCP servers. When this action checks out a PR head, all of these are
 * attacker-controlled.
 *
 * Rather than enumerate every dangerous key, this replaces the entire `.claude/`
 * tree and `.mcp.json` with the versions from the PR base branch, which a
 * maintainer has reviewed and merged. Paths absent on base are deleted.
 *
 * Known limitation: if a PR legitimately modifies `.claude/` and the CLI later
 * commits with `git add -A`, the revert will be included in that commit. This
 * is a narrow UX tradeoff for closing the RCE surface.
 *
 * Only the paths listed in SENSITIVE_PATHS come from the base branch; the rest
 * of the working tree stays at the PR head. A base-branch hook or setting that
 * calls out through files a PR can change — package-manager scripts
 * (`bun run`, `npm run`, `yarn`, `pnpm run`), Makefile or task-runner targets,
 * repo-relative script paths, or tools that load executable project config —
 * therefore runs whatever the PR head provides. Keep restored hooks
 * self-contained: invoke the tool binary directly, pin its version, and pass
 * config on the command line rather than reading it from the checkout. This
 * extends to the runtime itself: `bunx <tool>` runs the tool under `node` when
 * `node` is on PATH, but on a Bun-only runner Bun executes the script and reads
 * `bunfig.toml` (e.g. `preload`) from the checkout, so `bunfig.toml` and
 * `.npmrc` there are PR-controlled runtime config too. On PRs from authors without
 * write access, restoreToolConfigFromBase replaces those.
 *
 * @param baseBranch - The branch to restore from, see chooseConfigBranch. Must be
 *   pre-validated with validateBranchName.
 * @returns The paths whose working-tree state now comes from the base branch
 *   rather than the PR. Callers that stage files must exclude these, or they
 *   will commit the revert back onto the PR author's branch.
 */
/**
 * Builds an agent-facing notice describing which paths were just reverted to
 * the base branch, so the CLI's system prompt can carry it.
 *
 * restoreConfigFromBase() runs before the CLI starts and never informs the
 * agent it happened: it only logs to the raw Action run log and returns the
 * path list to the (separate) auto-commit exclusion logic in
 * branch-cleanup.ts. Without this notice, the agent's own Bash/Read tool
 * calls observe deleted/modified paths relative to HEAD with no explanation
 * available anywhere in its context — indistinguishable, from inside the
 * session, from filesystem corruption. See #1738.
 *
 * @param restoredPaths - Return value of restoreConfigFromBase(); empty when
 *   it did not run (not a PR context) or restored nothing.
 * @returns Empty string when there is nothing to report.
 */
export function describeRestoredPaths(restoredPaths: string[]): string {
  if (restoredPaths.length === 0) {
    return "";
  }
  return (
    `Note: this is a pull request, so ${restoredPaths.join(", ")} were replaced with their versions ` +
    "from the base branch before you started (PR-authored versions are untrusted config/hooks). " +
    "If \`git status\`/\`git diff\` show these paths as modified or deleted relative to HEAD, or a " +
    "listing is missing files a PR commit added under them, that is this intentional revert — not a " +
    "checkout or filesystem problem. The PR-authored versions are preserved, unexecuted, under " +
    "\`.claude-pr/\` for reference. Every other path reflects the actual PR HEAD."
  );
}

export function restoreConfigFromBase(baseBranch: string): string[] {
  console.log(
    `Restoring ${SENSITIVE_PATHS.join(", ")} from origin/${baseBranch} (PR head is untrusted)`,
  );

  // Snapshot every PR-authored sensitive path into .claude-pr/ before deletion
  // so review agents can inspect what the PR changes without those files ever
  // being executed. Captured before the security delete so it reflects the
  // PR-authored version. Links are followed only to tracked, unmodified content
  // inside the working tree; anything else is recorded as a placeholder file,
  // so the snapshot itself never contains links.
  rmSync(".claude-pr", { recursive: true, force: true });
  const workTreeRealPath = realpathSync(process.cwd());
  const tracked = listTrackedPaths();
  for (const p of SENSITIVE_PATHS) {
    if (lstatSync(p, { throwIfNoEntry: false })) {
      snapshotSensitivePath(p, `.claude-pr/${p}`, workTreeRealPath, tracked);
    }
  }
  if (existsSync(".claude-pr")) {
    renamePackageJsonCopies(Buffer.from(".claude-pr"));
    console.log(
      "Preserved PR's sensitive paths -> .claude-pr/ for review agents (not executed)",
    );
    ensureClaudePrExcludedFromGit();
  }

  // Delete PR-controlled versions BEFORE fetching so the attacker-controlled
  // .gitmodules is absent during the network operation. If git reads .gitmodules
  // during fetch (fetch.recurseSubmodules=on-demand, the git default), it will
  // attempt to fetch submodule objects and block on credential prompts in CI —
  // causing an indefinite hang. Deleting first closes that window.
  //
  // A bare `git checkout` alone wouldn't remove files the PR added, so nuke first.
  // If the restore below fails, the run stops and they stay deleted.
  for (const p of SENSITIVE_PATHS) {
    rmSync(p, { recursive: true, force: true });
  }

  fetchBranch(baseBranch);

  const ref = `refs/remotes/origin/${baseBranch}`;
  const { removed, putBack } = useAttributesFrom(ref);
  try {
    let changed: Map<string, string>;
    try {
      for (const p of SENSITIVE_PATHS) {
        checkOutPath(ref, baseBranch, p);
      }
      changed = filesChangedByFilters(ref);
    } finally {
      try {
        putBack();
      } finally {
        unstageSensitivePaths(removed.length > 0);
      }
    }
    checkFilters(baseBranch, changed);
  } catch (error) {
    // The run stops, but a later step could still commit what a filter decrypted.
    for (const p of SENSITIVE_PATHS) {
      try {
        rmSync(p, { recursive: true, force: true });
      } catch {
        core.warning(`Could not remove ${p} after the restore failed`);
      }
    }
    throw error;
  }

  // Every sensitive path is reported, not just the ones that changed: the
  // restore also deletes paths the PR added that are absent on base, and those
  // deletions are stageable too.
  return [...SENSITIVE_PATHS];
}
