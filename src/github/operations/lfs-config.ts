import { execFileSync } from "child_process";
import {
  accessSync,
  constants,
  lstatSync,
  readFileSync,
  realpathSync,
  statSync,
} from "fs";
import {
  delimiter,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from "path";

// What Git LFS would read before the session. Only a digest is kept, because a link could
// lead to a file that Claude can't read.
let before: string | undefined;

const git = (args: string[], input?: Uint8Array): Buffer =>
  execFileSync("git", args, {
    input,
    stdio: ["pipe", "pipe", "ignore"],
    maxBuffer: Infinity,
    env: { ...process.env },
  });

const digestOf = (content: Buffer): string =>
  git(["hash-object", "--stdin"], content).toString().trim();

function exists(object: string): boolean {
  try {
    git(["cat-file", "-e", object]);
    return true;
  } catch {
    return false;
  }
}

/**
 * The digest of the .lfsconfig that Git LFS reads, which names the server it uploads to:
 * the file on disk, or the one in the index or HEAD if there is none. "other" is one that
 * is not a regular file. scripts/git-push.sh does the same.
 */
function currentDigest(): string {
  const root = git(["rev-parse", "--show-toplevel"]).toString().trim();
  const path = join(root, ".lfsconfig");
  const stats = lstatSync(path, { throwIfNoEntry: false });
  if (stats) return stats.isFile() ? digestOf(readFileSync(path)) : "other";
  const object = [":.lfsconfig", "HEAD:.lfsconfig"].find(exists);
  return object ? digestOf(git(["cat-file", "blob", object])) : "none";
}

/** Remembers what Git LFS would read before the session, and returns its digest. */
export function recordLfsConfig(): string {
  before = undefined;
  before = currentDigest();
  return before;
}

const namesOf = (path: string): string[] => {
  try {
    return [resolve(path), realpathSync(path)];
  } catch {
    return [resolve(path)];
  }
};

/** Whether a path is in the workspace, by its name or by where links lead. */
function isInWorkspace(path: string): boolean {
  const { GITHUB_WORKSPACE } = process.env;
  const roots = [process.cwd(), GITHUB_WORKSPACE || process.cwd()];
  return roots.flatMap(namesOf).some((root) =>
    namesOf(path).some((name) => {
      const inRoot = relative(root, name);
      return inRoot.split(sep)[0] !== ".." && !isAbsolute(inRoot);
    }),
  );
}

/**
 * Whether a pull request can't supply what is at a path. One with ".." is refused, because a
 * link in the workspace can decide where that leads.
 */
const isOutside = (path: string): boolean =>
  isAbsolute(path) &&
  !path.split(/[\\/]/).includes("..") &&
  ![path, dirname(path)].some(isInWorkspace);

function isCurrentLfs(path: string): boolean {
  // Git LFS runs git. On Windows, the variable can have another case.
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([name]) => !/^path$/i.test(name)),
  );
  env.PATH = (process.env.PATH ?? "")
    .split(delimiter)
    .filter((name) => isAbsolute(name) && isOutside(`${name}${sep}git`))
    .join(delimiter);
  try {
    const version = execFileSync(path, ["version"], {
      // A version manager could take which program to run from the working directory.
      cwd: dirname(path),
      env,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    const [, major = 0, minor = 0, patch = 0] =
      /^git-lfs\/(\d+)\.(\d+)\.(\d+)/.exec(version)?.map(Number) ?? [];
    return (
      major > 3 || (major === 3 && (minor > 6 || (minor === 6 && patch > 0)))
    );
  } catch {
    return false;
  }
}

/**
 * Which Git LFS is installed. "old" is before 3.6.1. Those pass line breaks in a server's
 * URL on to git, which can make it ask for another server's credentials. Counted as old are
 * also one whose version can't be told and, because a pull request can supply the file and
 * this would run it, one in the workspace or with a relative name or "..". If there are several, all
 * have to be current, also the one that git's config names.
 */
export function installedLfs(): "none" | "old" | "current" {
  const read = (...args: string[]): string => {
    try {
      return git(args).toString().trim();
    } catch {
      return "";
    }
  };
  const isUsable = (path: string): boolean => {
    try {
      accessSync(path, constants.X_OK);
      return statSync(path).isFile();
    } catch {
      return false;
    }
  };

  const found = new Set<string>();
  for (const key of ["filter.lfs.process", "filter.lfs.smudge"]) {
    const command = read("config", key);
    if (!command || /^git[- ]lfs\s/.test(command)) continue;
    const parts = /^(?:"([^"$`\\]+)"|'([^']+)'|([^\s"'$`\\~]+))\s/.exec(
      command,
    );
    const program = parts?.slice(1).find(Boolean);
    if (!program || !isAbsolute(program) || !isUsable(program)) return "old";
    found.add(program);
  }
  const name = process.platform === "win32" ? "git-lfs.exe" : "git-lfs";
  // Git looks in its own directory first.
  const path = `${read("--exec-path")}${delimiter}${process.env.PATH ?? ""}`;
  for (const directory of path.split(delimiter)) {
    // join would drop the "." of a relative name
    const program = `${directory || "."}${sep}${name}`;
    if (isUsable(program)) found.add(program);
  }

  const programs = [...found];
  if (programs.length === 0) return "none";
  return programs.every(isOutside) && programs.every(isCurrentLfs)
    ? "current"
    : "old";
}

