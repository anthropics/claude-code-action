import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execFileSync } from "child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { checkCommitPaths } from "../src/mcp/commit-checks";

let dir: string;
let repoDir: string;
let restoredPathsFile: string;

const git = (...args: string[]) =>
  execFileSync("git", args, { cwd: repoDir, stdio: "pipe" });
const check =
  (paths: string[], isDelete = false) =>
  () =>
    checkCommitPaths(paths, { repoDir, restoredPathsFile, isDelete });

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "commit-checks-"));
  repoDir = join(dir, "repo");
  restoredPathsFile = join(dir, ".restored-paths");
  execFileSync("git", ["init", "-q", repoDir]);
});

afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("checkCommitPaths", () => {
  test("allows other files", () => {
    expect(check(["src/a.ts", ".claude/settings.json"])).not.toThrow();
  });

  test("refuses the copies of the pull request's config", () => {
    expect(check(["a", ".claude-pr/.mcp.json"])).toThrow(
      ".claude-pr/.mcp.json can't be committed",
    );
    expect(check([".claude-pr-notes.md"])).not.toThrow();
    expect(check([".claude-pr/.mcp.json"], true)).not.toThrow();
  });

  test.each([false, true])(
    "refuses files taken from another branch (delete: %p)",
    (isDelete) => {
      writeFileSync(
        restoredPathsFile,
        ":(top,literal).claude\n:(top,literal)ci/a [1].json\n:(top,glob)**/package.json\n",
      );
      for (const path of [
        ".claude",
        ".claude/settings.json",
        "ci/a [1].json",
        "package.json",
        "packages/b/package.json",
      ]) {
        expect(check(["src/a.ts", path], isDelete)).toThrow(
          `${path} can't be committed`,
        );
      }
      expect(
        check([".claude.json", "ci/b.json", "my-package.json"], isDelete),
      ).not.toThrow();
    },
  );

  test("refuses to delete a directory that holds such files", () => {
    writeFileSync(restoredPathsFile, ":(top,literal)ci/config\n");
    expect(check(["ci"], true)).toThrow("ci can't be committed");
    expect(check(["c", "ci-other"], true)).not.toThrow();
  });

  test("refuses files if git can't say which filter they have", () => {
    writeFileSync(join(repoDir, ".git/config"), "[broken\n");
    expect(check(["a.ts"])).toThrow("Could not check");
  });

  test("refuses files that a filter changes", () => {
    writeFileSync(
      join(repoDir, ".gitattributes"),
      "*.enc filter=crypt\n*.proc filter=proc\n*.bin filter=lfs\n*.txt filter=unused\n",
    );
    git("config", "filter.crypt.clean", "tr a-z n-za-m");
    git("config", "filter.proc.process", "crypt");
    git("config", "filter.lfs.clean", "git-lfs clean -- %f");
    expect(check(["sub/ü a.enc"])).toThrow("sub/ü a.enc can't be committed");
    expect(check(["a.proc"])).toThrow("a.proc can't be committed");
    expect(check(["a.enc"], true)).not.toThrow();
    expect(check(["a.bin", "a.txt", "a.ts"])).not.toThrow();
  });

  test.each([
    ["changed", ".gitattributes", "*.enc filter=lfs\n"],
    ["overruled in a directory", "secrets/.gitattributes", "* -filter\n"],
  ])("refuses files whose filter was %s since", (_, path, content) => {
    git("config", "filter.crypt.clean", "tr a-z n-za-m");
    mkdirSync(join(repoDir, "secrets"));
    writeFileSync(join(repoDir, ".gitattributes"), "*.enc filter=crypt\n");
    git("add", ".gitattributes");
    writeFileSync(join(repoDir, path), content);
    expect(check(["secrets/a.enc"])).toThrow("secrets/a.enc can't be");
    git("-c", "user.name=a", "-c", "user.email=a@b", "commit", "-qm", "a");
    git("add", path);
    expect(check(["secrets/a.enc"])).toThrow("secrets/a.enc can't be");
    expect(check(["secrets/a.ts"])).not.toThrow();
  });

  test("ignores case, as file systems can", () => {
    writeFileSync(
      restoredPathsFile,
      ":(top,literal).claude\n:(top,glob)**/package.json\n",
    );
    for (const path of [".Claude/settings.json", "packages/b/PACKAGE.JSON"]) {
      expect(check([path])).toThrow(`${path} can't be committed`);
      expect(check([path], true)).toThrow(`${path} can't be committed`);
    }
    expect(check([".CLAUDE-PR/.mcp.json"])).toThrow("can't be committed");
  });

  test("refuses to delete a directory if a pattern is recorded", () => {
    writeFileSync(restoredPathsFile, ":(top,glob)**/package.json\n");
    mkdirSync(join(repoDir, "packages/b"), { recursive: true });
    expect(check(["packages/b"], true)).toThrow("packages/b can't be");
    expect(check(["packages/b/a.ts"], true)).not.toThrow();
  });

  test("doesn't need git", () => {
    const path = process.env.PATH;
    process.env.PATH = dir;
    try {
      expect(check(["a.ts"])).not.toThrow();
    } finally {
      process.env.PATH = path;
    }
  });

  test("doesn't need a checkout", () => {
    rmSync(join(repoDir, ".git"), { recursive: true });
    expect(check(["a.ts"])).not.toThrow();
  });
});
