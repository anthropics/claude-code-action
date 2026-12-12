import * as core from "@actions/core";
import { execFileSync } from "child_process";
import { randomUUID } from "crypto";
import {
  appendFileSync,
  copyFileSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "fs";
import { tmpdir } from "os";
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
function gitBytes(
  args: string[],
  input = "",
  env: Record<string, string> = {},
): Buffer {
  return execFileSync("git", [...KEEP_SPARSE, ...args], {
    input: Buffer.from(input, "latin1"),
    stdio: ["pipe", "pipe", "pipe"],
    maxBuffer: Infinity,
    env: { ...process.env, ...env },
  });
}

const listSensitive = (args: string[]): string[] =>
  gitBytes([...args, "-z", "--", ...SENSITIVE_PATHS])
    .toString("latin1")
    .split("\0")
    .filter(Boolean);

const isAttributesFile = (path: string): boolean =>
  path.endsWith("/.gitattributes");

/** The filter that git applies to each file. */
function filtersOf(
  paths: string[],
  env?: Record<string, string>,
): Map<string, string> {
  if (paths.length === 0) return new Map();
  const fields = gitBytes(
    ["check-attr", "-z", "--stdin", "filter"],
    paths.map((path) => `${path}\0`).join(""),
    env,
  )
    .toString("latin1")
    .split("\0");
  // "<path> filter <value>", each ended by a NUL
  return new Map(
    paths.map((_, i) => [fields[i * 3]!, fields[i * 3 + 2]!] as const),
  );
}

// Git LFS keeps large files elsewhere, so what it writes isn't secret.
const NOT_SECRET = ["unspecified", "unset", "set", "lfs"];

/** Whether git runs a program that can change files as it writes them. */
function changesFiles(filter: string): boolean {
  const name = Buffer.from(filter, "latin1").toString();
  return ["smudge", "process"].some((key) => {
    try {
      const command = gitBytes(["config", "--get", `filter.${name}.${key}`]);
      return !["", "cat"].includes(command.toString().trim());
    } catch {
      return false;
    }
  });
}

/**
 * The filters after `git add -A`, which drops each .gitattributes that is only in the
 * index, but not those that a sparse checkout leaves out.
 */
function filtersAfterAdd(paths: string[]): Map<string, string> | undefined {
  const dropped = gitBytes([
    "ls-files",
    "--deleted",
    "-z",
    "--",
    ":(top,glob)**/.gitattributes",
  ]).toString("latin1");
  if (!dropped) return undefined;
  const index = gitBytes(["rev-parse", "--git-path", "index"])
    .toString()
    .replace(/\r?\n$/, "");
  const copy = join(tmpdir(), `index-${randomUUID()}`);
  try {
    copyFileSync(index, copy);
    const env = { GIT_INDEX_FILE: copy };
    gitBytes(["update-index", "--force-remove", "-z", "--stdin"], dropped, env);
    return filtersOf(paths, env);
  } finally {
    rmSync(copy, { force: true });
  }
}

/**
 * Throws if the base branch's filter changed a restored file, as one that decrypts
 * does, and git could now store that file without the filter.
 */
function checkFilters(
  ref: string,
  baseBranch: string,
  written: Map<string, string>,
): void {
  const paths = [...written.keys()];
  const current = filtersOf(paths);
  const states = [current, filtersAfterAdd(paths) ?? current];
  const unfiltered = new Set(
    paths.filter((path) => {
      const filter = written.get(path)!;
      return (
        !NOT_SECRET.includes(filter) &&
        states.some((state) => state.get(path) !== filter) &&
        changesFiles(filter)
      );
    }),
  );
  if (unfiltered.size === 0) return;

  for (const entry of listSensitive(["ls-tree", "-r", ref])) {
    const [info = "", name = ""] = entry.split(/\t(.*)/s);
    const [mode = "", , oid = ""] = info.split(" ");
    const path = Buffer.from(name, "latin1");
    if (
      unfiltered.has(name) &&
      mode.startsWith("100") &&
      lstatSync(path, { throwIfNoEntry: false })?.isFile() &&
      !readFileSync(path).equals(gitBytes(["cat-file", "blob", oid]))
    ) {
      throw new Error(
        `The pull request's .gitattributes has other filters for Claude's config than ${baseBranch}, so a commit could store that config unfiltered. Use the same filters for these files as ${baseBranch}, for example by updating the pull request.`,
      );
    }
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
  // If the restore below fails for a given path, that path stays deleted —
  // the safe fallback (no attacker-controlled config). A bare `git checkout`
  // alone wouldn't remove files the PR added, so nuke first.
  for (const p of SENSITIVE_PATHS) {
    rmSync(p, { recursive: true, force: true });
  }

  fetchBranch(baseBranch);

  const ref = `refs/remotes/origin/${baseBranch}`;
  const { removed, putBack } = useAttributesFrom(ref);
  try {
    let written: Map<string, string>;
    try {
      for (const p of SENSITIVE_PATHS) {
        try {
          execFileSync("git", [...KEEP_SPARSE, "checkout", ref, "--", p], {
            stdio: "pipe",
          });
        } catch {
          // Path doesn't exist on base — it stays deleted.
        }
      }
      written = filtersOf(listSensitive(["ls-tree", "-r", "--name-only", ref]));
    } finally {
      try {
        putBack();
      } finally {
        unstageSensitivePaths(removed.length > 0);
      }
    }
    checkFilters(ref, baseBranch, written);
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
