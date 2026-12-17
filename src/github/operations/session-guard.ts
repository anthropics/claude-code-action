import * as core from "@actions/core";
import { execFileSync } from "child_process";
import {
  chmodSync,
  closeSync,
  constants,
  existsSync,
  fchmodSync,
  fchownSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "fs";
import { homedir, tmpdir } from "os";
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from "path";
import { recordLfsConfig } from "./lfs-config";
import { toRulePath } from "../../../base-action/src/rule-path";
import { includedConfigFiles, listGitConfig } from "./git-programs";

// The action itself writes to some after the session. A session may write to one that
// keeps its writes, but not put a link in its place.
type TrackedFile = {
  label: string;
  path: string;
  isWritten?: boolean;
  keepsWrites?: boolean;
};

// "opaque" is anything that can't be saved and compared: a directory, a FIFO, a
// device, a file too large to hold, or one that can't be read.
type FileSnapshot = TrackedFile & {
  state: "absent" | "file" | "opaque";
  wasSymlink: boolean;
  content?: Buffer;
  mode?: number;
  owner?: { uid: number; gid: number };
  names?: number;
  // For a symlink: what it points to, and the regular file that ends up at.
  link?: { target: string; resolved: string };
};

const MAX_SNAPSHOT_BYTES = 64 * 1024 * 1024;

const SESSION_STATE_FILES = [
  ".push-branch",
  ".no-hooks",
  ".git-repo",
  ".restored-paths",
  ".lfs-config",
];

const NO_IMPLICIT_BARE_REPOSITORY: [string, string] = [
  "safe.bareRepository",
  "explicit",
];

// How many GIT_CONFIG_* entries were there before disableGitPrograms added any.
let entriesBeforeAction: number | undefined;

const codeOf = (error: unknown): string =>
  (error as { code?: string }).code ?? "unknown error";

function gitProgramSettings({ hooks }: { hooks: boolean }): [string, string][] {
  return hooks
    ? [
        ["core.fsmonitor", "false"],
        ["core.hooksPath", "/dev/null"],
      ]
    : [["core.fsmonitor", "false"]];
}

function resolveGitPath(file: string): string | null {
  try {
    const path = execFileSync("git", ["rev-parse", "--git-path", file], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      env: { ...process.env },
    }).trim();
    return isAbsolute(path) ? path : join(process.cwd(), path);
  } catch {
    return null;
  }
}

/**
 * Every config file git reads here, which includes those pulled in through
 * include.path. actions/checkout keeps its config in one of those. Git lists only files
 * that hold a setting, and an included one can be empty or missing before the session.
 */
function gitConfigFilesInUse(): TrackedFile[] {
  const entries = listGitConfig();
  return [
    ...entries.flatMap(({ file }) => file ?? []),
    ...includedConfigFiles(entries),
  ].map((path) => ({ label: "a git config file", path }));
}

/**
 * Files that later steps trust and that a session can change. The runner applies
 * GITHUB_ENV and GITHUB_PATH to every later step, post steps included, and those
 * steps run git, which reads these config files and can run programs they name.
 */
function filesLaterStepsTrust(): TrackedFile[] {
  const home = process.env.HOME || homedir();
  const candidates: [string, string | null | undefined][] = [
    ["GITHUB_ENV", process.env.GITHUB_ENV],
    ["GITHUB_PATH", process.env.GITHUB_PATH],
    [".git/config", resolveGitPath("config")],
    [".git/config.worktree", resolveGitPath("config.worktree")],
    ["~/.gitconfig", join(home, ".gitconfig")],
    ["GIT_CONFIG_GLOBAL", process.env.GIT_CONFIG_GLOBAL],
    [
      "git config in XDG_CONFIG_HOME",
      join(process.env.XDG_CONFIG_HOME || join(home, ".config"), "git/config"),
    ],
  ];
  const named = candidates.flatMap(([label, path]) =>
    path ? [{ label, path }] : [],
  );

  // The action adds to these after the session, so a link there would redirect that to
  // a file later steps trust. What a session adds to GITHUB_OUTPUT could only pass for
  // the action's own outputs, or keep the runner from reading those.
  const written = ["GITHUB_OUTPUT", "GITHUB_STEP_SUMMARY"].flatMap((label) => {
    const path = process.env[label];
    const keepsWrites = label === "GITHUB_STEP_SUMMARY";
    return path ? [{ label, path, isWritten: true, keepsWrites }] : [];
  });

  const seen = new Set<string>();

  return [...named, ...gitConfigFilesInUse(), ...written].filter(({ path }) => {
    const absolute = resolve(path);
    if (seen.has(absolute)) return false;
    seen.add(absolute);
    return true;
  });
}

