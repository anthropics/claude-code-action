import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execFileSync } from "child_process";
import { mkdtempSync, rmSync, writeFileSync } from "fs";
import { join } from "path";
import { setupBranch } from "../src/github/operations/branch";
import { mockPullRequestCommentContext } from "./mockContext";

// Tag mode (issue_comment) drives setupBranch for open PRs. In a repository
// using the SHA-256 object format, headRefOid is a 64-character OID; the
// validation added in #1915 only accepted 40-character SHA-1 IDs and threw
// "Unexpected head SHA" before any checkout could happen (#2145).
describe("setupBranch in SHA-256 repositories", () => {
  let originalCwd: string;
  let dir: string;

  const git = (cwd: string, ...args: string[]) =>
    execFileSync(
      "git",
      [
        "-c",
        "user.name=t",
        "-c",
        "user.email=t@example.com",
        "-c",
        "commit.gpgsign=false",
        ...args,
      ],
      { cwd, encoding: "utf8", stdio: "pipe" },
    ).trim();

  const commit = (repo: string, file: string, content: string) => {
    writeFileSync(join(repo, file), content);
    git(repo, "add", file);
    git(repo, "commit", "-m", content);
  };

  // Builds a source repo with a `feature` branch one commit ahead of `trunk`
  // and a checkout repo cloned from it, then returns the feature head OID.
  const createRepos = (objectFormat?: "sha256"): string => {
    const formatArgs = objectFormat ? ["--object-format=sha256"] : [];
    const source = join(dir, "source");
    git(dir, "init", ...formatArgs, "-b", "trunk", source);
    git(source, "config", "uploadpack.allowAnySHA1InWant", "true");
    commit(source, "README.md", "base");
    git(source, "checkout", "-b", "feature");
    commit(source, "change.txt", "change");
    const head = git(source, "rev-parse", "HEAD");
    git(source, "checkout", "trunk");

    const checkout = join(dir, "checkout");
    git(dir, "init", ...formatArgs, checkout);
    git(checkout, "remote", "add", "origin", `file://${source}`);
    git(checkout, "fetch", "--depth=1", "origin", "trunk");
    git(checkout, "checkout", "-B", "trunk", "origin/trunk");
    process.chdir(checkout);
    return head;
  };

  const checkOutPullRequest = (headRefOid: string) =>
    setupBranch(
      {} as any,
      {
        contextData: {
          state: "OPEN",
          headRefName: "feature",
          headRefOid,
          baseRefName: "trunk",
          isCrossRepository: false,
          commits: { totalCount: 1 },
        },
      } as any,
      mockPullRequestCommentContext,
      undefined,
      false,
    );

  beforeEach(() => {
    originalCwd = process.cwd();
    dir = mkdtempSync(join("/tmp", "setup-branch-sha256-"));
  });

  afterEach(() => {
    process.chdir(originalCwd);
    rmSync(dir, { recursive: true, force: true });
  });

  test("checks out an open PR whose head is a 64-character SHA-256 OID", async () => {
    const head = createRepos("sha256");
    expect(head).toMatch(/^[0-9a-f]{64}$/);

    const result = await checkOutPullRequest(head);

    expect(result).toEqual({
      baseBranch: "trunk",
      currentBranch: "feature",
      isFork: false,
    });
    expect(git(".", "rev-parse", "HEAD")).toBe(head);
  });

  test("still checks out an open PR whose head is a 40-character SHA-1 OID", async () => {
    const head = createRepos();
    expect(head).toMatch(/^[0-9a-f]{40}$/);

    const result = await checkOutPullRequest(head);

    expect(result).toEqual({
      baseBranch: "trunk",
      currentBranch: "feature",
      isFork: false,
    });
    expect(git(".", "rev-parse", "HEAD")).toBe(head);
  });

  test.each([
    "a".repeat(41),
    "a".repeat(63),
    "a".repeat(65),
    "A".repeat(64),
    "g".repeat(64),
  ])("rejects a malformed head SHA %p", async (badSha) => {
    process.chdir(dir);
    await expect(checkOutPullRequest(badSha)).rejects.toThrow(
      `Unexpected head SHA for PR #789: ${badSha}`,
    );
  });
});
