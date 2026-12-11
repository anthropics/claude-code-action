import { describe, expect, test, beforeEach, afterEach } from "bun:test";
import { execFileSync } from "child_process";
import { mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { pathToFileURL } from "url";
import { setupBranch } from "../src/github/operations/branch";
import { createMockContext } from "./mockContext";

const octokits = {
  rest: {
    repos: { get: async () => ({ data: { default_branch: "main" } }) },
    git: { getRef: async () => ({ data: { object: { sha: "abc1234" } } }) },
  },
} as any;

const githubData = {
  contextData: { title: "Add feature", labels: { nodes: [] } },
} as any;

// ':' is rejected by validateBranchName. The signing path used to skip that
// check and only fail on the file ops server's first commit (a 422).
const INVALID_TEMPLATE = "{{prefix}}release:{{entityNumber}}";

const loggedErrors: string[] = [];

describe("setupBranch generated branch name validation", () => {
  let originalCwd: string;
  let tempDir: string;
  let exitCode: number | undefined;
  let originalExit: typeof process.exit;
  let originalError: typeof console.error;

  beforeEach(() => {
    originalCwd = process.cwd();
    // Not a git repo, so the remote existence probe fails and setupBranch
    // continues with the generated name.
    tempDir = mkdtempSync(join("/tmp", "setup-branch-"));
    process.chdir(tempDir);

    exitCode = undefined;
    loggedErrors.length = 0;
    originalExit = process.exit;
    originalError = console.error;
    console.error = (...args: unknown[]) => {
      loggedErrors.push(args.map(String).join(" "));
    };
    process.exit = ((code?: number) => {
      exitCode = code;
      throw new Error("process.exit called");
    }) as typeof process.exit;
  });

  afterEach(() => {
    process.exit = originalExit;
    console.error = originalError;
    process.chdir(originalCwd);
    rmSync(tempDir, { recursive: true, force: true });
  });

  for (const useCommitSigning of [true, false]) {
    test(`rejects an invalid generated branch name with use_commit_signing: ${useCommitSigning}`, async () => {
      const context = createMockContext({
        isPR: false,
        entityNumber: 42,
        inputs: {
          useCommitSigning,
          branchPrefix: "claude/",
          branchNameTemplate: INVALID_TEMPLATE,
        },
      });

      await expect(
        setupBranch(octokits, githubData, context, undefined, false),
      ).rejects.toThrow("process.exit called");
      expect(exitCode).toBe(1);
      // Must fail on the name itself, not on a later git or API call.
      expect(loggedErrors.join("\n")).toContain(
        'Invalid branch name: "claude/release:42"',
      );
    });
  }
});

describe("setupBranch PR head SHA validation", () => {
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

  beforeEach(() => {
    originalCwd = process.cwd();
    dir = mkdtempSync(join(tmpdir(), "setup-branch-sha-"));
  });

  afterEach(() => {
    process.chdir(originalCwd);
    rmSync(dir, { recursive: true, force: true });
  });

  test("checks out an open PR in a SHA-256 repository", async () => {
    const source = join(dir, "source");
    git(dir, "init", "--object-format=sha256", "-b", "main", source);
    git(source, "config", "uploadpack.allowAnySHA1InWant", "true");
    writeFileSync(join(source, "README.md"), "base\n");
    git(source, "add", "README.md");
    git(source, "commit", "-m", "initial");

    git(source, "checkout", "-b", "feat/sha256");
    writeFileSync(join(source, "change.txt"), "sha256 change\n");
    git(source, "add", "change.txt");
    git(source, "commit", "-m", "pr commit");
    const headSha = git(source, "rev-parse", "HEAD");
    expect(headSha).toMatch(/^[0-9a-f]{64}$/);
    git(source, "checkout", "main");

    const checkout = join(dir, "checkout");
    git(dir, "init", "--object-format=sha256", "-b", "main", checkout);
    git(checkout, "remote", "add", "origin", pathToFileURL(source).href);
    git(checkout, "fetch", "origin", "main");
    git(checkout, "checkout", "-B", "main", "origin/main");
    process.chdir(checkout);

    const context = createMockContext({
      isPR: true,
      eventName: "pull_request",
      entityNumber: 3,
      payload: {
        pull_request: {
          head: { sha: headSha },
        },
      } as any,
    });

    const prGithubData = {
      contextData: {
        state: "OPEN",
        headRefName: "feat/sha256",
        headRefOid: headSha,
        baseRefName: "main",
        isCrossRepository: false,
        commits: { totalCount: 1 },
      },
    } as any;

    const result = await setupBranch(
      {} as any,
      prGithubData,
      context,
      undefined,
      false,
    );

    expect(result).toEqual({
      baseBranch: "main",
      currentBranch: "feat/sha256",
      isFork: false,
    });
    expect(git(checkout, "rev-parse", "HEAD")).toBe(headSha);
  });

  test.each([
    "a".repeat(39),
    "a".repeat(41),
    "a".repeat(63),
    "a".repeat(65),
    "A".repeat(64),
    "g".repeat(64),
  ])("rejects invalid PR head SHA %p", async (badSha) => {
    process.chdir(dir);
    const context = createMockContext({
      isPR: true,
      eventName: "pull_request",
      entityNumber: 3,
      payload: {
        pull_request: {
          head: { sha: badSha },
        },
      } as any,
    });

    const prGithubData = {
      contextData: {
        state: "OPEN",
        headRefName: "feat/bad-sha",
        headRefOid: badSha,
        baseRefName: "main",
        isCrossRepository: false,
        commits: { totalCount: 1 },
      },
    } as any;

    await expect(
      setupBranch({} as any, prGithubData, context, undefined, false),
    ).rejects.toThrow(`Unexpected head SHA for PR #3: ${badSha}`);
  });
});
