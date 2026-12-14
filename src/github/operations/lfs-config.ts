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

// A checkout on Windows can change the line endings.
const digestOf = (content: Buffer): string =>
  git(
    ["hash-object", "--stdin"],
    content.filter((byte) => byte !== 13),
  )
    .toString()
    .trim();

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