export function isSameOrInside(child: string, parent: string): boolean {
  const path = relative(parent, child);
  // On Windows, the path to another drive is absolute.
  return path !== ".." && !path.startsWith(`..${sep}`) && !isAbsolute(path);
}

function holdsWorkspace(directory: string): boolean {
  let resolved = directory;
  try {
    // The CLI applies a rule to where links lead, and the cwd has its links resolved.
    resolved = realpathSync(directory);
  } catch {
    // It doesn't exist yet
  }
  return isSameOrInside(process.cwd(), resolved);
}

/** A directory's absolute path, and the one without links. */
function namesOf(directory: string): string[] {
  const names = new Set([resolve(directory)]);
  try {
    names.add(realpathSync(directory));
  } catch {
    // It doesn't exist
  }
  return [...names];
}

/**
 * Rules that keep Claude's file tools out of Mix's home directory. Every later mix
 * command loads the archives and runs the rebar3 kept there. These are rules rather than
 * files to restore, because a session may install Hex there for later steps to use.
 */
export function mixHomeDenyRules(): string[] {
  const { MIX_ARCHIVES, MIX_HOME, MIX_XDG, XDG_DATA_HOME } = process.env;
  const home = process.env.HOME || homedir();
  const xdgHome =
    MIX_XDG && join(XDG_DATA_HOME || join(home, ".local/share"), "mix");
  const moved = [MIX_HOME, MIX_ARCHIVES, xdgHome]
    .flatMap((path) => (path ? [resolve(path)] : []))
    // A rule for a directory that holds the workspace would stop all edits.
    .filter((directory) => !holdsWorkspace(directory))
    .map(toRulePath);
  return [...new Set(["~/.mix", ...moved])].map((path) => `Edit(${path}/**)`);
}

/**
 * Rules that keep Claude's file tools out of the files in the runner's temp directory
 * that hold tokens: the identity token with what it was exchanged for, and the
 * credentials that actions/checkout (since v6) has git read from there.
 */
export function tokenFileDenyRules(
  identityTokenFile: string | undefined,
): string[] {
  const temp = process.env.RUNNER_TEMP;
  const paths = [
    ...(identityTokenFile ? [[dirname(identityTokenFile), "**"]] : []),
    ...(temp ? [[temp, "git-credentials-*.config"]] : []),
  ];
  return paths.flatMap(([directory, files]) =>
    namesOf(directory!).map((name) => `Read(${toRulePath(name)}/${files})`),
  );
}

/**
 * Rules that keep Claude's file tools out of the action's own files. Later steps run
 * some, and the wrappers read what the action recorded beside them. Where the workspace
 * has the action, as with `uses: ./`, Claude may be asked to edit it, so only those
 * records are covered.
 */
export function actionDenyRules(): string[] {
  const { GITHUB_ACTION_PATH } = process.env;
  if (!GITHUB_ACTION_PATH) return [];
  const directories = namesOf(GITHUB_ACTION_PATH);
  const isInWorkspace =
    holdsWorkspace(GITHUB_ACTION_PATH) ||
    directories.some((name) => isSameOrInside(name, process.cwd()));
  return directories
    .map(toRulePath)
    .flatMap((path) =>
      isInWorkspace
        ? SESSION_STATE_FILES.map((name) => `Edit(${path}/scripts/${name})`)
        : [`Edit(${path}/**)`],
    );
}