/**
 * The start of a credential helper for `server`, in sh, unless the installed Git LFS is
 * current. It ends the helper without an answer if an old Git LFS could be asking, unless
 * git's config says that it uses that server. Other servers can make such a version ask for a
 * token that isn't for them, see installedLfs, and a .lfsconfig can name any server. Git LFS
 * asks with `git credential`, as other programs do, and git itself runs the helper from
 * another process. Where the system doesn't tell which process it is, this takes it for Git
 * LFS.
 */
export function guardForOldLfs(server: string): string {
  const installed = installedLfs();
  // The session can install an old one. Elsewhere, this could stop git itself, see is_git.
  const canBeOld = installed === "none" && process.platform === "linux";
  if (installed !== "old" && !canBeOld) return "";
  const { protocol, host } = new URL(server);
  const escaped = host.replace(/[^a-z0-9:-]/g, "[$&]");
  return [
    // Not the ones in the workspace, if PATH has that. Git puts its own directory first.
    'match() { PATH="/usr/bin:/bin:$PATH" grep -Eq "$1"; };',
    "is_for_lfs() { for k in lfs.url lfs.pushurl; do git config $k |",
    'PATH="/usr/bin:/bin:$PATH" tr A-Z a-z |',
    // Only a repository's, because another page there could lead to another server
    `match '^${protocol}//([a-z0-9._-]*@)?${escaped}/[^/?#]+/[^/?#]+/info/lfs/?$' ||`,
    "return 1; done; };",
    "is_git() { (PATH=\"/usr/bin:/bin:$PATH\"; tr '\\0' '\\n' </proc/$PPID/cmdline ||",
    "ps -ww -o args= -p $PPID | tr ' ' '\\n') 2>/dev/null |",
    "match '^(.*/)?(git-)?remote-https?$'; };",
    '[ "$1" != get ] || is_for_lfs || is_git || exit 0; ',
  ].join(" ");
}

/** Whether Git LFS would read the same as before the session. */
export function isLfsConfigUnchanged(): boolean {
  try {
    const now = currentDigest();
    return now !== "other" && now === before;
  } catch {
    return false;
  }
}

/** Where Git LFS finds .lfsconfig now, as arguments for git config. */
function currentSource(): string[] | undefined {
  try {
    const root = git(["rev-parse", "--show-toplevel"]).toString().trim();
    const path = join(root, ".lfsconfig");
    if (lstatSync(path, { throwIfNoEntry: false })) return ["--file", path];
  } catch {
    // A bare repository
  }
  const object = [":.lfsconfig", "HEAD:.lfsconfig"].find(exists);
  return object ? ["--blob", object] : undefined;
}

/**
 * The git settings with which Git LFS works as on the branch at `ref`, or as it does now
 * without one: every setting that it takes from a .lfsconfig and that names a server or
 * leaves files out. Git's config outranks .lfsconfig, so with these set, the one in the
 * checkout doesn't count. What git's config sets already isn't in the result.
 */
export function trustedLfsSettings(ref?: string): [string, string][] {
  const source = ref ? ["--blob", `${ref}:.lfsconfig`] : currentSource();
  const read = (...args: string[]): string | undefined => {
    try {
      return git(args).toString().trimEnd();
    } catch {
      return undefined;
    }
  };
  const inConfig = (key: string) => read("config", "--get", key);
  const onBranch = (key: string) => {
    const value = source && read("config", ...source, "--get", key);
    // See installedLfs. No server needs these.
    const unsafe = /url$/.test(key) ? /%0[ad]|[\r\n]/i : /[\r\n]/;
    const isUnsafe = unsafe.test(value ?? "");
    return isUnsafe ? undefined : value;
  };

  // Where Git LFS finds the server from origin's URL. It looks up the token by itself.
  const fromOrigin = (...args: string[]): string | undefined => {
    const remote = read("remote", "get-url", ...args, "origin");
    if (!remote || !/^https?:/i.test(remote)) return remote;
    try {
      const url = new URL(remote);
      url.password = "";
      // The action sets this one so that rewrite rules for the server don't match.
      if (url.username !== "x-access-token") url.username = "";
      const path = url.pathname.replace(/\/$/, "");
      url.pathname = `${path.endsWith(".git") ? path : `${path}.git`}/info/lfs`;
      return url.href;
    } catch {
      return undefined;
    }
  };

  // In the order in which Git LFS looks
  const url = inConfig("lfs.url") ?? onBranch("lfs.url");
  const remoteUrl =
    inConfig("remote.origin.lfsurl") ?? onBranch("remote.origin.lfsurl");
  const settings: [string, string | undefined][] = [
    ["lfs.url", url ?? remoteUrl ?? fromOrigin()],
    [
      "lfs.pushurl",
      onBranch("lfs.pushurl") ??
        url ??
        inConfig("remote.origin.lfspushurl") ??
        remoteUrl ??
        fromOrigin("--push"),
    ],
    ["lfs.fetchinclude", onBranch("lfs.fetchinclude") ?? ""],
    ["lfs.fetchexclude", onBranch("lfs.fetchexclude") ?? ""],
    ["lfs.skipdownloaderrors", onBranch("lfs.skipdownloaderrors") ?? "false"],
  ];
  return settings.flatMap(([key, value]): [string, string][] =>
    value !== undefined && inConfig(key) === undefined ? [[key, value]] : [],
  );
}
