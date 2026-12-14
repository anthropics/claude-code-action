import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { execFileSync } from "child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { checkAndCommitOrDeleteBranch } from "../src/github/operations/branch-cleanup";
import { recordLfsConfig } from "../src/github/operations/lfs-config";

// Git LFS is replaced with a script that records uploads, so these only test whether
// the action starts one.
const BRANCH = "claude/issue-1";
const TRUSTED = "[lfs]\n\turl = https://lfs.example.com\n";
const CHANGED = "[lfs]\n\tpushurl = https://other.example.com\n";

let dir: string;
let originalCwd: string;
let originalPath: string | undefined;
let spies: any[];

const git = (...args: string[]) =>
  execFileSync("git", args, { encoding: "utf8", stdio: "pipe" }).trim();

beforeEach(() => {
  originalCwd = process.cwd();
  originalPath = process.env.PATH;
  dir = mkdtempSync(join(tmpdir(), "lfs-config-"));
  mkdirSync(join(dir, "bin"));
  writeFileSync(
    join(dir, "bin/git-lfs"),
    `#!/bin/sh\ncase "$1" in\nls-files) echo a.bin ;;\npush) echo "$@" >> '${dir}/uploads' ;;\nesac\n`,
    { mode: 0o755 },
  );
  process.env.PATH = `${join(dir, "bin")}:${originalPath}`;
  execFileSync("git", ["init", "-q", "--bare", join(dir, "origin.git")]);
  execFileSync("git", ["init", "-q", "-b", BRANCH, join(dir, "repo")]);
  process.chdir(join(dir, "repo"));
  git("config", "user.email", "test@example.com");
  git("config", "user.name", "Test");
  git("remote", "add", "origin", join(dir, "origin.git"));
  spies = (["log", "error"] as const).map((name) =>
    spyOn(console, name).mockImplementation(() => {}),
  );
});

afterEach(() => {
  process.chdir(originalCwd);
  process.env.PATH = originalPath;
  spies.forEach((spy) => spy.mockRestore());
  rmSync(dir, { recursive: true, force: true });
});

/** Starts a branch, lets a session change it, and reports what cleanup uploads. */
async function cleanUp({
  before,
  earlierStep = () => {},
  session = () => {},
}: {
  before?: string;
  earlierStep?: () => void;
  session?: () => void;
}) {
  if (before !== undefined) writeFileSync(".lfsconfig", before);
  writeFileSync("a.txt", "a\n");
  git("add", "-A");
  git("commit", "-qm", "base");
  git("push", "-q", "origin", BRANCH);
  const sha = git("rev-parse", "HEAD");
  earlierStep();
  recordLfsConfig();
  writeFileSync("a.bin", "from the session\n");
  session();

  const result = await checkAndCommitOrDeleteBranch(
    {
      rest: {
        repos: {
          getBranch: async () => ({ data: {} }),
          compareCommitsWithBasehead: async () => ({
            data: { total_commits: 0 },
          }),
        },
      },
    } as any,
    "owner",
    "repo",
    BRANCH,
    "main",
    false,
  );
  expect(result.shouldDeleteBranch).toBe(false);
  return {
    uploaded: existsSync(join(dir, "uploads")),
    pushed: git("ls-remote", "origin", BRANCH).split("\t")[0] !== sha,
  };
}

const DONE = { uploaded: true, pushed: true };
const STOPPED = { uploaded: false, pushed: false };

test("uploads when .lfsconfig didn't change", async () => {
  expect(await cleanUp({ before: TRUSTED })).toEqual(DONE);
});

test("uploads when there is no .lfsconfig", async () => {
  expect(await cleanUp({})).toEqual(DONE);
});

test("uploads when only line endings differ, as after a checkout on Windows", async () => {
  const session = () => {
    git("config", "core.autocrlf", "true");
    writeFileSync(".lfsconfig", TRUSTED.replaceAll("\n", "\r\n"));
  };
  expect(await cleanUp({ before: TRUSTED, session })).toEqual(DONE);
});

test.each([
  ["adds", undefined, () => writeFileSync(".lfsconfig", CHANGED)],
  ["changes", TRUSTED, () => writeFileSync(".lfsconfig", CHANGED)],
  [
    "adds an ignored",
    undefined,
    () => {
      writeFileSync(".gitignore", ".lfsconfig\n");
      writeFileSync(".lfsconfig", CHANGED);
    },
  ],
  [
    "links",
    undefined,
    () => {
      writeFileSync("other", CHANGED);
      symlinkSync("other", ".lfsconfig");
    },
  ],
  [
    "commits",
    undefined,
    () => {
      writeFileSync(".lfsconfig", CHANGED);
      git("add", "-f", ".lfsconfig");
      git("commit", "-qm", "session");
      git("update-index", "--skip-worktree", ".lfsconfig");
      rmSync(".lfsconfig");
    },
  ],
])("stops when the session %s .lfsconfig", async (_, before, session) => {
  expect(await cleanUp({ before, session })).toEqual(STOPPED);
});

test("uploads when an earlier step changed .lfsconfig", async () => {
  const earlierStep = () => writeFileSync(".lfsconfig", CHANGED);
  expect(await cleanUp({ before: TRUSTED, earlierStep })).toEqual(DONE);
});

test("stops when the session brings back the version an earlier step replaced", async () => {
  const earlierStep = () => writeFileSync(".lfsconfig", TRUSTED);
  const session = () => git("checkout", "--", ".lfsconfig");
  expect(await cleanUp({ before: CHANGED, earlierStep, session })).toEqual(
    STOPPED,
  );
});

test("stops when the session commits a large file", async () => {
  const session = () => {
    writeFileSync(".lfsconfig", `${CHANGED}${"# padding\n".repeat(200_000)}`);
    git("add", "-f", ".lfsconfig");
    git("commit", "-qm", "session");
    git("update-index", "--skip-worktree", ".lfsconfig");
    rmSync(".lfsconfig");
  };
  expect(await cleanUp({ session })).toEqual(STOPPED);
});

test("uploads when an earlier step left .lfsconfig out", async () => {
  const earlierStep = () => {
    git("update-index", "--skip-worktree", ".lfsconfig");
    rmSync(".lfsconfig");
  };
  expect(await cleanUp({ before: TRUSTED, earlierStep })).toEqual(DONE);
});

test("records nothing of a file that .lfsconfig links to", async () => {
  const outside = join(dir, "outside");
  writeFileSync(outside, TRUSTED);
  symlinkSync(outside, ".lfsconfig");
  expect(recordLfsConfig()).toBe("other");
  expect(await cleanUp({})).toEqual(STOPPED);
});
