import { execFileSync } from "child_process";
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

/** Whether Git LFS would read the same as before the session. */
export function isLfsConfigUnchanged(): boolean {
  try {
    const now = currentDigest();
    return now !== "other" && now === before;
  } catch {
    return false;
  }
}

/**
 * The git settings with which Git LFS works as on the branch at `ref`: every setting
 * that it takes from a .lfsconfig and that names a server or leaves files out. Git's
 * config outranks .lfsconfig, so with these set, the one in the checkout doesn't count.
 * What git's config sets already isn't in the result.
 */
export function trustedLfsSettings(ref: string): [string, string][] {
  const read = (...args: string[]): string | undefined => {
    try {
      return git(args).toString().trimEnd();
    } catch {
      return undefined;
    }
  };
  const inConfig = (key: string) => read("config", "--get", key);
  const onBranch = (key: string) =>
    read("config", "--blob", `${ref}:.lfsconfig`, "--get", key);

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
