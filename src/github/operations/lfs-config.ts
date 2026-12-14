import { execFileSync } from "child_process";
import { lstatSync, readFileSync } from "fs";
import { join } from "path";

// Git LFS uploads to the server that .lfsconfig names. It reads the file on disk, or the
// one in the index or HEAD if there is none.
const REVISIONS = [":.lfsconfig", "HEAD:.lfsconfig"];

// Each version's digest, as scripts/git-push.sh computes it. Only digests are kept,
// because a link could lead to a file that Claude can't read.
let before: Set<string> | undefined;

const git = (args: string[], input?: Uint8Array): Buffer =>
  execFileSync("git", args, {
    input,
    stdio: ["pipe", "pipe", "ignore"],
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

/** The digest of each version there is, with null for one that is not a regular file. */
function currentDigests(): (string | null)[] {
  const digests: (string | null)[] = [];
  const root = git(["rev-parse", "--show-toplevel"]).toString().trim();
  const path = join(root, ".lfsconfig");
  const stats = lstatSync(path, { throwIfNoEntry: false });
  if (stats) digests.push(stats.isFile() ? digestOf(readFileSync(path)) : null);
  for (const revision of REVISIONS) {
    let content: Buffer;
    try {
      content = git(["cat-file", "blob", revision]);
    } catch {
      continue; // It has none
    }
    digests.push(digestOf(content));
  }
  return digests;
}

/** Remembers each version there is before the session, and returns their digests. */
export function recordLfsConfig(): string[] {
  before = undefined;
  before = new Set(currentDigests().filter((digest) => digest !== null));
  return [...before];
}

/** Whether every version there is now was there before the session. */
export function hasLfsConfigFromBefore(): boolean {
  try {
    return currentDigests().every(
      (digest) => digest !== null && !!before?.has(digest),
    );
  } catch {
    return false;
  }
}