function readSnapshot(file: TrackedFile): FileSnapshot {
  let wasSymlink: boolean;
  try {
    wasSymlink = lstatSync(file.path).isSymbolicLink();
  } catch {
    return { ...file, state: "absent", wasSymlink: false };
  }

  let fd: number | undefined;
  try {
    // Non-blocking, because opening a FIFO would otherwise wait for a writer.
    fd = openSync(file.path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
    const stats = fstatSync(fd);
    if (!stats.isFile() || stats.size > MAX_SNAPSHOT_BYTES) {
      return { ...file, state: "opaque", wasSymlink };
    }
    return {
      ...file,
      state: "file",
      wasSymlink,
      content: readFileSync(fd),
      mode: stats.mode & 0o777,
      owner: { uid: stats.uid, gid: stats.gid },
      names: stats.nlink,
      ...(wasSymlink && {
        link: {
          target: readlinkSync(file.path),
          resolved: realpathSync(file.path),
        },
      }),
    };
  } catch {
    return { ...file, state: "opaque", wasSymlink };
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function isUnchanged(before: FileSnapshot, now: FileSnapshot): boolean {
  if (before.state !== now.state || before.wasSymlink !== now.wasSymlink) {
    return false;
  }
  if (before.state !== "file") return true;
  // Without the right mode and owner, the action's own writes fail.
  const { owner } = before;
  if (
    before.isWritten &&
    (before.mode !== now.mode || owner!.uid !== now.owner!.uid)
  ) {
    return false;
  }
  return before.content!.equals(now.content!);
}

/**
 * Where to restore a file. A symlink that was there before the session and still
 * leads to the same file is left alone, and that file is restored, so a runner's
 * own link keeps working. One a session added or re-pointed gets replaced.
 */
function restorePath(before: FileSnapshot): string {
  if (!before.link) return before.path;
  try {
    return readlinkSync(before.path) === before.link.target &&
      realpathSync(before.path) === before.link.resolved
      ? before.link.resolved
      : before.path;
  } catch {
    return before.path;
  }
}

/**
 * Whether what is written to a file now ends up in that file and no other. A new name
 * for a file that later steps trust is as good as a symlink to it.
 */
function isItsOwnFile(before: FileSnapshot): boolean {
  try {
    const stats = lstatSync(restorePath(before));
    return stats.isFile() && stats.nlink <= (before.names ?? 1);
  } catch {
    return false;
  }
}

/** The runner may be another user, so it needs the same mode and owner to read it. */
function writeAsBefore(path: string, before: FileSnapshot): void {
  const fd = openSync(path, "wx", before.mode);
  try {
    writeFileSync(fd, before.content!);
    fchmodSync(fd, before.mode!);
    const { uid, gid } = fstatSync(fd);
    const { owner } = before;
    if (owner!.uid !== uid || owner!.gid !== gid) {
      try {
        fchownSync(fd, owner!.uid, owner!.gid);
      } catch {
        // Only root can give a file away
      }
    }
  } finally {
    closeSync(fd);
  }
}

/**
 * Records the files later steps trust, and returns a function that puts them
 * back. Call the returned function as soon as the session ends and before the
 * action runs git again. Replacing a file rather than writing to it means a session
 * cannot redirect the write by swapping in a symlink.
 *
 * This stops a session that can only write through its tools. It is not a
 * sandbox: code running as the runner's user can stop the action before it
 * restores anything.
 */
export function snapshotSessionFiles(
  beforeSession?: () => (() => void) | void,
): () => void {
  const files = filesLaterStepsTrust();
  const snapshots = files.map(readSnapshot);
  // What the action changes for the session goes back too, without a warning.
  const undo = beforeSession?.();
  const atStart = files.map(readSnapshot);

  return () => {
    try {
      undo?.();
    } catch (error) {
      core.warning(
        `Could not undo the session's git settings (${codeOf(error)})`,
      );
    }
    const restored: string[] = [];
    for (const [index, before] of snapshots.entries()) {
      try {
        const now = readSnapshot(before);
        const isOwnFile = before.isWritten && isItsOwnFile(before);
        if (isOwnFile && before.keepsWrites) continue;
        // The file it leads to can have the same content so far.
        const leadsElsewhere =
          before.isWritten && !isOwnFile && now.state === "file";
        if (!leadsElsewhere && isUnchanged(before, now)) continue;
        const changedBySession =
          leadsElsewhere || !isUnchanged(atStart[index]!, now);
        if (before.state === "opaque") {
          core.warning(
            `Could not restore ${before.label} after the session: it was not a regular file before`,
          );
          continue;
        }
        const path = restorePath(before);
        rmSync(path, { force: true, recursive: true });
        if (before.state === "file") {
          writeAsBefore(path, before);
        }
        if (changedBySession) restored.push(before.label);
      } catch (error) {
        // The label is fixed text, and the error code carries no file content.
        core.warning(
          `Could not restore ${before.label} after the session (${codeOf(error)})`,
        );
      }
    }
    if (restored.length > 0) {
      core.warning(
        `The session changed files that later steps trust, so they were restored: ${restored.join(", ")}`,
      );
    }
    if (restored.includes("GITHUB_OUTPUT")) {
      core.warning(
        "What a session writes to GITHUB_OUTPUT is dropped. To pass results on, use --json-schema in claude_args.",
      );
    }
  };
}

/**
 * Makes git ignore settings that run programs, for this process and everything
 * it starts. GIT_CONFIG_* outranks every config file, and existing entries are
 * kept. It is not written to GITHUB_ENV, so later steps are unaffected.
 */
export function disableGitPrograms({ hooks }: { hooks: boolean }): void {
  let count = Number.parseInt(process.env.GIT_CONFIG_COUNT ?? "", 10) || 0;
  entriesBeforeAction ??= count;
  const current = new Map<string, string | undefined>();
  for (let i = 0; i < count; i++) {
    current.set(
      process.env[`GIT_CONFIG_KEY_${i}`] ?? "",
      process.env[`GIT_CONFIG_VALUE_${i}`],
    );
  }
  const settings = gitProgramSettings({ hooks });
  // A workflow may run the action in a bare repository, where this setting would stop git.
  const setting = NO_IMPLICIT_BARE_REPOSITORY.join("=");
  const stopsGit =
    gitOutput("rev-parse", "--git-dir") !== null &&
    gitOutput("-c", setting, "rev-parse", "--git-dir") === null;
  if (hooks || !stopsGit) settings.push(NO_IMPLICIT_BARE_REPOSITORY);
  for (const [key, value] of settings) {
    if (current.get(key) === value) continue;
    process.env[`GIT_CONFIG_KEY_${count}`] = key;
    process.env[`GIT_CONFIG_VALUE_${count}`] = value;
    count++;
  }
  process.env.GIT_CONFIG_COUNT = String(count);
}

const sessionFile = (name: string): string | undefined =>
  process.env.GITHUB_ACTION_PATH
    ? join(process.env.GITHUB_ACTION_PATH, "scripts", name)
    : undefined;

function writeSessionFile(name: string, content: string): void {
  const path = sessionFile(name);
  if (!path) return;
  mkdirSync(dirname(path), { recursive: true });
  rmSync(path, { force: true, recursive: true });
  writeFileSync(path, content, { mode: 0o444 });
}

/** Records the only branch the push wrapper may update. */
export function pinPushBranch(branch: string): void {
  try {
    writeSessionFile(".push-branch", branch);
  } catch (error) {
    // With no file and no variable, the wrapper refuses to push.
    core.warning(`Could not record the session's branch (${codeOf(error)})`);
  }
}

/**
 * Records the paths that the commit wrapper leaves out, because the action took them
 * from a branch other than the pull request's base.
 */
export function pinRestoredPaths(paths: string[]): void {
  const pathspecs = paths.map((path) =>
    // Its commands are replaced in subdirectories too.
    path === "package.json"
      ? ":(top,glob)**/package.json"
      : `:(top,literal)${path}`,
  );
  try {
    writeSessionFile(".restored-paths", `${pathspecs.join("\n")}\n`);
  } catch (error) {
    core.warning(
      `Could not record the restored files, so a commit can include them (${codeOf(error)})`,
    );
  }
}

/** Removes what the wrappers read, so another step in this job can't inherit it. */
export function clearSessionState(): void {
  for (const name of SESSION_STATE_FILES) {
    const path = sessionFile(name);
    if (!path) continue;
    try {
      rmSync(path, { force: true, recursive: true });
    } catch (error) {
      core.warning(`Could not remove ${name} (${codeOf(error)})`);
    }
  }
}

/** Refuses the worktrees that Claude can ask for with its tools. See blockWorktrees. */
export const WORKTREE_DENY_RULES = [
  "EnterWorktree",
  "Agent(isolation:worktree)",
];

// Git can't add a worktree while this file is where it keeps its list of them.
const WORKTREES_BLOCKED = "Worktrees are off while Claude runs\n";

/** Whether the checkout is a worktree itself. Its list is then also that of other jobs. */
function isLinkedWorktree(): boolean {
  const path = resolveGitPath("commondir");
  return path !== null && existsSync(path);
}

/**
 * Keeps the session from adding git worktrees. Hooks run in the directory where Claude
 * or a subagent works, and the action restores the trusted branch's config only in the
 * checkout. Unlike the rules, this covers an agent whose definition asks for a worktree,
 * and unlike a hook it works where hooks are turned off. Worktrees that are there already
 * can still be used.
 *
 * @returns A function that undoes it.
 */
export function blockWorktrees(): () => void {
  const list = resolveGitPath("worktrees");
  if (!list) return () => {};
  const isShared = isLinkedWorktree();
  if (!isShared) {
    try {
      rmdirSync(list); // Git does this too when it's empty.
    } catch {
      // Most checkouts have none.
    }
    try {
      const { mode } = statSync(list);
      chmodSync(list, mode & ~0o200);
    } catch (error) {
      if (codeOf(error) === "ENOENT") writeFileSync(list, WORKTREES_BLOCKED);
    }
  }
  try {
    // Root, for example, can write to it anyway.
    rmdirSync(mkdtempSync(join(list, "probe-")));
    core.warning(
      "This repository has git worktrees already, so the action couldn't keep agents whose definition asks for a worktree from getting one. See docs/security.md in anthropics/claude-code-action.",
    );
  } catch {
    // Git can't add one either.
  }
  return () => {
    if (!isShared) allowWorktrees(list);
  };
}

/** Undoes blockWorktrees. With no argument, for a run in this checkout that was killed. */
export function allowWorktrees(
  list = isLinkedWorktree() ? null : resolveGitPath("worktrees"),
): void {
  if (!list) return;
  try {
    const stats = statSync(list, { throwIfNoEntry: false });
    if (stats?.isDirectory() && !(stats.mode & 0o200)) {
      chmodSync(list, stats.mode | 0o200);
    } else if (
      stats?.isFile() && // The session can leave a pipe, which would never end.
      stats.size === WORKTREES_BLOCKED.length &&
      readFileSync(list, "utf8") === WORKTREES_BLOCKED
    ) {
      rmSync(list);
    }
  } catch (error) {
    core.warning(`Could not allow git worktrees again (${codeOf(error)})`);
  }
}

const gitOutput = (...args: string[]): string | null => {
  try {
    return execFileSync("git", args, {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      env: { ...process.env },
    }).trim();
  } catch {
    return null;
  }
};

/**
 * Moves the settings from disableGitPrograms out of the environment for the session.
 * Repository config and the wrappers keep them in force instead, and
 * snapshotSessionFiles puts the config back afterwards. Elsewhere the concern is a
 * repository git finds in a plain folder, with its own config. Git ignores
 * safe.bareRepository in repository config, so the session gets it from global config.
 */
export function prepareGitForSession({ hooks }: { hooks: boolean }): void {
  const count = Number.parseInt(process.env.GIT_CONFIG_COUNT ?? "", 10) || 0;
  const before = entriesBeforeAction ?? count;
  for (let i = before; i < count; i++) {
    delete process.env[`GIT_CONFIG_KEY_${i}`];
    delete process.env[`GIT_CONFIG_VALUE_${i}`];
  }
  if (before > 0) process.env.GIT_CONFIG_COUNT = String(before);
  else delete process.env.GIT_CONFIG_COUNT;
  entriesBeforeAction = undefined;

  const setConfig = (scope: string, entries: [string, string][]): void => {
    for (const [key, value] of entries) {
      if (gitOutput("config", scope, "--replace-all", key, value) === null) {
        core.warning(`Could not set ${key} for the session`);
      }
    }
  };

  // Before the global setting, which stops git from finding a bare repository here.
  const gitDir = gitOutput("rev-parse", "--absolute-git-dir");
  const workTree = gitDir && gitOutput("rev-parse", "--show-toplevel");
  if (gitDir) setConfig("--local", gitProgramSettings({ hooks }));
  setConfig("--global", [NO_IMPLICIT_BARE_REPOSITORY]);

  try {
    if (hooks) writeSessionFile(".no-hooks", "");
    if (gitDir && workTree) {
      const home = process.env.HOME || homedir();
      writeSessionFile(".git-repo", `${gitDir}\n${workTree}\n${home}\n`);
      // scripts/git-push.sh has Git LFS upload nothing if this changes.
      writeSessionFile(".lfs-config", `${recordLfsConfig()}\n`);
    }
  } catch (error) {
    core.warning(
      `Could not record git settings for the wrappers (${codeOf(error)})`,
    );
  }
}

/** The config files of submodules that include one of these files. */
function submoduleConfigsIncluding(files: string[]): string[] {
  const modules = resolveGitPath("modules");
  if (!modules) return [];
  let configs: string[];
  try {
    configs = readdirSync(modules, { recursive: true, encoding: "utf8" })
      .filter((path) => basename(path) === "config")
      .map((path) => join(modules, path));
  } catch {
    return []; // There are none
  }
  return configs.filter((config) => {
    const pattern = "^include(if\\..*)?\\.path$";
    const args = ["--file", config, "-z", "--get-regexp", pattern];
    const includes = gitOutput("config", ...args)?.split("\0") ?? [];
    return includes.some((entry) =>
      files.includes(entry.slice(entry.indexOf("\n") + 1)),
    );
  });
}

/**
 * Takes the header that actions/checkout set to authenticate out of the repository's
 * config. Since checkout v6 it is in a file that the config includes, where
 * replaceCheckoutCredentials doesn't find it.
 */
function takeCheckoutHeader(
  server: string,
): { token: string; files: string[] } | undefined {
  const key = `http.${server}/.extraheader`;
  const args = ["--local", "--includes", "--show-origin", "-z"];
  const parts =
    gitOutput("config", ...args, "--get-all", key)?.split("\0") ?? [];
  let token: string | undefined;
  const files = new Set<string>();
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const header = parts[i + 1]!.match(/^authorization: basic (\S+)$/i);
    if (!header || !parts[i]!.startsWith("file:")) continue;
    const [username, password] = Buffer.from(header[1]!, "base64")
      .toString()
      .split(":", 2);
    if (username !== "x-access-token" || !password) continue;
    token = password;
    // Git gives a path in the repository relative to its root
    files.add(resolve(parts[i]!.slice("file:".length)));
  }
  if (!token) return undefined;
  const header = "^[Aa][Uu][Tt][Hh][Oo][Rr][Ii][Zz][Aa][Tt][Ii][Oo][Nn]: ";
  for (const file of files) {
    if (
      gitOutput("config", "--file", file, "--unset-all", key, header) === null
    ) {
      core.warning("Could not take checkout's token out of git's config");
    }
  }
  return { token, files: [...files] };
}

/**
 * Keeps git using checkout's token without its header, in the repository and in the
 * submodules that shared the header. The token is in a file that tokenFileDenyRules
 * covers. If the run is killed, a step in action.yml deletes it, and git gets GH_TOKEN.
 */
function useCheckoutToken(
  { token, files }: { token: string; files: string[] },
  server: string,
  hasOwnHelper: boolean,
): () => void {
  const key = `credential.${server}.helper`;
  const submodules = submoduleConfigsIncluding(files).filter(
    // One that has a helper for the server uses that
    (config) => gitOutput("config", "--file", config, key) === null,
  );
  let helper = hasOwnHelper ? gitOutput("config", "--local", key) : null;
  let tokenFile: string | undefined;
  if (!hasOwnHelper) {
    const temp = process.env.RUNNER_TEMP || tmpdir();
    tokenFile = join(temp, "git-credentials-session.config");
    rmSync(tokenFile, { force: true });
    writeFileSync(tokenFile, token, { mode: 0o600, flag: "wx" });
    // Git runs it through sh, which would strip Windows backslashes.
    const path = tokenFile.replaceAll("\\", "/").replaceAll("'", "'\\''");
    helper = `!f() { [ "$1" = get ] || return 0; t="$(cat '${path}' 2>/dev/null)"; t="\${t:-$GH_TOKEN}"; [ -z "$t" ] || printf "username=x-access-token\\npassword=%s\\n" "$t"; }; f`;
  }
  const scopes = submodules.map((config) => ["--file", config]);
  if (!hasOwnHelper) scopes.push(["--local"]);
  if (
    !helper ||
    scopes.map((scope) => setHelper(scope, key, helper)).includes(false)
  ) {
    core.warning("Could not give git a token in place of checkout's header");
  }

  return () => {
    for (const config of submodules) {
      gitOutput("config", "--file", config, "--unset-all", key);
    }
    if (tokenFile) rmSync(tokenFile, { force: true, recursive: true });
  };
}

/**
 * Takes the tokens out of git's config for the session, where Claude could read them:
 * the action's from origin's URL, and the one that actions/checkout left. Git gets them
 * elsewhere instead. snapshotSessionFiles puts the config back for later steps, and the
 * returned function undoes the rest. With hasOwnHelper, the action has set a helper
 * for the server, and git gets the action's token in place of checkout's.
 */
export function hideGitTokens(
  githubToken: string,
  server: string,
  { hasOwnHelper = false } = {},
): () => void {
  const checkout = takeCheckoutHeader(server);
  let url: URL | undefined;
  try {
    url = new URL(gitOutput("config", "--local", "remote.origin.url") ?? "");
  } catch {
    // It has no URL, or one for SSH
  }
  if (url && url.password === githubToken) {
    url.password = "";
    // Not GH_TOKEN, which the settings input can change for the session.
    process.env.CLAUDE_ACTION_GIT_TOKEN = githubToken;
    const helper =
      '!f() { t="${CLAUDE_ACTION_GIT_TOKEN:-$GH_TOKEN}"; [ "$1" != get ] || [ -z "$t" ] || echo "password=$t"; }; f';
    // Only for URLs with this username, so that other repositories on the server keep
    // the credentials they have.
    const key = `credential.${url.origin.replace("//", `//${url.username}@`)}.helper`;
    const isHidden =
      setHelper(["--local"], key, helper) &&
      gitOutput("config", "--local", "remote.origin.url", url.href) !== null;
    if (!isHidden) {
      core.warning("Could not take the GitHub token out of git's config");
    }
    // Submodules whose URL is relative to origin's need it too.
    if (!setHelper(["--global"], key, helper)) {
      core.warning("Could not give git the GitHub token for submodules");
    }
  }

  // After the one above, because git sends a header rather than a URL's token.
  return checkout ? useCheckoutToken(checkout, server, hasOwnHelper) : () => {};
}

/**
 * Sets the only credential helper for some URLs. The empty value turns off those set
 * elsewhere: they could answer first with an outdated token, or ask someone.
 */
const setHelper = (scope: string[], key: string, helper: string): boolean =>
  gitOutput("config", ...scope, "--replace-all", key, "") !== null &&
  gitOutput("config", ...scope, "--add", key, helper) !== null;
