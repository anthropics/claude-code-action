import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execFileSync } from "child_process";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdtempSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "fs";
import { dirname, isAbsolute, join } from "path";
import { restoreConfigFromBase } from "../src/github/operations/restore-config";

const CLAUDE_PR_EXCLUDE_PATTERN = "/.claude-pr/";

describe("restoreConfigFromBase", () => {
  let originalCwd: string;
  let tempDir = "";
  let repoDir: string;
  let remoteDir: string;

  beforeEach(() => {
    originalCwd = process.cwd();
    tempDir = mkdtempSync(join("/tmp", "restore-config-"));
    repoDir = join(tempDir, "repo");
    remoteDir = join(tempDir, "origin.git");

    execFileSync("git", ["init", "--bare", remoteDir], { stdio: "pipe" });
    execFileSync("git", ["init", repoDir], { stdio: "pipe" });
    git(["checkout", "-b", "main"]);
    git(["config", "user.email", "test@example.com"]);
    git(["config", "user.name", "Test User"]);

    writeRepoFile("CLAUDE.md", "base claude instructions\n");
    writeRepoFile(
      ".claude/settings.json",
      `${JSON.stringify({ source: "base" })}\n`,
    );
    writeRepoFile("src/index.ts", "export const base = true;\n");

    git(["add", "CLAUDE.md", ".claude/settings.json", "src/index.ts"]);
    git(["commit", "-m", "base config"]);
    git(["remote", "add", "origin", remoteDir]);
    git(["push", "-u", "origin", "main"]);

    git(["checkout", "-b", "pr"]);
    writeRepoFile("CLAUDE.md", "pr claude instructions\n");
    writeRepoFile(
      ".claude/settings.json",
      `${JSON.stringify({ source: "pr" })}\n`,
    );
    git(["add", "CLAUDE.md", ".claude/settings.json"]);
    git(["commit", "-m", "pr config"]);

    process.chdir(repoDir);
  });

  afterEach(() => {
    process.chdir(originalCwd);
    if (tempDir) {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  test("preserves PR sensitive files while excluding .claude-pr from broad staging", () => {
    const gitignoreExistedBefore = existsRepoFile(".gitignore");
    const gitignoreContentsBefore = gitignoreExistedBefore
      ? readRepoFile(".gitignore")
      : "";

    restoreConfigFromBase("main");

    expect(readRepoFile(".claude-pr/CLAUDE.md")).toBe(
      "pr claude instructions\n",
    );
    expect(readRepoFile(".claude-pr/.claude/settings.json")).toBe(
      `${JSON.stringify({ source: "pr" })}\n`,
    );
    expect(readRepoFile("CLAUDE.md")).toBe("base claude instructions\n");
    expect(readRepoFile(".claude/settings.json")).toBe(
      `${JSON.stringify({ source: "base" })}\n`,
    );
    expect(git(["check-ignore", ".claude-pr/CLAUDE.md"]).trim()).toBe(
      ".claude-pr/CLAUDE.md",
    );
    expect(countClaudePrExcludeEntries()).toBe(1);

    restoreConfigFromBase("main");

    expect(countClaudePrExcludeEntries()).toBe(1);
    expect(existsRepoFile(".gitignore")).toBe(gitignoreExistedBefore);
    if (gitignoreExistedBefore) {
      expect(readRepoFile(".gitignore")).toBe(gitignoreContentsBefore);
    }

    writeRepoFile("src/fix.ts", "export const fix = true;\n");
    git(["add", "-A"]);

    const stagedFiles = git(["diff", "--cached", "--name-only"])
      .trim()
      .split(/\r?\n/)
      .filter(Boolean);
    expect(stagedFiles).toContain("src/fix.ts");
    expect(stagedFiles.some((file) => file.startsWith(".claude-pr/"))).toBe(
      false,
    );

    git(["commit", "-m", "apply fix"]);

    const committedFiles = git(["show", "--name-only", "--format=", "HEAD"])
      .trim()
      .split(/\r?\n/)
      .filter(Boolean);
    expect(committedFiles).toContain("src/fix.ts");
    expect(committedFiles.some((file) => file.startsWith(".claude-pr/"))).toBe(
      false,
    );
    expect(existsRepoFile(".gitignore")).toBe(gitignoreExistedBefore);
    if (gitignoreExistedBefore) {
      expect(readRepoFile(".gitignore")).toBe(gitignoreContentsBefore);
    }
  });

  test("restores symlinked CLAUDE.md paths from the PR base branch", () => {
    setupSymlinkedMainBranch();

    git(["checkout", "pr"]);
    writeRepoFile(
      ".claude/settings.json",
      `${JSON.stringify({ source: "pr-with-symlinks" })}\n`,
    );
    git(["add", ".claude/settings.json"]);
    git(["commit", "-m", "pr updates settings"]);

    restoreConfigFromBase("main");

    expect(lstatRepoFile("CLAUDE.md").isSymbolicLink()).toBe(true);
    expect(lstatRepoFile(".claude/CLAUDE.md").isSymbolicLink()).toBe(true);
    expect(readRepoFile("CLAUDE.md").trim()).toBe("shared agent instructions");
    expect(readRepoFile(".claude/CLAUDE.md").trim()).toBe(
      "shared agent instructions",
    );
    expect(readRepoFile(".claude/settings.json")).toBe(
      `${JSON.stringify({ source: "base" })}\n`,
    );
  });

  test("removes an AGENTS.md that only the PR has", () => {
    writeRepoFile("AGENTS.md", "pr agent instructions\n");
    git(["add", "AGENTS.md"]);
    git(["commit", "-m", "pr adds agents file"]);

    const restored = restoreConfigFromBase("main");

    expect(restored).toContain("AGENTS.md");
    expect(existsRepoFile("AGENTS.md")).toBe(false);
    expect(readRepoFile(".claude-pr/AGENTS.md")).toBe(
      "pr agent instructions\n",
    );
  });

  test("uses the base branch's AGENTS.md, also through a CLAUDE.md link", () => {
    setupSymlinkedMainBranch();
    writeRepoFile("AGENTS.md", "pr agent instructions\n");
    git(["commit", "-am", "pr edits agents file"]);

    restoreConfigFromBase("main");

    expect(readRepoFile("AGENTS.md")).toBe("shared agent instructions\n");
    expect(readRepoFile("CLAUDE.md")).toBe("shared agent instructions\n");
    expect(readRepoFile(".claude-pr/AGENTS.md")).toBe(
      "pr agent instructions\n",
    );
    expect(git(["diff", "--cached", "--name-only"])).toBe("");
  });

  test("uses the base branch's .agents directory", () => {
    git(["checkout", "main"]);
    writeRepoFile(".agents/skills/review/SKILL.md", "base skill\n");
    writeRepoFile(".agents/hooks/start.sh", "echo base\n");
    git(["add", ".agents"]);
    git(["commit", "-m", "add agents dir"]);
    git(["push", "origin", "main"]);
    git(["checkout", "pr"]);
    git(["merge", "--no-edit", "main"]);
    writeRepoFile(".agents/skills/review/SKILL.md", "pr skill\n");
    writeRepoFile(".agents/hooks/start.sh", "echo pr\n");
    git(["commit", "-am", "pr edits agents dir"]);

    const restored = restoreConfigFromBase("main");

    expect(restored).toContain(".agents");
    expect(readRepoFile(".agents/skills/review/SKILL.md")).toBe("base skill\n");
    expect(readRepoFile(".agents/hooks/start.sh")).toBe("echo base\n");
    expect(readRepoFile(".claude-pr/.agents/skills/review/SKILL.md")).toBe(
      "pr skill\n",
    );
    expect(git(["diff", "--cached", "--name-only"])).toBe("");
  });

  test("removes a .agents directory that only the PR has", () => {
    writeRepoFile(".agents/skills/review/SKILL.md", "pr skill\n");
    git(["add", ".agents"]);
    git(["commit", "-m", "pr adds agents dir"]);

    restoreConfigFromBase("main");

    expect(existsRepoFile(".agents")).toBe(false);
    expect(readRepoFile(".claude-pr/.agents/skills/review/SKILL.md")).toBe(
      "pr skill\n",
    );
  });

  test("uses the base branch's skills through a .claude/skills link into .agents", () => {
    git(["checkout", "main"]);
    writeRepoFile(".agents/skills/review/SKILL.md", "base skill\n");
    symlinkRepoFile(".claude/skills", "../.agents/skills");
    git(["add", ".agents", ".claude/skills"]);
    git(["commit", "-m", "link claude skills to agents dir"]);
    git(["push", "origin", "main"]);
    git(["checkout", "pr"]);
    git(["merge", "--no-edit", "main"]);
    writeRepoFile(".agents/skills/review/SKILL.md", "pr skill\n");
    git(["commit", "-am", "pr edits shared skill"]);

    restoreConfigFromBase("main");

    expect(lstatRepoFile(".claude/skills").isSymbolicLink()).toBe(true);
    expect(readRepoFile(".claude/skills/review/SKILL.md")).toBe("base skill\n");
    expect(readRepoFile(".claude-pr/.claude/skills/review/SKILL.md")).toBe(
      "pr skill\n",
    );
  });

  test("records dangling links as placeholders, including top-level ones", () => {
    setupSymlinkedMainBranch();

    git(["checkout", "pr"]);
    rmSync(join(repoDir, "AGENTS.md"), { force: true });
    git(["add", "-A"]);
    git(["commit", "-m", "pr deletes agents file"]);

    restoreConfigFromBase("main");

    expectPlaceholder(".claude-pr/CLAUDE.md");
    expectPlaceholder(".claude-pr/.claude/CLAUDE.md");
    expectNoLinksInSnapshot();
    expect(readRepoFile(".claude/settings.json")).toBe(
      `${JSON.stringify({ source: "base" })}\n`,
    );
  });

  test("snapshots links to tracked in-tree files as dereferenced content", () => {
    setupSymlinkedMainBranch();

    git(["checkout", "pr"]);

    restoreConfigFromBase("main");

    expect(lstatRepoFile(".claude-pr/CLAUDE.md").isFile()).toBe(true);
    expect(lstatRepoFile(".claude-pr/.claude/CLAUDE.md").isFile()).toBe(true);
    expect(readRepoFile(".claude-pr/CLAUDE.md")).toBe(
      "shared agent instructions\n",
    );
    expect(readRepoFile(".claude-pr/.claude/CLAUDE.md")).toBe(
      "shared agent instructions\n",
    );
    expectNoLinksInSnapshot();
  });

  test("records CLAUDE.md links to targets outside the working tree as placeholders", () => {
    const outsideFile = writeOutsideFile("notes.md", "outside notes\n");

    rmSync(join(repoDir, "CLAUDE.md"), { force: true });
    symlinkRepoFile("CLAUDE.md", outsideFile);
    git(["add", "-A"]);
    git(["commit", "-m", "pr links CLAUDE.md outside the repo"]);

    restoreConfigFromBase("main");

    expectPlaceholder(".claude-pr/CLAUDE.md");
    expect(readRepoFile(".claude-pr/CLAUDE.md")).not.toBe("outside notes\n");
    expect(snapshotRegularFileContents()).not.toContain("outside notes\n");
    expectNoLinksInSnapshot();
    expect(readRepoFile("CLAUDE.md")).toBe("base claude instructions\n");
  });

  test("records nested links to targets outside the working tree as placeholders", () => {
    const outsideFile = writeOutsideFile(
      "secret.txt",
      "outside file content\n",
    );
    writeOutsideFile("dir/inner.txt", "outside dir content\n");
    const outsideDir = join(tempDir, "outside", "dir");

    symlinkRepoFile(".claude/linked-file.md", outsideFile);
    symlinkRepoFile(".claude/linked-dir", outsideDir);
    git(["add", "-A"]);
    git(["commit", "-m", "pr adds nested links outside the repo"]);

    restoreConfigFromBase("main");

    expect(readRepoFile(".claude-pr/.claude/settings.json")).toBe(
      `${JSON.stringify({ source: "pr" })}\n`,
    );
    expectPlaceholder(".claude-pr/.claude/linked-file.md");
    expectPlaceholder(".claude-pr/.claude/linked-dir");
    const contents = snapshotRegularFileContents();
    expect(contents).not.toContain("outside file content\n");
    expect(contents).not.toContain("outside dir content\n");
    expectNoLinksInSnapshot();
    expect(readRepoFile(".claude/settings.json")).toBe(
      `${JSON.stringify({ source: "base" })}\n`,
    );
  });

  test("records links into git metadata as placeholders", () => {
    symlinkRepoFile(".claude/git-config", "../.git/config");
    git(["add", "-A"]);
    git(["commit", "-m", "pr links into git metadata"]);

    restoreConfigFromBase("main");

    expectPlaceholder(".claude-pr/.claude/git-config");
    expect(snapshotRegularFileContents()).not.toContain(
      readRepoFile(".git/config"),
    );
    expectNoLinksInSnapshot();
  });

  test("records relative links that only resolve from inside the snapshot as placeholders", () => {
    // Both targets dangle at their source location but would resolve to the
    // repository's .git/config if re-created one directory deeper.
    symlinkRepoFile(".claude/x", "../../.git/config");
    rmSync(join(repoDir, "CLAUDE.md"), { force: true });
    symlinkRepoFile("CLAUDE.md", "../.git/config");
    git(["add", "-A"]);
    git(["commit", "-m", "pr adds relative links"]);

    restoreConfigFromBase("main");

    const gitConfig = readRepoFile(".git/config");
    for (const path of [".claude-pr/.claude/x", ".claude-pr/CLAUDE.md"]) {
      expectPlaceholder(path);
      expect(readRepoFile(path)).not.toBe(gitConfig);
    }
    expect(snapshotRegularFileContents()).not.toContain(gitConfig);
    expectNoLinksInSnapshot();
  });

  test("records links into nested git metadata inside the working tree as placeholders", () => {
    writeRepoFile("other/.git/config", "nested checkout config\n");
    symlinkRepoFile(".claude/x", "../other/.git/config");

    restoreConfigFromBase("main");

    expectPlaceholder(".claude-pr/.claude/x");
    expect(snapshotRegularFileContents()).not.toContain(
      "nested checkout config\n",
    );
    expectNoLinksInSnapshot();
  });

  test("records links to untracked in-tree files as placeholders", () => {
    writeRepoFile(".env", "untracked env contents\n");
    symlinkRepoFile(".claude/env", "../.env");
    git(["add", ".claude/env"]);
    git(["commit", "-m", "pr links to an untracked file"]);

    restoreConfigFromBase("main");

    expectPlaceholder(".claude-pr/.claude/env");
    expect(snapshotRegularFileContents()).not.toContain(
      "untracked env contents\n",
    );
    expect(readRepoFile(".claude-pr/.claude/settings.json")).toBe(
      `${JSON.stringify({ source: "pr" })}\n`,
    );
    expectNoLinksInSnapshot();
  });

  test("records links to tracked files modified after checkout as placeholders", () => {
    writeRepoFile(".env", "PLACEHOLDER=1\n");
    symlinkRepoFile(".claude/env", "../.env");
    git(["add", ".env", ".claude/env"]);
    git(["commit", "-m", "pr links to a tracked file"]);
    writeRepoFile(".env", "written after checkout\n");

    restoreConfigFromBase("main");

    expectPlaceholder(".claude-pr/.claude/env");
    expect(snapshotRegularFileContents()).not.toContain(
      "written after checkout\n",
    );
    expectNoLinksInSnapshot();
  });

  test("snapshots a sensitive path that links to a tracked in-tree directory", () => {
    rmSync(join(repoDir, ".claude"), { recursive: true, force: true });
    writeRepoFile(
      "config/claude/settings.json",
      `${JSON.stringify({ source: "linked-dir" })}\n`,
    );
    writeRepoFile("config/claude/agents/reviewer.md", "reviewer agent\n");
    writeRepoFile("docs/agents/writer.md", "writer agent\n");
    symlinkRepoFile("config/claude/more-agents", "../../docs/agents");
    symlinkRepoFile(".claude", "config/claude");
    git(["add", "-A"]);
    git(["commit", "-m", "pr links .claude to a tracked directory"]);
    writeRepoFile("config/claude/local.txt", "untracked file\n");
    writeRepoFile("config/claude/cache/entry.txt", "untracked dir entry\n");

    restoreConfigFromBase("main");

    expect(lstatRepoFile(".claude-pr/.claude").isDirectory()).toBe(true);
    expect(readRepoFile(".claude-pr/.claude/settings.json")).toBe(
      `${JSON.stringify({ source: "linked-dir" })}\n`,
    );
    expect(readRepoFile(".claude-pr/.claude/agents/reviewer.md")).toBe(
      "reviewer agent\n",
    );
    expect(readRepoFile(".claude-pr/.claude/more-agents/writer.md")).toBe(
      "writer agent\n",
    );
    expectPlaceholder(".claude-pr/.claude/local.txt");
    expectPlaceholder(".claude-pr/.claude/cache");
    const contents = snapshotRegularFileContents();
    expect(contents).not.toContain("untracked file\n");
    expect(contents).not.toContain("untracked dir entry\n");
    expectNoLinksInSnapshot();
    expect(lstatRepoFile(".claude").isDirectory()).toBe(true);
    expect(readRepoFile(".claude/settings.json")).toBe(
      `${JSON.stringify({ source: "base" })}\n`,
    );
  });

  test("records links to untracked in-tree directories as a single placeholder", () => {
    writeRepoFile("build/out/a.js", "generated a\n");
    writeRepoFile("build/out/b.js", "generated b\n");
    symlinkRepoFile(".claude/build", "../build");
    git(["add", ".claude/build"]);
    git(["commit", "-m", "pr links to an untracked directory"]);

    restoreConfigFromBase("main");

    expectPlaceholder(".claude-pr/.claude/build");
    const contents = snapshotRegularFileContents();
    expect(contents).not.toContain("generated a\n");
    expect(contents).not.toContain("generated b\n");
    expectNoLinksInSnapshot();
  });

  test("records links back into a parent directory as placeholders", () => {
    symlinkRepoFile(".claude/parent-dir", "..");
    git(["add", "-A"]);
    git(["commit", "-m", "pr adds a link back to the repo root"]);

    restoreConfigFromBase("main");

    expectPlaceholder(".claude-pr/.claude/parent-dir");
    expect(existsRepoFile(".claude-pr/.claude/parent-dir/src")).toBe(false);
    expect(readRepoFile(".claude-pr/.claude/settings.json")).toBe(
      `${JSON.stringify({ source: "pr" })}\n`,
    );
    expectNoLinksInSnapshot();
  });

  test.each(["heads", "tags"])(
    "uses the remote-tracking branch when refs/%s has the same short name",
    (kind) => {
      git(["update-ref", `refs/${kind}/origin/main`, "HEAD"]);

      restoreConfigFromBase("main");

      expect(readRepoFile("CLAUDE.md")).toBe("base claude instructions\n");
    },
  );

  test("uses the branch when the remote has a tag of the same name", () => {
    git(["push", "origin", "HEAD:refs/tags/main"]);
    git(["update-ref", "-d", "refs/remotes/origin/main"]);

    restoreConfigFromBase("main");

    expect(readRepoFile("CLAUDE.md")).toBe("base claude instructions\n");
  });

  test("restores from a branch that the checkout's refspec doesn't cover", () => {
    git([
      "config",
      "remote.origin.fetch",
      "+refs/heads/pr:refs/remotes/origin/pr",
    ]);
    git(["update-ref", "-d", "refs/remotes/origin/main"]);

    restoreConfigFromBase("main");

    expect(readRepoFile("CLAUDE.md")).toBe("base claude instructions\n");
  });

  test("does not modify an existing .gitignore", () => {
    writeRepoFile(".gitignore", "node_modules\n");
    git(["add", ".gitignore"]);
    git(["commit", "-m", "add gitignore"]);

    const gitignoreBefore = readRepoFile(".gitignore");

    restoreConfigFromBase("main");

    expect(readRepoFile(".gitignore")).toBe(gitignoreBefore);
    expect(countClaudePrExcludeEntries()).toBe(1);
  });

  test("leaves a full checkout unshallow so base..HEAD stays scoped to the PR", () => {
    // The damage only shows up once base has moved on since the PR branched:
    // the merge base is then an older commit that a depth-limited fetch of base
    // truncates away, and every base..HEAD comparison silently changes meaning.
    git(["checkout", "main"]);
    writeRepoFile("src/other.ts", "export const advanced = true;\n");
    git(["add", "src/other.ts"]);
    git(["commit", "-m", "base advance"]);
    git(["push", "origin", "main"]);
    git(["checkout", "pr"]);

    expect(git(["rev-parse", "--is-shallow-repository"]).trim()).toBe("false");
    const mergeBaseBefore = git(["merge-base", "origin/main", "HEAD"]).trim();

    restoreConfigFromBase("main");

    expect(git(["rev-parse", "--is-shallow-repository"]).trim()).toBe("false");
    expect(git(["merge-base", "origin/main", "HEAD"]).trim()).toBe(
      mergeBaseBefore,
    );
    // These are the two commands the prompt tells Claude to run to scope its
    // work to the PR: the log range must not pick up already-merged commits,
    // and the three-dot diff must still resolve a merge base at all.
    expect(git(["log", "--format=%s", "origin/main..HEAD"]).trim()).toBe(
      "pr config",
    );
    expect(
      git(["diff", "--name-only", "origin/main...HEAD"]).trim().split("\n"),
    ).toEqual([".claude/settings.json", "CLAUDE.md"]);
  });

  describe("when a checkout fails", () => {
    function commitToMain(files: Record<string, string>): void {
      git(["checkout", "main"]);
      for (const [path, contents] of Object.entries(files)) {
        writeRepoFile(path, contents);
      }
      git(["add", "--", ...Object.keys(files)]);
      git(["commit", "-m", "base files"]);
      git(["push", "origin", "main"]);
      git(["checkout", "-f", "-B", "pr"]);
    }

    test("stops if a required filter that the PR drops fails", () => {
      commitToMain({
        ".gitattributes": ".claude/hooks/** filter=need\n",
        ".claude/hooks/a.sh": "exit 2\n",
      });
      writeRepoFile(".gitattributes", "# none\n");
      git(["commit", "-am", "pr drops the filter"]);
      git(["config", "filter.need.smudge", "false"]);
      git(["config", "filter.need.required", "true"]);

      expect(() => restoreConfigFromBase("main")).toThrow(
        "Could not restore Claude's config from main",
      );

      expect(existsRepoFile("CLAUDE.md")).toBe(false);
      expect(readRepoFile(".gitattributes")).toBe("# none\n");
      expect(git(["diff", "--cached", "--name-only"])).toBe("");
    });

    test("stops if git can't write its index", () => {
      writeRepoFile(".git/index.lock", "");

      expect(() => restoreConfigFromBase("main")).toThrow(
        "Could not restore Claude's config from main",
      );
    });

    test("stops even if the PR's attributes call the files LFS files", () => {
      // Git stops at .env, before it has the base branch's .gitattributes.
      commitToMain({
        ".claude/.env": "base\n",
        ".claude/.gitattributes": ".env filter=need\n",
      });
      writeRepoFile(".claude/.gitattributes", "* filter=lfs\n");
      git(["commit", "-am", "pr attributes"]);
      git(["config", "filter.need.smudge", "false"]);
      git(["config", "filter.need.required", "true"]);

      expect(() => restoreConfigFromBase("main")).toThrow(
        "Could not restore Claude's config from main",
      );
    });

    test("goes on if only a post-checkout hook fails", () => {
      const hook = ".git/hooks/post-checkout";
      writeRepoFile(hook, "#!/bin/sh\nexit 1\n");
      chmodSync(join(repoDir, hook), 0o755);

      restoreConfigFromBase("main");

      expect(readRepoFile("CLAUDE.md")).toBe("base claude instructions\n");
      expect(readRepoFile(".claude/settings.json")).toBe(
        `${JSON.stringify({ source: "base" })}\n`,
      );
    });

    test("goes on without what a sparse checkout leaves out", () => {
      git(["checkout", "-f", "-B", "pr", "main"]);
      git(["sparse-checkout", "set", "src"]);
      expect(existsRepoFile(".claude")).toBe(false);

      restoreConfigFromBase("main");

      expect(existsRepoFile(".claude")).toBe(false);
      expect(readRepoFile("CLAUDE.md")).toBe("base claude instructions\n");
    });
  });

  describe("with .gitattributes", () => {
    const HOOK = ".claude/hooks/check.sh";
    const SCRIPT = "#!/bin/sh\n# $Id$\nexit 2\n";

    // Commits files to main, and starts a new branch for a pull request there.
    function setupBase(files: Record<string, string>): void {
      git(["checkout", "main"]);
      for (const [path, contents] of Object.entries(files)) {
        writeRepoFile(path, contents);
      }
      git(["add", "--", ...Object.keys(files)]);
      git(["update-index", "--chmod=+x", HOOK]);
      git(["commit", "-m", "base files"]);
      git(["push", "origin", "main"]);
      git(["checkout", "-f", "-B", "pr"]);
    }

    function commitAttributes(path: string, contents: string): void {
      writeRepoFile(path, contents);
      git(["add", "--", path]);
      git(["commit", "-m", "pr attributes"]);
    }

    function expectBaseFiles(): void {
      expect(readRepoFile(HOOK)).toBe(SCRIPT);
      expect(lstatRepoFile(HOOK).mode & 0o111).not.toBe(0);
      expect(readRepoFile(".claude/settings.json")).toBe(
        `${JSON.stringify({ source: "base" })}\n`,
      );
      expect(readRepoFile("CLAUDE.md")).toBe("base claude instructions\n");
      expect(git(["diff", "--cached", "--name-only"])).toBe("");
      expect(
        readdirSync(repoDir).filter((name) =>
          name.startsWith(".gitattributes-"),
        ),
      ).toEqual([]);
    }

    test.each([
      [".gitattributes", "* text eol=crlf\n"],
      [".gitattributes", ".claude/** working-tree-encoding=UTF-16\n"],
      [".gitattributes", "* ident\n"],
      [".claude/hooks/.gitattributes", "*.sh text eol=crlf\n"],
    ])("ignores the PR's %s: %j", (path, attributes) => {
      setupBase({ [HOOK]: SCRIPT });
      commitAttributes(path, attributes);

      restoreConfigFromBase("main");

      expectBaseFiles();
      // The PR's own file is as it was, apart from restored directories.
      expect(git(["show", `:${path}`])).toBe(attributes);
      expect(existsRepoFile(path)).toBe(!path.startsWith(".claude/"));
    });

    test("ignores attributes that are only in the index or on disk", () => {
      setupBase({ [HOOK]: SCRIPT });
      commitAttributes(".gitattributes", "* text eol=crlf\n");
      rmSync(join(repoDir, ".gitattributes"));
      restoreConfigFromBase("main");
      expectBaseFiles();

      git(["rm", "--cached", ".gitattributes"]);
      git(["commit", "-m", "remove attributes"]);
      writeRepoFile(".gitattributes", "* text eol=crlf\n");
      restoreConfigFromBase("main");
      expectBaseFiles();
    });

    test("uses the base branch's attributes and filters", () => {
      git(["config", "filter.upper.smudge", "tr a-z A-Z"]);
      setupBase({
        [HOOK]: SCRIPT,
        ".gitattributes": "CLAUDE.md filter=upper\n",
      });
      commitAttributes(
        ".gitattributes",
        "CLAUDE.md filter=upper text eol=crlf\n",
      );

      restoreConfigFromBase("main");

      expect(readRepoFile("CLAUDE.md")).toBe("BASE CLAUDE INSTRUCTIONS\n");
      expect(readRepoFile(HOOK)).toBe(SCRIPT);
    });

    test("works in a subdirectory of the repository", () => {
      setupBase({ [HOOK]: SCRIPT, [`app/${HOOK}`]: SCRIPT });
      commitAttributes(".gitattributes", "* text eol=crlf\n");
      process.chdir(join(repoDir, "app"));

      restoreConfigFromBase("main");

      expect(readRepoFile(`app/${HOOK}`)).toBe(SCRIPT);
      expect(readRepoFile(".gitattributes")).toBe("* text eol=crlf\n");
      expect(existsRepoFile("app/.gitattributes")).toBe(false);
    });

    test("keeps a .gitattributes that a sparse checkout leaves out", () => {
      setupBase({ [HOOK]: SCRIPT });
      commitAttributes(".gitattributes", "* text eol=crlf\n");
      git(["sparse-checkout", "set", "--no-cone", "/.claude/", "/CLAUDE.md"]);
      expect(git(["ls-files", "-t", ".gitattributes"])).toStartWith("S ");
      git(["checkout", "--", "."]);

      restoreConfigFromBase("main");

      expect(readRepoFile(HOOK)).toBe(SCRIPT);
      expect(existsRepoFile(".gitattributes")).toBe(false);
      expect(git(["ls-files", "-t", ".gitattributes"])).toStartWith("S ");
    });

    describe("when a filter changes the base branch's config", () => {
      const SECRET = ".claude/é secret.md";

      beforeEach(() => {
        git(["config", "filter.rot.smudge", "tr n-za-m a-z"]);
        git(["config", "filter.rot.clean", "tr a-z n-za-m"]);
      });

      function setupFilter(filter = "rot"): void {
        setupBase({
          [HOOK]: SCRIPT,
          ".gitattributes": `.claude/*.md filter=${filter}\n`,
          [SECRET]: "plain text\n",
        });
      }

      test.each([
        [".gitattributes", "# none\n"],
        [".gitattributes", ".claude/*.md filter=other\n"],
      ])("stops if the PR drops it in %s: %j", (path, attributes) => {
        setupFilter();
        commitAttributes(path, attributes);

        expect(() => restoreConfigFromBase("main")).toThrow(
          "Use the same filters for these files as main",
        );

        expect(existsRepoFile(SECRET)).toBe(false);
        expect(git(["diff", "--cached", "--name-only"])).toBe("");
        expect(git(["show", `:${path}`])).toBe(attributes);
      });

      test("stops if the PR has the filter only in a file that is removed", () => {
        setupFilter();
        writeRepoFile(".gitattributes", "# none\n");
        writeRepoFile(".claude/.gitattributes", "*.md filter=rot\n");
        git(["add", ".gitattributes", ".claude/.gitattributes"]);
        git(["commit", "-m", "pr moves the filter"]);

        expect(() => restoreConfigFromBase("main")).toThrow(
          "is in git's index but not on disk",
        );

        expect(existsRepoFile(SECRET)).toBe(false);
      });

      describe("with attributes that are only in the index", () => {
        const NESTED = ".claude/skills/x/secret.md";

        function setupNested(attributes: string): void {
          setupBase({
            [HOOK]: SCRIPT,
            ".gitattributes": attributes,
            [NESTED]: "plain text\n",
          });
        }

        function commitNested(files: Record<string, string>): void {
          for (const [path, contents] of Object.entries(files)) {
            commitAttributes(path, contents);
          }
        }

        test.each([
          [
            "two files",
            "*.md filter=rot\n",
            {
              ".claude/skills/.gitattributes": "*.md -filter\n",
              ".claude/skills/x/.gitattributes": "*.md filter=rot\n",
            },
          ],
          [
            "macros",
            "[attr]m1 filter=rot\n[attr]m2 filter=rot\n*.md m1 m2\n",
            {
              ".claude/.gitattributes": "*.md -m1\n",
              ".claude/skills/.gitattributes": "*.md -m2\n",
              ".claude/skills/x/.gitattributes": "*.md filter=rot\n",
            },
          ],
          [
            "one file that drops the filter",
            "*.md filter=rot\n",
            { ".claude/.gitattributes": "*.md -filter\n" },
          ],
          [
            "one file that sets no filter",
            "*.md filter=rot\n",
            { ".claude/skills/x/.gitattributes": "*.txt text\n" },
          ],
        ])("stops for %s at or above the file", (_, base, files) => {
          setupNested(base);
          commitNested(files);

          expect(() => restoreConfigFromBase("main")).toThrow(
            "is in git's index but not on disk",
          );

          expect(existsRepoFile(NESTED)).toBe(false);
          expect(git(["diff", "--cached", "--name-only"])).toBe("");
        });

        test("stops for one above the working directory", () => {
          setupBase({
            [HOOK]: SCRIPT,
            ".gitattributes": "*.md filter=rot\n",
            [`app/${NESTED}`]: "plain text\n",
          });
          rmSync(join(repoDir, ".gitattributes"));
          process.chdir(join(repoDir, "app"));

          expect(() => restoreConfigFromBase("main")).toThrow(
            "is in git's index but not on disk",
          );

          expect(existsRepoFile(`app/${NESTED}`)).toBe(false);
        });

        test("goes on if they are in other folders", () => {
          setupNested("*.md filter=rot\n");
          // Different content, so that git add has to store the restored file.
          writeRepoFile(NESTED, "pr text\n");
          git(["commit", "-am", "pr changes the file"]);
          commitNested({
            ".claude/agents/.gitattributes": "* text\n",
            ".claude/skills/x/sub/.gitattributes": "* text\n",
            ".claude/skills/xy/.gitattributes": "* text\n",
            "src/.gitattributes": "* text\n",
          });
          rmSync(join(repoDir, "src/.gitattributes"));

          restoreConfigFromBase("main");
          git(["add", ".claude/skills"]);

          expect(readRepoFile(NESTED)).toBe("plain text\n");
          expect(git(["show", `:${NESTED}`])).toBe("cynva grkg\n");
        });

        test.each(["", "/sub"])(
          "goes on if the PR has a folder in place of the file, with one in it%s",
          (sub) => {
            setupNested("*.md filter=rot\n");
            git(["rm", NESTED]);
            commitAttributes(`${NESTED}${sub}/.gitattributes`, "* text\n");

            restoreConfigFromBase("main");

            expect(readRepoFile(NESTED)).toBe("plain text\n");
          },
        );

        test("stops for one that the base branch has since deleted", () => {
          setupBase({
            [HOOK]: SCRIPT,
            ".gitattributes": "*.md filter=rot\n",
            ".claude/.gitattributes": "*.sh text\n",
            [NESTED]: "plain text\n",
          });
          git(["checkout", "main"]);
          git(["rm", ".claude/.gitattributes"]);
          git(["commit", "-m", "delete attributes"]);
          git(["push", "origin", "main"]);
          git(["checkout", "pr"]);

          expect(() => restoreConfigFromBase("main")).toThrow(
            "updating the pull request if its base branch no longer has it",
          );
        });

        test("goes on if they are beside the working directory", () => {
          setupBase({
            [HOOK]: SCRIPT,
            ".gitattributes": "*.md filter=rot\n",
            [`app/${NESTED}`]: "plain text\n",
            "lib/.gitattributes": "* text\n",
          });
          rmSync(join(repoDir, "lib/.gitattributes"));
          process.chdir(join(repoDir, "app"));

          restoreConfigFromBase("main");

          expect(readRepoFile(`app/${NESTED}`)).toBe("plain text\n");
        });

        test("goes on if the base branch has the same files", () => {
          setupBase({
            [HOOK]: SCRIPT,
            ".claude/skills/x/.gitattributes": "*.md filter=rot\n",
            [NESTED]: "plain text\n",
          });

          restoreConfigFromBase("main");

          expect(readRepoFile(NESTED)).toBe("plain text\n");
        });

        test("goes on if no filter changed a file", () => {
          setupNested("# none\n");
          commitNested({
            ".claude/skills/.gitattributes": "*.md -filter\n",
            ".claude/skills/x/.gitattributes": "*.md filter=rot\n",
          });

          restoreConfigFromBase("main");

          expect(readRepoFile(NESTED)).toBe("plain text\n");
        });
      });

      describe.each(["set", "unset", "unspecified"])(
        "with a filter named %s",
        (name) => {
          beforeEach(() => {
            git(["config", `filter.${name}.smudge`, "tr n-za-m a-z"]);
            git(["config", `filter.${name}.clean`, "tr a-z n-za-m"]);
          });

          test.each([
            `.claude/*.md filter=${name}\n# changed\n`,
            "# none\n",
            ".claude/*.md filter\n",
            ".claude/*.md -filter\n",
          ])("stops if the base branch uses it and the PR has %j", (pr) => {
            setupFilter(name);
            commitAttributes(".gitattributes", pr);

            expect(() => restoreConfigFromBase("main")).toThrow(
              `main uses a filter named "${name}"`,
            );

            expect(existsRepoFile(SECRET)).toBe(false);
          });

          test.each(["filter", "-filter", "!filter"])(
            "goes on if the base branch has %s",
            (attribute) => {
              setupBase({
                [HOOK]: SCRIPT,
                ".gitattributes": `.claude/*.md ${attribute} text eol=crlf\n`,
                [SECRET]: "plain text\n",
              });

              restoreConfigFromBase("main");

              expect(readRepoFile(SECRET)).toBe("plain text\r\n");
            },
          );
        },
      );

      test("leaves nothing behind if another step fails", () => {
        setupFilter();
        writeRepoFile("CLAUDE.md", "pr\n");
        git(["commit", "-am", "pr changes CLAUDE.md"]);
        commitAttributes(".claude/hooks/.gitattributes", "*.sh -text\n");
        commitAttributes(".gitattributes", "CLAUDE.md filter=strict\n");
        // This accepts only the PR's version, so git reset fails on the restored one.
        git(["config", "filter.strict.clean", "grep pr"]);
        git(["config", "filter.strict.required", "true"]);

        expect(() => restoreConfigFromBase("main")).toThrow(
          "Could not put the pull request's index entries back",
        );

        expect(existsRepoFile(SECRET)).toBe(false);
      });

      test("goes on if a sparse checkout leaves out the same attributes", () => {
        setupFilter();
        git(["sparse-checkout", "set", "--no-cone", "/.claude/", "/src/"]);
        expect(git(["ls-files", "-t", ".gitattributes"])).toStartWith("S ");

        restoreConfigFromBase("main");
        git(["add", "-A"]);

        expect(readRepoFile(SECRET)).toBe("plain text\n");
        expect(git(["show", `:${SECRET}`])).toBe("cynva grkg\n");
      });

      test("goes on if the filter doesn't change files", () => {
        git(["config", "filter.same.smudge", "cat"]);
        setupFilter("same text eol=crlf");
        commitAttributes(".gitattributes", "*.md text eol=crlf\n");

        restoreConfigFromBase("main");

        expect(readRepoFile(SECRET)).toBe("plain text\r\n");
      });

      test.each(["true", "false"])(
        "looks only at what the filter changes with core.autocrlf=%s",
        (autocrlf) => {
          const eol = autocrlf === "true" ? "\r\n" : "\n";
          git(["config", "filter.same.smudge", "sed s/x/x/"]);
          setupFilter("same");
          commitAttributes(".gitattributes", "# none\n");
          git(["config", "core.autocrlf", autocrlf]);

          restoreConfigFromBase("main");
          expect(readRepoFile(SECRET)).toBe(`plain text${eol}`);

          git(["config", "filter.same.smudge", "tr a-z A-Z"]);
          expect(() => restoreConfigFromBase("main")).toThrow(
            "Use the same filters for these files as main",
          );
          expect(existsRepoFile(SECRET)).toBe(false);
        },
      );

      test("stops for a filter whose name isn't UTF-8", () => {
        writeRepoFile(".git/extra", "");
        const name = Buffer.from("r\xe9t", "latin1");
        writeFileSync(
          join(repoDir, ".git/extra"),
          Buffer.concat([
            Buffer.from('[filter "'),
            name,
            Buffer.from('"]\n\tsmudge = tr n-za-m a-z\n\tclean = cat\n'),
          ]),
        );
        git(["config", "include.path", "extra"]);
        git(["checkout", "main"]);
        writeRepoFile(SECRET, "cynva grkg\n");
        writeFileSync(
          join(repoDir, ".gitattributes"),
          Buffer.concat([
            Buffer.from(".claude/*.md filter="),
            name,
            Buffer.from("\n"),
          ]),
        );
        git(["add", SECRET, ".gitattributes"]);
        git(["commit", "-m", "base filter"]);
        git(["push", "origin", "main"]);
        git(["checkout", "-f", "-B", "pr"]);
        commitAttributes(".gitattributes", "# none\n");

        expect(() => restoreConfigFromBase("main")).toThrow(
          "Use the same filters for these files as main",
        );
        expect(existsRepoFile(SECRET)).toBe(false);
      });

      test("stops for a filter whose name has = only if it's configured", () => {
        setupFilter("a=b text eol=crlf");
        commitAttributes(".gitattributes", "# none\n");

        restoreConfigFromBase("main");
        expect(readRepoFile(SECRET)).toBe("plain text\r\n");

        git(["config", "filter.a=b.smudge", "tr a-z A-Z"]);
        expect(() => restoreConfigFromBase("main")).toThrow(
          "Use the same filters for these files as main",
        );
      });

      test("goes on if only git's own conversions change a file", () => {
        git(["config", "filter.same.smudge", "sed s/x/x/"]);
        git(["config", "filter.same.required", "true"]);
        git(["config", "filter.same.clean", "cat"]);
        setupBase({
          [HOOK]: SCRIPT,
          ".gitattributes": `${HOOK} filter=same ident text eol=crlf\n`,
        });
        commitAttributes(".gitattributes", "# none\n");

        restoreConfigFromBase("main");

        expect(readRepoFile(HOOK)).toMatch(/\$Id: [0-9a-f]+ \$\r\n/);
      });

      test("stops in a subdirectory, also with attributes there", () => {
        const secret = `app/${SECRET}`;
        setupBase({
          [HOOK]: SCRIPT,
          "app/.gitattributes": ".claude/*.md filter=rot text eol=crlf\n",
          [secret]: "plain text\n",
          "app/.claude/settings.json": "{}\n",
        });
        commitAttributes("app/.gitattributes", "# none\n");
        process.chdir(join(repoDir, "app"));

        expect(() => restoreConfigFromBase("main")).toThrow(
          "Use the same filters for these files as main",
        );

        expect(existsRepoFile(secret)).toBe(false);
      });

      test("goes on in a subdirectory if the filter changes nothing", () => {
        git(["config", "filter.same.smudge", "sed s/x/x/"]);
        setupBase({
          [HOOK]: SCRIPT,
          "app/.gitattributes": ".claude/*.md filter=same text eol=crlf\n",
          [`app/${SECRET}`]: "plain text\n",
        });
        commitAttributes("app/.gitattributes", "# none\n");
        process.chdir(join(repoDir, "app"));

        restoreConfigFromBase("main");

        expect(readRepoFile(`app/${SECRET}`)).toBe("plain text\r\n");
      });

      test("goes on if only line endings differ", () => {
        setupFilter("missing text eol=crlf");
        commitAttributes(".gitattributes", "*.md text eol=crlf\n");

        restoreConfigFromBase("main");

        expect(readRepoFile(SECRET)).toBe("plain text\r\n");
      });

      test("commits it filtered if the PR keeps the filter", () => {
        setupFilter();
        commitAttributes(
          ".gitattributes",
          "*.png binary\n.claude/*.md filter=rot\n",
        );

        restoreConfigFromBase("main");
        expect(readRepoFile(SECRET)).toBe("plain text\n");
        git(["add", "-A"]);

        expect(git(["diff", "--cached", "--name-only"])).toBe("");
        expect(git(["show", `:${SECRET}`])).toBe("cynva grkg\n");
      });

      test("goes on if the filter isn't configured or the PR adds one", () => {
        setupFilter("missing");
        commitAttributes(".gitattributes", "CLAUDE.md filter=rot\n");

        restoreConfigFromBase("main");

        expect(readRepoFile(SECRET)).toBe("plain text\n");
        expect(readRepoFile("CLAUDE.md")).toBe("base claude instructions\n");
      });
    });

    test("stops if it can't put the PR's index entries back", () => {
      setupBase({
        [HOOK]: SCRIPT,
        ".gitattributes": "CLAUDE.md filter=strict\n",
      });
      commitAttributes(".claude/hooks/.gitattributes", "*.sh text eol=crlf\n");
      writeRepoFile("CLAUDE.md", "pr\n");
      git(["commit", "-am", "pr changes CLAUDE.md"]);
      // This accepts only the PR's version, so git reset fails on the restored one.
      git(["config", "filter.strict.smudge", "cat"]);
      git(["config", "filter.strict.clean", "grep pr"]);
      git(["config", "filter.strict.required", "true"]);

      expect(() => restoreConfigFromBase("main")).toThrow(
        "Could not put the pull request's index entries back",
      );
    });

    test("works in a subdirectory that starts with a dash", () => {
      setupBase({ [HOOK]: SCRIPT, [`-app/${HOOK}`]: SCRIPT });
      commitAttributes(".gitattributes", "* text eol=crlf\n");
      process.chdir(join(repoDir, "-app"));

      restoreConfigFromBase("main");

      expect(readRepoFile(`-app/${HOOK}`)).toBe(SCRIPT);
    });

    test("puts a link back and doesn't write through it", () => {
      setupBase({ [HOOK]: SCRIPT, ".gitattributes": "*.png binary\n" });
      const target = writeOutsideFile("attributes", "* text eol=crlf\n");
      rmSync(join(repoDir, ".gitattributes"));
      symlinkRepoFile(".gitattributes", target);
      git(["add", ".gitattributes"]);
      git(["commit", "-m", "pr link"]);

      restoreConfigFromBase("main");

      expectBaseFiles();
      expect(lstatRepoFile(".gitattributes").isSymbolicLink()).toBe(true);
      expect(readFileSync(target, "utf8")).toBe("* text eol=crlf\n");
    });
  });

  function git(args: string[]): string {
    return execFileSync("git", args, {
      cwd: repoDir,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
  }

  function writeRepoFile(path: string, contents: string): void {
    const fullPath = join(repoDir, path);
    mkdirSync(dirname(fullPath), { recursive: true });
    writeFileSync(fullPath, contents);
  }

  function readRepoFile(path: string): string {
    return readFileSync(join(repoDir, path), "utf8");
  }

  function writeOutsideFile(path: string, contents: string): string {
    const fullPath = join(tempDir, "outside", path);
    mkdirSync(dirname(fullPath), { recursive: true });
    writeFileSync(fullPath, contents);
    return fullPath;
  }

  // Contents of every regular file recorded in the snapshot, without following
  // links, so tests can assert what actually got copied into the repository.
  function snapshotRegularFileContents(): string[] {
    const contents: string[] = [];
    const visit = (dir: string) => {
      for (const entry of readdirSync(dir)) {
        const entryPath = join(dir, entry);
        const stats = lstatSync(entryPath);
        if (stats.isDirectory()) {
          visit(entryPath);
        } else if (stats.isFile()) {
          contents.push(readFileSync(entryPath, "utf8"));
        }
      }
    };
    visit(join(repoDir, ".claude-pr"));
    return contents;
  }

  // The snapshot must never contain links: every entry is a regular file or a
  // real directory.
  function expectNoLinksInSnapshot(): void {
    const visit = (dir: string) => {
      for (const entry of readdirSync(dir)) {
        const entryPath = join(dir, entry);
        const stats = lstatSync(entryPath);
        expect(stats.isSymbolicLink()).toBe(false);
        if (stats.isDirectory()) {
          visit(entryPath);
        }
      }
    };
    visit(join(repoDir, ".claude-pr"));
  }

  function expectPlaceholder(path: string): void {
    const stats = lstatRepoFile(path);
    expect(stats.isSymbolicLink()).toBe(false);
    expect(stats.isFile()).toBe(true);
    expect(readRepoFile(path)).toStartWith("Snapshot placeholder: ");
  }

  function existsRepoFile(path: string): boolean {
    return existsSync(join(repoDir, path));
  }

  function symlinkRepoFile(path: string, target: string): void {
    const fullPath = join(repoDir, path);
    mkdirSync(dirname(fullPath), { recursive: true });
    symlinkSync(target, fullPath);
  }

  function lstatRepoFile(path: string) {
    return lstatSync(join(repoDir, path));
  }

  function setupSymlinkedMainBranch(): void {
    git(["checkout", "main"]);
    rmSync(join(repoDir, "CLAUDE.md"), { force: true });
    writeRepoFile("AGENTS.md", "shared agent instructions\n");
    symlinkRepoFile("CLAUDE.md", "AGENTS.md");
    symlinkRepoFile(".claude/CLAUDE.md", "../AGENTS.md");
    git(["add", "AGENTS.md", "CLAUDE.md", ".claude/CLAUDE.md"]);
    git(["commit", "-m", "add symlinked claude files"]);
    git(["push", "origin", "main"]);
    git(["branch", "-D", "pr"]);
    git(["checkout", "-b", "pr"]);
  }

  function countClaudePrExcludeEntries(): number {
    return readFileSync(getExcludePath(), "utf8")
      .split(/\r?\n/)
      .filter((line) => line === CLAUDE_PR_EXCLUDE_PATTERN).length;
  }

  function getExcludePath(): string {
    const gitPath = git(["rev-parse", "--git-path", "info/exclude"]).trim();
    return isAbsolute(gitPath) ? gitPath : join(repoDir, gitPath);
  }
});
