import * as core from "@actions/core";
import { execFileSync } from "child_process";
import { randomUUID } from "crypto";
import {
  appendFileSync,
  closeSync,
  constants,
  fchmodSync,
  fchownSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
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
import {
  guardForOldLfs,
  installedLfs,
  trustedLfsSettings,
  recordLfsConfig,
} from "./lfs-config";
import { toRulePath } from "../../../base-action/src/rule-path";
import {
  includedConfig,
  includedConfigFiles,
  listGitConfig,
} from "./git-programs";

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

// Git LFS's settings for the session. A step in action.yml deletes these files.
const LFS_SETTINGS_FILE = ".lfs-settings";

const NO_IMPLICIT_BARE_REPOSITORY: [string, string] = [
  "safe.bareRepository",
  "explicit",
];

// How many GIT_CONFIG_* entries were there before disableGitPrograms added any.
let entriesBeforeAction: number | undefined;

// What pinLfsConfig chose, as git settings.
let lfsSettings: [string, string][] = [];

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
  const isInWorkspace = isActionInWorkspace();
  return namesOf(GITHUB_ACTION_PATH)
    .map(toRulePath)
    .flatMap((path) =>
      isInWorkspace
        ? [...SESSION_STATE_FILES, `${LFS_SETTINGS_FILE}-*`].map(
            (name) => `Edit(${path}/scripts/${name})`,
          )
        : [`Edit(${path}/**)`],
    )
    .concat(
      namesOf(GITHUB_ACTION_PATH).map(
        (path) => `Read(${toRulePath(path)}/scripts/${LFS_SETTINGS_FILE}-*)`,
      ),
    );
}

