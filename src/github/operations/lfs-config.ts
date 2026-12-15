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
 * Which Git LFS is installed. "old" is before 3.6.1. Those pass line breaks in a server's
 * URL on to git, which can make it ask for another server's credentials.
 */
export function installedLfs(): "none" | "old" | "current" {
  const script = `${checkLfs()}; check_lfs; [ -z "$any" ] || exit $old`;
  const { status } = spawnSync("sh", ["-c", `${script}; exit 2`], {
    stdio: "ignore",
  });
  return status === 1 ? "old" : status === 0 ? "current" : "none";
}

const quoteForShell = (text: string): string =>
  `'${text.replaceAll("\\", "/").replaceAll("'", "'\\''")}'`;

/**
 * Defines check_lfs in sh. Git can find another Git LFS than PATH, and its config can name
 * a third, so this checks them all. One whose version can't be told counts as old. So does
 * one that PATH has in the workspace, by a relative name or as a link into the workspace: a
 * pull request can supply that file, so this doesn't run it.
 */
function checkLfs(): string {
  const { GITHUB_WORKSPACE } = process.env;
  const workspaces = [process.cwd(), GITHUB_WORKSPACE || process.cwd()].map(
    quoteForShell,
  );
  return [
    'real() { (cd "$1" 2>/dev/null && pwd -P) || printf "%s\\n" "$1"; };',
    'in_workspace() { case "$1/" in "$a"/*|"$b"/*) ;; *) return 1 ;; esac; };',
    "check_lfs() { any=; old=0; safe=;",
    `a="$(real ${workspaces[0]})"; b="$(real ${workspaces[1]})";`,
    'dirs="$PATH"; case "$dirs" in *:) dirs="$dirs." ;; esac; set -f; IFS=:;',
    'for d in $dirs; do case "$d" in /*) ;; *) d="$a/$d" ;; esac; r="$(real "$d")";',
    'f="$r/git-lfs"; l="$r"; [ ! -L "$f" ] || l="$(readlink -f "$f" 2>/dev/null || echo "$a")";',
    'if in_workspace "$r" || in_workspace "$l";',
    'then [ ! -f "$f" ] || [ ! -x "$f" ] || { any=1; old=1; };',
    'else safe="$safe${safe:+:}$r"; fi; done; unset IFS; set +f; safe="${safe:-/nonexistent}";',
    'p="$(git config filter.lfs.process)"; p="${p%%filter-process*}"; [ -n "$p" ] || {',
    'p="$(git config filter.lfs.smudge)"; p="${p%%smudge *}"; };',
    '[ -z "$p" ] || { p="$(PATH="$safe"; eval "$p version" 2>/dev/null)"; p="${p:-unknown}"; };',
    'for v in "$(PATH="$safe"; git lfs version 2>/dev/null)"',
    '"$(PATH="$safe"; git-lfs version 2>/dev/null)" "$p"; do',
    '[ -z "$v" ] || any=1; case "$v" in',
    "git-lfs/[0-2].*|git-lfs/3.[0-5].*|git-lfs/3.6.0*) old=1 ;;",
    "''|git-lfs/[0-9]*) ;; *) old=1 ;; esac; done; }",
  ].join(" ");
}

/**
 * The start of a credential helper for `server`, in sh, that ends it without an answer if
 * an old Git LFS could be asking, unless git's config says that it uses that server. Other
 * servers can make such a version ask for a token that isn't for them, see installedLfs, and a
 * .lfsconfig can name any server. Git LFS asks with `git credential`, as other programs do,
 * and git itself runs the helper from another process. Where the system doesn't tell which
 * process it is, this takes it for Git LFS.
 */
export function guardForOldLfs(server: string): string {
  const { protocol, host } = new URL(server);
  const escaped = host.replace(/[^a-z0-9:-]/g, "[$&]");
  return [
    "is_for_lfs() { for k in lfs.url lfs.pushurl; do git config $k | tr A-Z a-z |",
    // Only a repository's, because another page there could lead to another server
    `grep -Eq '^${protocol}//([a-z0-9._-]*@)?${escaped}/[^/?#]+/[^/?#]+/info/lfs/?$' ||`,
    "return 1; done; };",
    "is_git() { { tr '\\0' '\\n' </proc/$PPID/cmdline ||",
    "ps -ww -o args= -p $PPID | tr ' ' '\\n'; } 2>/dev/null |",
    "grep -Eq '^(.*/)?(git-)?remote-https?$'; };",
    `${checkLfs()};`,
    'if [ "$1" = get ] && ! is_for_lfs && ! is_git; then check_lfs;',
    "[ $old = 0 ] || exit 0; fi; ",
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
