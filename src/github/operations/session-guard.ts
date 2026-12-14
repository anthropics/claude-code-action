import * as core from "@actions/core";
import { execFileSync } from "child_process";
import {
  closeSync,
  constants,
  existsSync,
  fchmodSync,
  fchownSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "fs";
import { homedir } from "os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "path";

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
 * include.path. actions/checkout keeps its config in one of those.
 */
function gitConfigFilesInUse(): TrackedFile[] {
  try {
    const listing = execFileSync(
      "git",
      ["config", "--list", "--includes", "--show-origin", "--name-only", "-z"],
      {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
        env: { ...process.env },
      },
    );
    return listing
      .split("\0")
      .filter((token, index) => index % 2 === 0 && token.startsWith("file:"))
      .map((origin) => ({
        label: "a git config file",
        path: origin.slice("file:".length),
      }));
  } catch {
    return [];
  }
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

function isSameOrInside(child: string, parent: string): boolean {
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

/** The form that Claude Code's permission rules take for an absolute path. */
function toRulePath(directory: string): string {
  const path =
    sep === "\\"
      ? directory
          .replaceAll("\\", "/")
          .replace(/^([a-z]):/i, (_, drive) => `/${drive.toLowerCase()}`)
      : directory;
  return `/${path.replace(/[\\*?[\]]/g, "\\$&")}`;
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
export function snapshotSessionFiles(beforeSession?: () => void): () => void {
  const files = filesLaterStepsTrust();
  const snapshots = files.map(readSnapshot);
  // What the action changes for the session goes back too, without a warning.
  beforeSession?.();
  const atStart = files.map(readSnapshot);

  return () => {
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
      const lfsConfig = join(workTree, ".lfsconfig");
      writeSessionFile(
        ".lfs-config",
        existsSync(lfsConfig) ? readFileSync(lfsConfig, "utf8") : "",
      );
    }
  } catch (error) {
    core.warning(
      `Could not record git settings for the wrappers (${codeOf(error)})`,
    );
  }
}

/**
 * Takes the action's token out of origin's URL for the session, where Claude's file
 * tools could read it. Git gets it from the environment instead, and
 * snapshotSessionFiles puts the URL back for later steps.
 */
export function hideOriginToken(githubToken: string): void {
  let url: URL;
  try {
    url = new URL(gitOutput("config", "--local", "remote.origin.url") ?? "");
  } catch {
    return;
  }
  if (url.password !== githubToken) return;
  url.password = "";

  // Not GH_TOKEN, which the settings input can change for the session.
  process.env.CLAUDE_ACTION_GIT_TOKEN = githubToken;
  // Only for URLs with this username, so that other repositories on the server keep
  // the credentials they have. The empty value turns off the helpers set elsewhere for
  // this one: they could answer first with an outdated token, or ask someone.
  const key = `credential.${url.origin.replace("//", `//${url.username}@`)}.helper`;
  const helper =
    '!f() { t="${CLAUDE_ACTION_GIT_TOKEN:-$GH_TOKEN}"; [ "$1" != get ] || [ -z "$t" ] || echo "password=$t"; }; f';
  const addHelper = (scope: string) =>
    gitOutput("config", scope, "--replace-all", key, "") !== null &&
    gitOutput("config", scope, "--add", key, helper) !== null;
  const isHidden =
    addHelper("--local") &&
    gitOutput("config", "--local", "remote.origin.url", url.href) !== null;
  if (!isHidden) {
    core.warning("Could not take the GitHub token out of git's config");
  }
  // Submodules whose URL is relative to origin's need it too.
  if (!addHelper("--global")) {
    core.warning("Could not give git the GitHub token for submodules");
  }
}