function isActionInWorkspace(): boolean {
  const path = process.env.GITHUB_ACTION_PATH!;
  return (
    holdsWorkspace(path) ||
    namesOf(path).some((name) => isSameOrInside(name, process.cwd()))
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
function writeAsBefore(
  path: string,
  before: FileSnapshot,
  content = before.content!,
): void {
  const fd = openSync(path, "wx", before.mode);
  try {
    writeFileSync(fd, content);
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
  removeLeftoverHelpers();
  const files = filesLaterStepsTrust();
  const snapshots = files.map(readSnapshot);
  // What the action changes for the session goes back too, without a warning.
  let undo: (() => void) | void;
  let atStart: FileSnapshot[] | undefined;

  // Nothing in here may run git: the session could have changed config that it reads.
  const restore = () => {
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
          // Without it, the session didn't start
          !!atStart && (leadsElsewhere || !isUnchanged(atStart[index]!, now));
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
    try {
      undo?.();
    } catch (error) {
      core.warning(
        `Could not undo the session's git settings (${codeOf(error)})`,
      );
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

  try {
    undo = beforeSession?.();
    atStart = files.map(readSnapshot);
  } catch (error) {
    restore();
    throw error;
  }
  return restore;
}

/**
 * Adds git settings for this process and everything it starts. GIT_CONFIG_* outranks
 * every config file, and existing entries are kept. It is not written to GITHUB_ENV, so
 * later steps are unaffected.
 */
function addToEnvironment(settings: [string, string][]): void {
  let count = Number.parseInt(process.env.GIT_CONFIG_COUNT ?? "", 10) || 0;
  const current = new Map<string, string | undefined>();
  for (let i = 0; i < count; i++) {
    current.set(
      process.env[`GIT_CONFIG_KEY_${i}`] ?? "",
      process.env[`GIT_CONFIG_VALUE_${i}`],
    );
  }
  for (const [key, value] of settings) {
    if (current.get(key) === value) continue;
    process.env[`GIT_CONFIG_KEY_${count}`] = key;
    process.env[`GIT_CONFIG_VALUE_${count}`] = value;
    count++;
  }
  process.env.GIT_CONFIG_COUNT = String(count);
}

/** Makes git ignore settings that run programs, see addToEnvironment. */
export function disableGitPrograms({ hooks }: { hooks: boolean }): void {
  entriesBeforeAction ??=
    Number.parseInt(process.env.GIT_CONFIG_COUNT ?? "", 10) || 0;
  const settings = gitProgramSettings({ hooks });
  // A workflow may run the action in a bare repository, where this setting would stop git.
  const setting = NO_IMPLICIT_BARE_REPOSITORY.join("=");
  const stopsGit =
    gitOutput("rev-parse", "--git-dir") !== null &&
    gitOutput("-c", setting, "rev-parse", "--git-dir") === null;
  if (hooks || !stopsGit) settings.push(NO_IMPLICIT_BARE_REPOSITORY);
  addToEnvironment(settings);
}

/**
 * For a pull request that can't be trusted: has Git LFS work as it would on
 * the branch at `ref`, whatever the .lfsconfig in the checkout says. Call
 * disableGitPrograms first, and unpinLfsConfig before git works on other repositories.
 * prepareGitForSession sets it again for the session.
 */
export function pinLfsConfig(ref: string): void {
  lfsSettings = trustedLfsSettings(ref);
  addToEnvironment(lfsSettings);
}

/**
 * Has an old Git LFS use the server it would use now for the whole session, where
 * pinLfsConfig wasn't called. The credential helpers give it a token only with that. The
 * session can also install one.
 */
export function pinOldLfsConfig(): void {
  const installed = installedLfs();
  if (installed === "current") return;
  const usesLfs =
    gitOutput("grep", "-q", "filter=lfs", "--", "*.gitattributes") !== null;
  const isAffected =
    usesLfs || gitOutput("ls-files", "--error-unmatch", ":/.gitmodules");
  if (installed === "old" && isAffected) {
    core.warning(
      "Git LFS is older than 3.6.1, which has a security fix, or PATH or git's config has one in the workspace or with .. in its path, where this can't check its version. During the session it can't sign in for submodules or other repositories, and on Windows git can't either. See docs/security.md in anthropics/claude-code-action, or install a newer Git LFS outside the workspace before this action.",
    );
  }
  if (lfsSettings.length > 0) return;
  lfsSettings = trustedLfsSettings().filter(([key]) => /url$/.test(key));
}

/** Takes what pinLfsConfig added out of the environment, which every repository reads. */
export function unpinLfsConfig(): void {
  if (lfsSettings.length === 0) return;
  const all = Number.parseInt(process.env.GIT_CONFIG_COUNT ?? "", 10) || 0;
  const first = entriesBeforeAction ?? all;
  const pinned = lfsSettings.map(([key]) => key);
  const kept: [string, string][] = [];
  for (let i = first; i < all; i++) {
    const key = process.env[`GIT_CONFIG_KEY_${i}`]!;
    if (!pinned.includes(key)) {
      kept.push([key, process.env[`GIT_CONFIG_VALUE_${i}`]!]);
    }
    delete process.env[`GIT_CONFIG_KEY_${i}`];
    delete process.env[`GIT_CONFIG_VALUE_${i}`];
  }
  process.env.GIT_CONFIG_COUNT = String(first);
  addToEnvironment(kept);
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
  lfsSettings = [];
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

// A step in action.yml deletes files whose names start like this.
const SESSION_TOKEN_FILE = "git-credentials-session";

const quoteForConfig = (text: string): string =>
  `"${text.replace(/["\\]/g, "\\$&")}"`;

const toConfigText = (settings: [string, string][]): string =>
  settings
    .map(([key, value]) => {
      const [section, name] = key.split(".");
      return `[${section}]\n\t${name} = ${quoteForConfig(value)}\n`;
    })
    .join("");

/**
 * Sets git settings in the repository's config for the session. A file that the config
 * includes can set them too, also one that counts only on some branches, and git uses
 * the last value. So where one does, they also go at the end.
 */
function setInRepositoryConfig(settings: [string, string][]): void {
  const isInForce = ([key, value]: [string, string]) =>
    gitOutput("config", "--get", key) === value;
  for (const [key, value] of settings) {
    gitOutput("config", "--local", "--replace-all", key, value);
  }
  const included = new Set(
    includedConfig(listGitConfig()).entries.map(({ key }) => key),
  );
  const toAppend = settings.filter(
    (setting) => included.has(setting[0].toLowerCase()) || !isInForce(setting),
  );
  if (toAppend.length > 0) {
    // With two values for a key, a plain `git config <key> <value>` fails.
    for (const [key] of toAppend) {
      gitOutput("config", "--local", "--unset-all", key);
    }
    try {
      appendFileSync(resolveGitPath("config")!, `\n${toConfigText(toAppend)}`);
    } catch {
      for (const [key, value] of toAppend) {
        gitOutput("config", "--local", "--replace-all", key, value);
      }
    }
  }
  // Config for the worktree and the workflow's own variables still outrank it.
  const outranked = settings.filter((setting) => !isInForce(setting));
  if (outranked.length > 0) addToEnvironment(outranked);
  for (const setting of outranked) {
    if (!isInForce(setting)) {
      core.warning(`Could not set ${setting[0]} for the session`);
    }
  }
}

const PASSWORD = /(:\/\/[^/?#:]*):[^/?#]*@/g;

/**
 * Sets what pinLfsConfig chose for the session, in a file that the repository's config
 * includes. The file is in the action's directory, also where the workspace has that: in
 * the sandbox for allowed_non_write_users, commands can't change it there, but can change
 * RUNNER_TEMP. A run that is killed leaves the config as it is, but a step in action.yml
 * deletes the file, so later jobs don't use it.
 */
function setLfsConfigForSession(): () => void {
  if (lfsSettings.length === 0) return () => {};
  const text = toConfigText(lfsSettings);
  const config = resolveGitPath("config")!;
  // actionDenyRules covers it, since a URL that the workflow set can hold a password.
  const file = sessionFile(`${LFS_SETTINGS_FILE}-${randomUUID()}`);
  const path = file && resolve(file);
  try {
    try {
      if (!path) throw new Error("The action has no directory");
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, text, { mode: 0o600, flag: "wx" });
      appendFileSync(config, `\n${toConfigText([["include.path", path]])}`);
    } catch {
      // Claude can read this file. snapshotSessionFiles restores it.
      appendFileSync(config, `\n${text.replace(PASSWORD, "$1@")}`);
    }
  } catch (error) {
    core.warning(`Could not set Git LFS's config (${codeOf(error)})`);
  }
  return () => {
    if (path) rmSync(path, { force: true, recursive: true });
  };
}

/**
 * Moves the settings from disableGitPrograms out of the environment for the session.
 * Repository config and the wrappers keep them in force instead, and
 * snapshotSessionFiles puts the config back afterwards. Elsewhere the concern is a
 * repository git finds in a plain folder, with its own config. Git ignores
 * safe.bareRepository in repository config, so the session gets it from global config.
 * The returned function deletes a file that snapshotSessionFiles doesn't know of.
 */
export function prepareGitForSession({
  hooks,
}: {
  hooks: boolean;
}): () => void {
  // While the environment still keeps git from running programs.
  const gitDir = gitOutput("rev-parse", "--absolute-git-dir");
  const workTree = gitDir && gitOutput("rev-parse", "--show-toplevel");
  let lfsConfig: string | undefined;
  try {
    if (workTree) lfsConfig = recordLfsConfig();
  } catch {
    core.warning("Could not record .lfsconfig for the wrappers");
  }

  const count = Number.parseInt(process.env.GIT_CONFIG_COUNT ?? "", 10) || 0;
  const before = entriesBeforeAction ?? count;
  for (let i = before; i < count; i++) {
    delete process.env[`GIT_CONFIG_KEY_${i}`];
    delete process.env[`GIT_CONFIG_VALUE_${i}`];
  }
  if (before > 0) process.env.GIT_CONFIG_COUNT = String(before);
  else delete process.env.GIT_CONFIG_COUNT;
  entriesBeforeAction = undefined;

  // Before the global setting, which stops git from finding a bare repository here.
  if (gitDir) setInRepositoryConfig(gitProgramSettings({ hooks }));
  const undo = gitDir ? setLfsConfigForSession() : () => {};
  const [key, value] = NO_IMPLICIT_BARE_REPOSITORY;
  if (gitOutput("config", "--global", "--replace-all", key, value) === null) {
    core.warning(`Could not set ${key} for the session`);
  }

  try {
    if (hooks) writeSessionFile(".no-hooks", "");
    if (gitDir && workTree) {
      const home = process.env.HOME || homedir();
      writeSessionFile(".git-repo", `${gitDir}\n${workTree}\n${home}\n`);
      // scripts/git-push.sh has Git LFS upload nothing if this changes.
      writeSessionFile(".lfs-config", `${lfsConfig ?? "other"}\n`);
    }
  } catch (error) {
    core.warning(
      `Could not record git settings for the wrappers (${codeOf(error)})`,
    );
  }
  return undo;
}

function submoduleConfigs(): string[] {
  const modules = resolveGitPath("modules");
  if (!modules) return [];
  try {
    return readdirSync(modules, { recursive: true, encoding: "utf8" })
      .filter((path) => basename(path) === "config")
      .map((path) => join(modules, path));
  } catch {
    return []; // There are none
  }
}

/**
 * Takes out the sections that useCheckoutToken added in a run that was killed. Their token
 * is gone, and their empty helper turns off the runner's own.
 */
function removeLeftoverHelpers(): void {
  const section = new RegExp(
    `\\n\\[credential "[^\\n]*"\\]\\n\\thelper =\\n\\thelper = [^\\n]*/${SESSION_TOKEN_FILE}-[^\\n]*\\n`,
    "g",
  );
  const config = resolveGitPath("config");
  for (const path of [...(config ? [config] : []), ...submoduleConfigs()]) {
    try {
      const content = readFileSync(path, "latin1");
      const rest = content.replace(section, "");
      if (rest !== content) writeFileSync(path, rest, "latin1");
    } catch {
      // It isn't a file, or can't be changed
    }
  }
}

/** The config files of submodules that include one of these files. */
function submoduleConfigsIncluding(files: string[]): string[] {
  return submoduleConfigs().filter((config) => {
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
): () => void {
  const key = `credential.${server}.helper`;
  const submodules = submoduleConfigsIncluding(files).filter(
    // One that has a helper for the server uses that
    (config) => gitOutput("config", "--file", config, key) === null,
  );
  const temp = process.env.RUNNER_TEMP || tmpdir();
  // The name is different each time, like those that checkout gives its files.
  const name = `${SESSION_TOKEN_FILE}-${randomUUID()}.config`;
  const tokenFile = join(temp, name);
  writeFileSync(tokenFile, token, { mode: 0o600, flag: "wx" });
  // Git runs it through sh, which would strip Windows backslashes.
  const path = tokenFile.replaceAll("\\", "/").replaceAll("'", "'\\''");
  const helper = `!f() { ${guardForOldLfs(server)}[ "$1" = get ] || return 0; t="$(cat '${path}' 2>/dev/null)"; t="\${t:-$GH_TOKEN}"; [ -z "$t" ] || printf "username=x-access-token\\npassword=%s\\n" "$t"; }; f`;
  // The empty value is as in setHelper.
  const header = `\n[credential ${quoteForConfig(server)}]\n`;
  const section = `${header}\thelper =\n\thelper = ${quoteForConfig(helper)}\n`;
  const changes: (() => void)[] = [];
  let isSet = true;
  try {
    // At the end, after the helper for origin's username, so that this one counts.
    // snapshotSessionFiles restores this file.
    appendFileSync(resolveGitPath("config")!, section);
  } catch {
    isSet = false;
  }
  for (const config of submodules) {
    try {
      changes.push(addToSubmoduleConfig(config, section, header));
    } catch {
      isSet = false;
    }
  }
  if (!isSet) {
    core.warning("Could not give git a token in place of checkout's header");
  }

  return () => {
    // These warn rather than throw, and deleting the file can throw.
    for (const undo of changes) undo();
    rmSync(tokenFile, { force: true, recursive: true });
  };
}

/**
 * Adds a section to a submodule's config. The returned function takes it out and keeps what
 * else the session changed, without git, which would read config that a session can write.
 */
function addToSubmoduleConfig(
  path: string,
  text: string,
  header: string,
): () => void {
  const before = readSnapshot({ label: "a submodule's git config", path });
  const directory = realpathSync(dirname(path));
  appendFileSync(path, text);

  return () => {
    try {
      // A link in its place could lead to any file
      if (realpathSync(dirname(path)) !== directory) {
        throw new Error("The directory was replaced");
      }
      const now = readSnapshot(before);
      if (isUnchanged(before, now)) return;
      const content = now.content?.toString("latin1") ?? "";
      // Latin-1 keeps every byte intact.
      const added = Buffer.from(text).toString("latin1");
      const position = now.wasSymlink ? -1 : content.indexOf(added);
      const rest = content.slice(position + added.length);
      // Git can have added settings to the section.
      const kept = /^\s*[^\s[]/.test(rest) ? header : "";
      const target = restorePath(before);
      rmSync(target, { force: true, recursive: true });
      writeAsBefore(
        target,
        before,
        position < 0
          ? before.content
          : Buffer.from(content.slice(0, position) + kept + rest, "latin1"),
      );
      const isReplaced =
        now.wasSymlink !== before.wasSymlink ||
        content !== `${before.content?.toString("latin1")}${added}`;
      if (position < 0 && isReplaced) {
        core.warning(
          `The session changed ${before.label}, so it is back to how it was before`,
        );
      }
    } catch {
      core.warning(`Could not restore ${before.label} after the session`);
    }
  };
}

/**
 * Takes the tokens out of git's config for the session, where Claude could read them:
 * the action's from origin's URL, and the one that actions/checkout left. Git gets them
 * elsewhere instead. snapshotSessionFiles puts the config back for later steps, and the
 * returned function undoes the rest. Where checkout left a token, git keeps using that
 * one, whatever helper the action has set. The workflow chose what it may do, and it can
 * be read-only where the action's isn't.
 */
export function hideGitTokens(githubToken: string, server: string): () => void {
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
      `!f() { ${guardForOldLfs(url.origin)}` +
      't="${CLAUDE_ACTION_GIT_TOKEN:-$GH_TOKEN}"; [ "$1" != get ] || [ -z "$t" ] || echo "password=$t"; }; f';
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

  // The one that replaceCheckoutCredentials sets gives GH_TOKEN.
  const origin = `https://${new URL(server).host}`;
  const key = `credential.${origin}.helper`;
  const helper = gitOutput("config", "--local", key);
  if (helper?.includes(".git-credential-gh-token")) {
    const guarded = `!f() { ${guardForOldLfs(origin)}${helper.slice(1)} "$@"; }; f`;
    if (gitOutput("config", "--local", key, guarded) === null) {
      core.warning("Could not change git's credential helper for the session");
    }
  }

  // After the one above, because git sends a header rather than a URL's token.
  return checkout ? useCheckoutToken(checkout, server) : () => {};
}

/**
 * Sets the only credential helper for some URLs. The empty value turns off those set
 * elsewhere: they could answer first with an outdated token, or ask someone.
 */
const setHelper = (scope: string[], key: string, helper: string): boolean =>
  gitOutput("config", ...scope, "--replace-all", key, "") !== null &&
  gitOutput("config", ...scope, "--add", key, helper) !== null;
