import { execFileSync, spawnSync } from "child_process";
import { lstatSync, readFileSync } from "fs";
import { join } from "path";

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

/**
 * Whether the installed Git LFS is older than 3.6.1. Those pass line breaks in a server's
 * URL on to git, which can make it ask for another server's credentials.
 */
export function isOldLfs(): boolean {
  const script = `${IS_OLD_LFS}; is_old_lfs`;
  return spawnSync("sh", ["-c", script], { stdio: "ignore" }).status === 0;
}

// Git can find another one than PATH, and its config can name a third, so this checks them
// all. An unknown version counts as old.
const IS_OLD_LFS = [
  'is_old_lfs() { p="$(git config filter.lfs.process || git config filter.lfs.smudge)";',
  'p="${p%% *}"; case "$p" in *git-lfs*) ;; *) p=: ;; esac; for v in',
  '"$(git lfs version 2>/dev/null)" "$(git-lfs version 2>/dev/null)"',
  '"$(eval "$p version" 2>/dev/null)"; do',
  'case "$v" in',
  "git-lfs/[0-2].*|git-lfs/3.[0-5].*|git-lfs/3.6.0*) return 0 ;;",
  "''|git-lfs/[0-9]*) ;; *) return 0 ;; esac; done; return 1; }",
].join(" ");

/**
 * The start of a credential helper for `server`, in sh, that ends it without an answer if
 * an old Git LFS could be asking, unless git's config says that it uses that server. Other
 * servers can make such a version ask for a token that isn't for them, see isOldLfs, and a
 * .lfsconfig can name any server. Git LFS asks with `git credential`, as other programs do,
 * and git itself runs the helper from another process. Where the system doesn't tell which
 * process it is, this takes it for Git LFS.
 */
export function guardForOldLfs(server: string): string {
  const { protocol, host } = new URL(server);
  return [
    "is_for_lfs() { for k in lfs.url lfs.pushurl; do",
    'case "$(git config $k | tr A-Z a-z |',
    `sed 's#^\\(https*:\\)//[a-z0-9._-]*@#\\1//#')" in`,
    `'${protocol}//${host}'/*) ;; *) return 1 ;; esac; done; };`,
    "is_git() { { tr '\\0' '\\n' </proc/$PPID/cmdline ||",
    "ps -ww -o args= -p $PPID | tr ' ' '\\n'; } 2>/dev/null |",
    "grep -Eq '^(.*/)?(git-)?remote-https?$'; };",
    `${IS_OLD_LFS};`,
    "if ! is_for_lfs && ! is_git && is_old_lfs; then exit 0; fi; ",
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
    // See isOldLfs. No server needs these.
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
