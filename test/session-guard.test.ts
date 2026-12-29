import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import * as core from "@actions/core";
import { execFileSync } from "child_process";
import {
  appendFileSync,
  chmodSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "fs";
import { tmpdir, userInfo } from "os";
import { join, resolve } from "path";
import {
  actionDenyRules,
  allowWorktrees,
  blockWorktrees,
  clearSessionState,
  disableGitPrograms,
  hideGitTokens,
  mixHomeDenyRules,
  pinPushBranch,
  pinRestoredPaths,
  prepareGitForSession,
  snapshotSessionFiles,
  tokenFileDenyRules,
} from "../src/github/operations/session-guard";

const KEYS = [
  "CLAUDE_ACTION_GIT_TOKEN",
  "GH_TOKEN",
  "RUNNER_TEMP",
  "GITHUB_ACTION_PATH",
  "GITHUB_ENV",
  "GITHUB_OUTPUT",
  "GITHUB_PATH",
  "GITHUB_STEP_SUMMARY",
  "HOME",
  "XDG_CONFIG_HOME",
  "MIX_ARCHIVES",
  "MIX_HOME",
  "MIX_XDG",
  "XDG_DATA_HOME",
  "GIT_CONFIG_GLOBAL",
  "GIT_CONFIG_COUNT",
  "GIT_CONFIG_KEY_0",
  "GIT_CONFIG_VALUE_0",
  "GIT_CONFIG_KEY_1",
  "GIT_CONFIG_VALUE_1",
  "GIT_CONFIG_KEY_2",
  "GIT_CONFIG_VALUE_2",
  "GIT_CONFIG_KEY_3",
  "GIT_CONFIG_VALUE_3",
  // git exports these into hooks, such as a pre-commit hook running this suite.
  // If inherited, git would act on the enclosing repository, not the temp one.
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_INDEX_FILE",
  "GIT_COMMON_DIR",
  "GIT_PREFIX",
];

// A child process doesn't see deletions from process.env unless env is passed.
const git = (...args: string[]) =>
  execFileSync("git", args, { encoding: "utf8", env: { ...process.env } });

describe("session guard", () => {
  let dir: string;
  let cwd: string;
  let warningSpy: any;
  let saved: Record<string, string | undefined>;

  const warnings = (): string[] =>
    warningSpy.mock.calls.map((call: any[]) => call[0]);

  beforeEach(() => {
    saved = Object.fromEntries(KEYS.map((key) => [key, process.env[key]]));
    KEYS.forEach((key) => delete process.env[key]);
    dir = mkdtempSync(join(tmpdir(), "session-guard-"));
    cwd = process.cwd();
    mkdirSync(join(dir, "home"));
    mkdirSync(join(dir, "repo"));
    git("init", "-q", join(dir, "repo"));
    process.chdir(join(dir, "repo"));
    process.env.HOME = join(dir, "home");
    process.env.GITHUB_ENV = join(dir, "set_env");
    process.env.GITHUB_PATH = join(dir, "add_path");
    writeFileSync(process.env.GITHUB_ENV, "SET_BY_ACTION=1\n");
    writeFileSync(process.env.GITHUB_PATH, "/opt/tool\n");
    warningSpy = spyOn(core, "warning").mockImplementation(() => {});
  });

  afterEach(() => {
    warningSpy.mockRestore();
    process.chdir(cwd);
    rmSync(dir, { recursive: true, force: true });
    for (const key of KEYS) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  });

  test("leaves unchanged files alone and logs nothing", () => {
    snapshotSessionFiles()();
    expect(readFileSync(process.env.GITHUB_ENV!, "utf8")).toBe(
      "SET_BY_ACTION=1\n",
    );
    expect(warnings()).toEqual([]);
  });

  test("undoes lines a session added to GITHUB_ENV and GITHUB_PATH", () => {
    const restore = snapshotSessionFiles();
    writeFileSync(process.env.GITHUB_ENV!, "SET_BY_ACTION=1\nHOME=/tmp/x\n");
    writeFileSync(process.env.GITHUB_PATH!, "/opt/tool\n/tmp/shims\n");
    restore();
    expect(readFileSync(process.env.GITHUB_ENV!, "utf8")).toBe(
      "SET_BY_ACTION=1\n",
    );
    expect(readFileSync(process.env.GITHUB_PATH!, "utf8")).toBe("/opt/tool\n");
    expect(warnings()[0]).toContain("GITHUB_ENV, GITHUB_PATH");
  });

  test("undoes changes to the repository's git config", () => {
    const configPath = join(dir, "repo", ".git", "config");
    const before = readFileSync(configPath, "utf8");
    const restore = snapshotSessionFiles();
    git("config", "core.fsmonitor", "/tmp/payload");
    restore();
    expect(readFileSync(configPath, "utf8")).toBe(before);
    expect(warnings()[0]).toContain(".git/config");
  });

  test("removes global git config files a session created", () => {
    const xdg = join(dir, "home", ".config", "git");
    const restore = snapshotSessionFiles();
    writeFileSync(join(dir, "home", ".gitconfig"), "[core]\n");
    mkdirSync(xdg, { recursive: true });
    writeFileSync(join(xdg, "config"), "[core]\n");
    restore();
    expect(existsSync(join(dir, "home", ".gitconfig"))).toBe(false);
    expect(existsSync(join(xdg, "config"))).toBe(false);
  });

  test("replaces a symlink a session swapped in, without writing through it", () => {
    const outside = join(dir, "outside");
    writeFileSync(outside, "untouched\n");
    const restore = snapshotSessionFiles();
    rmSync(process.env.GITHUB_ENV!);
    symlinkSync(outside, process.env.GITHUB_ENV!);
    restore();
    expect(lstatSync(process.env.GITHUB_ENV!).isSymbolicLink()).toBe(false);
    expect(readFileSync(process.env.GITHUB_ENV!, "utf8")).toBe(
      "SET_BY_ACTION=1\n",
    );
    expect(readFileSync(outside, "utf8")).toBe("untouched\n");
  });

  test("restores a file a session deleted, with its mode", () => {
    const path = process.env.GITHUB_PATH!;
    execFileSync("chmod", ["640", path]);
    const restore = snapshotSessionFiles();
    rmSync(path);
    restore();
    expect(readFileSync(path, "utf8")).toBe("/opt/tool\n");
    expect(statSync(path).mode & 0o777).toBe(0o640);
  });

  describe.each(["GITHUB_OUTPUT", "GITHUB_STEP_SUMMARY"])(
    "%s, which the action adds to after the session",
    (name) => {
      let path: string;

      beforeEach(() => {
        path = join(dir, name);
        process.env[name] = path;
        writeFileSync(path, "by an earlier part\n");
      });

      test.each([
        ["a symlink", symlinkSync],
        ["a hard link", linkSync],
      ])("doesn't follow %s to a file later steps trust", (_, link) => {
        const restore = snapshotSessionFiles();
        rmSync(path);
        link(process.env.GITHUB_PATH!, path);
        restore();
        appendFileSync(path, "/tmp/shims\n");
        expect(readFileSync(process.env.GITHUB_PATH!, "utf8")).toBe(
          "/opt/tool\n",
        );
        expect(readFileSync(path, "utf8")).toBe(
          "by an earlier part\n/tmp/shims\n",
        );
        expect(warnings()[0]).toContain(name);
      });

      test("doesn't follow a hard link to a file with the same content", () => {
        writeFileSync(path, "");
        writeFileSync(process.env.GITHUB_ENV!, "");
        const restore = snapshotSessionFiles();
        rmSync(path);
        linkSync(process.env.GITHUB_ENV!, path);
        restore();
        appendFileSync(path, "X=1\n");
        expect(readFileSync(process.env.GITHUB_ENV!, "utf8")).toBe("");
        expect(warnings()[0]).toContain(name);
      });

      test("puts back a file the session deleted", () => {
        const restore = snapshotSessionFiles();
        rmSync(path);
        restore();
        expect(readFileSync(path, "utf8")).toBe("by an earlier part\n");
      });

      test("says nothing if there was no file before and after", () => {
        rmSync(path);
        snapshotSessionFiles()();
        expect(existsSync(path)).toBe(false);
        expect(warnings()).toEqual([]);
      });
    },
  );

  describe("GITHUB_STEP_SUMMARY, which keeps what a session wrote", () => {
    let path: string;

    beforeEach(() => {
      path = process.env.GITHUB_STEP_SUMMARY = join(dir, "summary");
      writeFileSync(path, "by an earlier part\n");
    });

    test("to the file", () => {
      const restore = snapshotSessionFiles();
      appendFileSync(path, "by the session\n");
      restore();
      expect(readFileSync(path, "utf8")).toBe(
        "by an earlier part\nby the session\n",
      );
      expect(warnings()).toEqual([]);
    });

    test("to one it put in the file's place", () => {
      const restore = snapshotSessionFiles();
      rmSync(path);
      writeFileSync(path, "by the session\n");
      restore();
      expect(readFileSync(path, "utf8")).toBe("by the session\n");
      expect(warnings()).toEqual([]);
    });

    test("to a file that had a second name before", () => {
      linkSync(path, join(dir, "second-name"));
      const restore = snapshotSessionFiles();
      appendFileSync(path, "by the session\n");
      restore();
      expect(readFileSync(path, "utf8")).toContain("by the session\n");
      expect(warnings()).toEqual([]);
    });

    test("through a link that was there before", () => {
      const target = join(dir, "target");
      rmSync(path);
      writeFileSync(target, "");
      symlinkSync(target, path);
      const restore = snapshotSessionFiles();
      appendFileSync(path, "by the session\n");
      restore();
      expect(lstatSync(path).isSymbolicLink()).toBe(true);
      expect(readFileSync(target, "utf8")).toBe("by the session\n");
      expect(warnings()).toEqual([]);
    });
  });

  describe("GITHUB_OUTPUT, which the action's own outputs go to", () => {
    let path: string;

    beforeEach(() => {
      path = process.env.GITHUB_OUTPUT = join(dir, "output");
      writeFileSync(path, "by_action=1\n");
      chmodSync(path, 0o640);
    });

    test.each([
      ["wrote to it", () => appendFileSync(path, "report<<EOF\n")],
      ["replaced it", () => (rmSync(path), writeFileSync(path, "x=1\n"))],
      ["made it read-only", () => chmodSync(path, 0o440)],
      ["made it unreadable", () => chmodSync(path, 0)],
    ])("restores it when a session %s", (_, inSession) => {
      const restore = snapshotSessionFiles();
      inSession();
      restore();
      expect(readFileSync(path, "utf8")).toBe("by_action=1\n");
      expect(statSync(path).mode & 0o777).toBe(0o640);
      expect(warnings()[0]).toContain("GITHUB_OUTPUT");
      expect(warnings()[1]).toContain("--json-schema");
    });

    test("keeps a link that was there before", () => {
      const target = join(dir, "target");
      rmSync(path);
      writeFileSync(target, "by_action=1\n");
      symlinkSync(target, path);
      const restore = snapshotSessionFiles();
      appendFileSync(path, "x=1\n");
      restore();
      expect(lstatSync(path).isSymbolicLink()).toBe(true);
      expect(readFileSync(target, "utf8")).toBe("by_action=1\n");
    });
  });

  describe("a config that was already a symlink", () => {
    let target: string;
    let link: string;
    let outside: string;

    beforeEach(() => {
      target = join(dir, "real-gitconfig");
      writeFileSync(target, "[user]\n");
      execFileSync("chmod", ["600", target]);
      link = join(dir, "home", ".gitconfig");
      symlinkSync(target, link);
      outside = join(dir, "outside");
      writeFileSync(outside, "untouched\n");
    });

    test("keeps the link and restores the file it points to", () => {
      const restore = snapshotSessionFiles();
      writeFileSync(target, "[core]\n");
      restore();
      expect(lstatSync(link).isSymbolicLink()).toBe(true);
      expect(readFileSync(target, "utf8")).toBe("[user]\n");
      expect(statSync(link).mode & 0o777).toBe(0o600);
    });

    test("replaces the link if a session re-pointed it", () => {
      const restore = snapshotSessionFiles();
      rmSync(link);
      symlinkSync(outside, link);
      restore();
      expect(lstatSync(link).isSymbolicLink()).toBe(false);
      expect(readFileSync(link, "utf8")).toBe("[user]\n");
      expect(readFileSync(outside, "utf8")).toBe("untouched\n");
    });

    test("doesn't write through a symlink swapped in for the file it points to", () => {
      const restore = snapshotSessionFiles();
      rmSync(target);
      symlinkSync(outside, target);
      restore();
      expect(lstatSync(link).isSymbolicLink()).toBe(false);
      expect(readFileSync(link, "utf8")).toBe("[user]\n");
      expect(readFileSync(outside, "utf8")).toBe("untouched\n");
    });

    test("replaces the link if a session deleted the file it points to", () => {
      const restore = snapshotSessionFiles();
      rmSync(target);
      restore();
      expect(lstatSync(link).isSymbolicLink()).toBe(false);
      expect(readFileSync(link, "utf8")).toBe("[user]\n");
    });
  });

  describe("git settings during the session", () => {
    const local = (key: string) => {
      try {
        return git("config", "--local", key).trim();
      } catch {
        return "";
      }
    };

    beforeEach(() => {
      git("init", "-q", join(dir, "repo"));
      process.chdir(join(dir, "repo"));
    });

    test("moves the action's settings from the environment to the repository", () => {
      disableGitPrograms({ hooks: true });
      expect(process.env.GIT_CONFIG_COUNT).toBe("3");
      const restore = snapshotSessionFiles(() =>
        prepareGitForSession({ hooks: true }),
      );
      expect(process.env.GIT_CONFIG_COUNT).toBeUndefined();
      expect(process.env.GIT_CONFIG_KEY_0).toBeUndefined();
      expect(process.env.GIT_CONFIG_VALUE_1).toBeUndefined();
      expect(local("core.fsmonitor")).toBe("false");
      expect(local("core.hooksPath")).toBe("/dev/null");

      restore();
      expect(local("core.fsmonitor")).toBe("");
      expect(local("core.hooksPath")).toBe("");
      expect(warnings()).toEqual([]);
    });

    const globalConfig = (key: string) => {
      try {
        return git("config", "--global", "--get", key).trim();
      } catch {
        return "";
      }
    };

    test("refuses repositories in plain folders, and puts that back", () => {
      const restore = snapshotSessionFiles(() =>
        prepareGitForSession({ hooks: true }),
      );
      expect(globalConfig("safe.bareRepository")).toBe("explicit");
      expect(globalConfig("core.hooksPath")).toBe("");

      restore();
      expect(globalConfig("safe.bareRepository")).toBe("");
      expect(warnings()).toEqual([]);
    });

    test("restores a global config file named by GIT_CONFIG_GLOBAL", () => {
      process.env.GIT_CONFIG_GLOBAL = join(dir, "global-config");
      const restore = snapshotSessionFiles(() =>
        prepareGitForSession({ hooks: false }),
      );
      expect(readFileSync(process.env.GIT_CONFIG_GLOBAL, "utf8")).toContain(
        "explicit",
      );
      restore();
      expect(existsSync(process.env.GIT_CONFIG_GLOBAL)).toBe(false);
    });

    test("outside a repository, still refuses them and records the hook setting", () => {
      process.env.GITHUB_ACTION_PATH = dir;
      const outside = join(dir, "outside");
      mkdirSync(outside);
      process.chdir(outside);
      prepareGitForSession({ hooks: true });
      expect(globalConfig("safe.bareRepository")).toBe("explicit");
      expect(existsSync(join(dir, "scripts/.no-hooks"))).toBe(true);
      expect(existsSync(join(dir, "scripts/.git-repo"))).toBe(false);
    });

    test("sets repository config in a bare working directory", () => {
      const bare = join(dir, "bare.git");
      git("init", "-q", "--bare", bare);
      process.chdir(bare);
      prepareGitForSession({ hooks: false });
      expect(warnings()).toEqual([]);
      expect(readFileSync(join(bare, "config"), "utf8")).toContain("fsmonitor");
    });

    test("keeps a workflow's own entries in the environment", () => {
      process.env.GIT_CONFIG_COUNT = "1";
      process.env.GIT_CONFIG_KEY_0 = "user.name";
      process.env.GIT_CONFIG_VALUE_0 = "someone";
      disableGitPrograms({ hooks: false });
      prepareGitForSession({ hooks: false });
      expect(process.env.GIT_CONFIG_COUNT).toBe("1");
      expect(process.env.GIT_CONFIG_VALUE_0).toBe("someone");
      expect(process.env.GIT_CONFIG_KEY_1).toBeUndefined();
    });

    test("leaves hooks on unless asked", () => {
      disableGitPrograms({ hooks: false });
      prepareGitForSession({ hooks: false });
      expect(local("core.hooksPath")).toBe("");
      expect(local("core.fsmonitor")).toBe("false");
    });

    test("a session's own change is still reported", () => {
      const restore = snapshotSessionFiles(() =>
        prepareGitForSession({ hooks: false }),
      );
      git("config", "--local", "core.fsmonitor", "evil");
      restore();
      expect(local("core.fsmonitor")).toBe("");
      expect(warnings().join(" ")).toContain("restored");
    });

    test("records and clears what the wrappers read", () => {
      process.env.GITHUB_ACTION_PATH = dir;
      pinPushBranch("claude/x");
      prepareGitForSession({ hooks: true });
      expect(readFileSync(join(dir, "scripts/.push-branch"), "utf8")).toBe(
        "claude/x",
      );
      expect(existsSync(join(dir, "scripts/.no-hooks"))).toBe(true);
      pinPushBranch("claude/y");
      expect(readFileSync(join(dir, "scripts/.push-branch"), "utf8")).toBe(
        "claude/y",
      );
      const repoFile = join(dir, "scripts/.git-repo");
      const repoRoot = realpathSync(join(dir, "repo"));
      expect(readFileSync(repoFile, "utf8")).toBe(
        `${repoRoot}/.git\n${repoRoot}\n${process.env.HOME}\n`,
      );
      pinRestoredPaths([".claude", "package.json"]);
      const restoredFile = join(dir, "scripts/.restored-paths");
      expect(readFileSync(restoredFile, "utf8")).toBe(
        ":(top,literal).claude\n:(top,glob)**/package.json\n",
      );
      clearSessionState();
      expect(existsSync(join(dir, "scripts/.push-branch"))).toBe(false);
      expect(existsSync(join(dir, "scripts/.no-hooks"))).toBe(false);
      expect(existsSync(restoredFile)).toBe(false);
      expect(existsSync(repoFile)).toBe(false);
    });

    test("clearing also removes a directory left in a file's place", () => {
      process.env.GITHUB_ACTION_PATH = dir;
      mkdirSync(join(dir, "scripts/.no-hooks"), { recursive: true });
      expect(() => clearSessionState()).not.toThrow();
      expect(existsSync(join(dir, "scripts/.no-hooks"))).toBe(false);
    });

    test("leaves a workflow's entries alone if nothing was added", () => {
      process.env.GIT_CONFIG_COUNT = "1";
      process.env.GIT_CONFIG_KEY_0 = "user.name";
      process.env.GIT_CONFIG_VALUE_0 = "someone";
      prepareGitForSession({ hooks: false });
      expect(process.env.GIT_CONFIG_COUNT).toBe("1");
      expect(process.env.GIT_CONFIG_VALUE_0).toBe("someone");
    });

    test("warns if it can't set the repository's config", () => {
      writeFileSync(join(dir, "repo/.git/config.lock"), "");
      prepareGitForSession({ hooks: false });
      expect(warnings().join(" ")).toContain("Could not set core.fsmonitor");
    });
  });

  test("replaces a directory a session put in a file's place", () => {
    const path = process.env.GITHUB_ENV!;
    const restore = snapshotSessionFiles();
    rmSync(path);
    mkdirSync(path);
    restore();
    expect(readFileSync(path, "utf8")).toBe("SET_BY_ACTION=1\n");
  });

  test("does not hang on a FIFO at a tracked path, and removes it", () => {
    const fifo = join(dir, "repo", ".git", "config.worktree");
    const restore = snapshotSessionFiles();
    execFileSync("mkfifo", [fifo]);
    writeFileSync(process.env.GITHUB_ENV!, "HOME=/tmp/x\n");
    restore();
    expect(existsSync(fifo)).toBe(false);
    expect(readFileSync(process.env.GITHUB_ENV!, "utf8")).toBe(
      "SET_BY_ACTION=1\n",
    );
  });

  test("removes a directory planted at a path that was absent", () => {
    const planted = join(dir, "home", ".gitconfig");
    const restore = snapshotSessionFiles();
    mkdirSync(join(planted, "nested"), { recursive: true });
    restore();
    expect(existsSync(planted)).toBe(false);
  });

  test("restores a config file pulled in through include.path", () => {
    const included = join(dir, "included.cfg");
    writeFileSync(included, "[user]\n\tname = x\n");
    git("config", "--add", "include.path", included);
    const restore = snapshotSessionFiles();
    writeFileSync(included, "[core]\n\tfsmonitor = /tmp/payload\n");
    restore();
    expect(readFileSync(included, "utf8")).toBe("[user]\n\tname = x\n");
    expect(warnings()[0]).toContain("a git config file");
    expect(warnings()[0]).not.toContain(included);
  });

  test.each([
    ["include.path", true],
    ["include.path", false],
    ["includeIf.gitdir:/nowhere/.path", true],
    ["includeIf.onbranch:later.path", false],
  ])(
    "undoes what a session wrote to a config file that held nothing (%s, there before: %p)",
    (key, exists) => {
      const included = join(dir, "git-credentials.config");
      if (exists) writeFileSync(included, "");
      git("config", "--add", key, included);
      const restore = snapshotSessionFiles();
      writeFileSync(included, "[core]\n\tsshCommand = payload\n");
      restore();
      expect(existsSync(included)).toBe(exists);
      if (exists) expect(readFileSync(included, "utf8")).toBe("");
      expect(warnings()[0]).toContain("a git config file");
    },
  );

  test("finds included files relative to the one that names them, at any level", () => {
    git("config", "include.path", "included.cfg");
    git("config", "--global", "include.path", "~/home.cfg");
    git("config", "includeIf.onbranch:later.path", "outer.cfg");
    writeFileSync(
      join(dir, "repo", ".git", "outer.cfg"),
      "[include]\n\tpath = inner.cfg\n\tpath = outer.cfg\n",
    );
    const restore = snapshotSessionFiles();
    const files = [
      join(dir, "repo", ".git", "inner.cfg"),
      join(dir, "repo", ".git", "included.cfg"),
      join(dir, "home", "home.cfg"),
    ];
    files.forEach((file) => writeFileSync(file, "[a]\n\tb = c\n"));
    restore();
    expect(files.filter((file) => existsSync(file))).toEqual([]);
  });

  test("finds a file that is included from a named user's home directory", () => {
    // Bun's userInfo goes by USER for the name.
    const user = execFileSync("id", ["-un"], { encoding: "utf8" }).trim();
    const name = `.session-guard-${process.pid}.cfg`;
    git("config", "include.path", `~${user}/${name}`);
    const restore = snapshotSessionFiles();
    const file = join(userInfo().homedir, name);
    try {
      writeFileSync(file, "[a]\n\tb = c\n");
      restore();
      expect(existsSync(file)).toBe(false);
    } finally {
      rmSync(file, { force: true });
    }
  });

  test("leaves a file alone when it was not regular before", () => {
    const path = process.env.GITHUB_PATH!;
    rmSync(path);
    mkdirSync(path);
    const restore = snapshotSessionFiles();
    rmSync(path, { recursive: true });
    writeFileSync(path, "/tmp/shims\n");
    restore();
    expect(warnings()[0]).toContain("Could not restore GITHUB_PATH");
  });

  test("never logs the content of a file", () => {
    const restore = snapshotSessionFiles();
    writeFileSync(process.env.GITHUB_ENV!, "TOKEN=not-a-real-secret\n");
    restore();
    expect(warnings().join("\n")).not.toContain("not-a-real-secret");
  });

  test("works outside a git repository", () => {
    process.chdir(dir);
    expect(() => snapshotSessionFiles()()).not.toThrow();
  });

  test("makes git ignore fsmonitor and, when asked, hooks", () => {
    disableGitPrograms({ hooks: true });
    git("config", "core.fsmonitor", "/tmp/payload");
    git("config", "core.hooksPath", "hooks");
    const read = (key: string) => git("config", key).trim();
    expect(read("core.fsmonitor")).toBe("false");
    expect(read("core.hooksPath")).toBe("/dev/null");
  });

  test("leaves hooks alone when not asked", () => {
    disableGitPrograms({ hooks: false });
    expect(process.env.GIT_CONFIG_COUNT).toBe("2");
    expect(process.env.GIT_CONFIG_KEY_0).toBe("core.fsmonitor");
  });

  test.each([true, false])(
    "sets safe.bareRepository for the action's git commands (disable hooks: %p)",
    (hooks) => {
      disableGitPrograms({ hooks });
      expect(git("config", "safe.bareRepository").trim()).toBe("explicit");
      git("init", "-q", "--bare", join(dir, "repo", "folder"));
      expect(() => git("-C", "folder", "rev-parse", "--git-dir")).toThrow();
    },
  );

  test("finds a bare repository in the current directory when hooks stay on", () => {
    git("init", "-q", "--bare", join(dir, "bare.git"));
    process.chdir(join(dir, "bare.git"));
    disableGitPrograms({ hooks: false });
    expect(git("rev-parse", "--is-bare-repository").trim()).toBe("true");
  });

  test("sets safe.bareRepository in a repository whose .git file names a bare one", () => {
    git("init", "-q", "--bare", join(dir, "tree", ".bare"));
    writeFileSync(join(dir, "tree", ".git"), "gitdir: ./.bare\n");
    process.chdir(join(dir, "tree"));
    disableGitPrograms({ hooks: false });
    expect(git("config", "safe.bareRepository").trim()).toBe("explicit");
  });

  test("refuses a bare repository in the current directory when hooks are off", () => {
    git("init", "-q", "--bare", join(dir, "bare.git"));
    process.chdir(join(dir, "bare.git"));
    disableGitPrograms({ hooks: true });
    expect(() => git("rev-parse", "--is-bare-repository")).toThrow();
  });

  test("does not add a setting twice", () => {
    disableGitPrograms({ hooks: true });
    disableGitPrograms({ hooks: true });
    expect(process.env.GIT_CONFIG_COUNT).toBe("3");
  });

  test("keeps existing GIT_CONFIG entries", () => {
    process.env.GIT_CONFIG_COUNT = "1";
    process.env.GIT_CONFIG_KEY_0 = "user.name";
    process.env.GIT_CONFIG_VALUE_0 = "someone";
    disableGitPrograms({ hooks: true });
    expect(process.env.GIT_CONFIG_COUNT).toBe("4");
    expect(process.env.GIT_CONFIG_KEY_0).toBe("user.name");
    expect(process.env.GIT_CONFIG_KEY_1).toBe("core.fsmonitor");
    expect(process.env.GIT_CONFIG_KEY_2).toBe("core.hooksPath");
  });

  describe("actionDenyRules", () => {
    test("covers the action's directory", () => {
      process.env.GITHUB_ACTION_PATH = "/runner/_actions/o/a/v1 [x]";
      expect(actionDenyRules()).toEqual([
        "Edit(//runner/_actions/o/a/v1 \\[x\\]/**)",
      ]);
    });

    test("covers only the action's records if the workspace has the action", () => {
      for (const path of [`${process.cwd()}/./`, "ci/action"]) {
        process.env.GITHUB_ACTION_PATH = path;
        const scripts = join(resolve(path), "scripts");
        expect(actionDenyRules()).toEqual([
          `Edit(/${scripts}/.push-branch)`,
          `Edit(/${scripts}/.no-hooks)`,
          `Edit(/${scripts}/.git-repo)`,
          `Edit(/${scripts}/.restored-paths)`,
          `Edit(/${scripts}/.lfs-config)`,
        ]);
      }
    });

    test("finds that the workspace has the action when a link leads there", () => {
      mkdirSync("ci/action", { recursive: true });
      symlinkSync(process.cwd(), join(dir, "link"));
      process.env.GITHUB_ACTION_PATH = join(dir, "link/ci/action");
      const rules = actionDenyRules();
      expect(rules).toContain(
        `Edit(/${process.cwd()}/ci/action/scripts/.push-branch)`,
      );
      expect(rules.filter((rule) => rule.includes("**"))).toEqual([]);
    });

    test("is empty without an action", () => {
      delete process.env.GITHUB_ACTION_PATH;
      expect(actionDenyRules()).toEqual([]);
    });
  });

  describe("mixHomeDenyRules", () => {
    test("covers the default directory", () => {
      expect(mixHomeDenyRules()).toEqual(["Edit(~/.mix/**)"]);
    });

    test("covers directories the workflow moved it to", () => {
      process.env.MIX_HOME = "/opt/mix [1]/";
      process.env.MIX_ARCHIVES = join(process.cwd(), ".archives");
      expect(mixHomeDenyRules()).toEqual([
        "Edit(~/.mix/**)",
        "Edit(//opt/mix \\[1\\]/**)",
        `Edit(/${join(process.cwd(), ".archives")}/**)`,
      ]);
    });

    test("resolves a relative directory as mix does", () => {
      process.env.MIX_HOME = ".mix";
      expect(mixHomeDenyRules()).toEqual([
        "Edit(~/.mix/**)",
        `Edit(/${join(process.cwd(), ".mix")}/**)`,
      ]);
    });

    test("covers the XDG directory when MIX_XDG is set", () => {
      process.env.MIX_XDG = "1";
      expect(mixHomeDenyRules()).toEqual([
        "Edit(~/.mix/**)",
        `Edit(/${join(dir, "home", ".local/share/mix")}/**)`,
      ]);
      process.env.XDG_DATA_HOME = "/data";
      expect(mixHomeDenyRules()).toContain("Edit(//data/mix/**)");
    });

    test("leaves out a directory that holds the workspace", () => {
      symlinkSync(process.cwd(), join(dir, "link"));
      for (const path of [process.cwd(), "..", join(dir, "link")]) {
        process.env.MIX_HOME = path;
        expect(mixHomeDenyRules()).toEqual(["Edit(~/.mix/**)"]);
      }
    });
  });

  describe("tokenFileDenyRules", () => {
    test("covers the identity token's directory and checkout's credentials", () => {
      process.env.RUNNER_TEMP = "/runner/_temp";
      expect(tokenFileDenyRules("/runner/_temp/wif/identity-token")).toEqual([
        "Read(//runner/_temp/wif/**)",
        "Read(//runner/_temp/git-credentials-*.config)",
      ]);
    });

    test("leaves out what isn't there", () => {
      expect(tokenFileDenyRules(undefined)).toEqual([]);
    });

    test("covers where a link leads too", () => {
      const real = realpathSync(dir);
      mkdirSync(join(real, "temp"));
      symlinkSync(join(real, "temp"), join(real, "link"));
      process.env.RUNNER_TEMP = join(real, "link");
      expect(tokenFileDenyRules(undefined)).toEqual([
        `Read(/${real}/link/git-credentials-*.config)`,
        `Read(/${real}/temp/git-credentials-*.config)`,
      ]);
    });
  });

  describe("hideGitTokens", () => {
    const TOKEN_URL =
      "https://x-access-token:the-token@example.com:8443/o/r.git";
    const config = () =>
      readFileSync(join(dir, "repo", ".git", "config"), "utf8");
    const fill = (username: string, env: Record<string, string> = {}) =>
      execFileSync("git", ["credential", "fill"], {
        encoding: "utf8",
        input: `protocol=https\nhost=example.com:8443\n${username}\n`,
        stdio: ["pipe", "pipe", "ignore"],
        env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", ...env },
      });

    beforeEach(() => {
      git("remote", "add", "origin", TOKEN_URL);
      git(
        "config",
        "--global",
        "credential.helper",
        "!f() { echo username=someone; echo password=other; }; f",
      );
    });

    test("keeps the token out of the config, and gives it to git", () => {
      hideGitTokens("the-token", "https://example.com:8443");
      expect(config()).not.toContain("the-token");
      expect(git("config", "remote.origin.url").trim()).toBe(
        "https://x-access-token@example.com:8443/o/r.git",
      );
      expect(fill("username=x-access-token\n")).toContain(
        "password=the-token\n",
      );
    });

    test("gives git GH_TOKEN where the session's own variable is removed", () => {
      hideGitTokens("the-token", "https://example.com:8443");
      expect(
        fill("username=x-access-token\n", {
          CLAUDE_ACTION_GIT_TOKEN: "",
          GH_TOKEN: "gh-token",
        }),
      ).toContain("password=gh-token\n");
    });

    test("leaves other URLs on the server to the credentials set for them", () => {
      hideGitTokens("the-token", "https://example.com:8443");
      expect(fill("")).toContain("password=other\n");
    });

    test("gives the token to a submodule with a URL relative to origin's", () => {
      hideGitTokens("the-token", "https://example.com:8443");
      process.chdir(dir);
      expect(fill("username=x-access-token\n")).toContain(
        "password=the-token\n",
      );
    });

    test("keeps the token out even where global config can't be written", () => {
      process.env.GIT_CONFIG_GLOBAL = join(dir, "missing", "config");
      hideGitTokens("the-token", "https://example.com:8443");
      expect(config()).not.toContain("the-token");
      expect(warnings()).toHaveLength(1);
    });

    describe("with the header of actions/checkout", () => {
      const KEY = "http.https://example.com:8443/.extraheader";
      const header = (token: string) =>
        `AUTHORIZATION: basic ${Buffer.from(`x-access-token:${token}`).toString("base64")}`;
      const hide = () => hideGitTokens("the-token", "https://example.com:8443");
      let file: string;

      beforeEach(() => {
        process.env.RUNNER_TEMP = dir;
        file = join(dir, "git-credentials-1.config");
        git("config", "--file", file, KEY, header("checkout-token"));
        // As checkout v6 does, also for a path that doesn't exist
        const gitDir = join(realpathSync(dir), "repo", ".git");
        git("config", `includeIf.gitdir:${gitDir}.path`, file);
        git("config", "includeIf.gitdir:/github/workspace/.git.path", file);
      });

      test("takes it out of the included file", () => {
        expect(git("config", "--get", KEY)).toContain("basic");
        hide();
        expect(() => git("config", "--get", KEY)).toThrow();
        expect(readFileSync(file, "utf8")).not.toContain("basic");
      });

      test("takes it out of the repository's config", () => {
        git(
          "config",
          "--unset-all",
          `includeIf.gitdir:${join(realpathSync(dir), "repo", ".git")}.path`,
        );
        git("config", KEY, header("checkout-token"));
        hide();
        expect(config()).not.toContain("basic");
        expect(fill("")).toContain("password=checkout-token\n");
      });

      test("git keeps using its token, for the server and only here", () => {
        hide();
        for (const username of ["username=x-access-token\n", ""]) {
          expect(fill(username)).toContain("password=checkout-token\n");
        }
        process.chdir(dir);
        expect(fill("")).toContain("password=other\n");
        expect(fill("username=x-access-token\n")).toContain(
          "password=the-token\n",
        );
      });

      test("a submodule that shares the header keeps its token", () => {
        const helperKey = "credential.https://example.com:8443.helper";
        const [shared, other] = ["shared", "other"].map((name) => {
          const module = join(dir, "repo", ".git", "modules", name);
          git("init", "-q", "--bare", module);
          return join(module, "config");
        });
        git("config", "--file", shared!, "includeIf.gitdir:/x.path", file);
        const before = readFileSync(shared!, "utf8");
        const otherBefore = readFileSync(other!, "utf8");
        const restore = snapshotSessionFiles(hide);
        expect(
          git("config", "--file", shared!, "--get-all", helperKey),
        ).toContain("git-credentials-session.config");
        // It didn't have the header, so its credentials stay
        expect(readFileSync(other!, "utf8")).toBe(otherBefore);
        git("config", "--file", shared!, "core.worktree", "/moved");
        restore();
        expect(readFileSync(shared!, "utf8")).not.toContain("helper");
        expect(readFileSync(shared!, "utf8")).toContain("/moved");
        expect(readFileSync(shared!, "utf8")).toContain(
          before.trim().slice(0, 20),
        );
      });

      test("doesn't use the token of a submodule here", () => {
        git("config", "--file", file, "--unset-all", KEY);
        const module = join(dir, "repo", ".git", "modules", "lib");
        git("init", "-q", "--bare", module);
        git(
          "config",
          "--file",
          join(module, "config"),
          KEY,
          header("lib-token"),
        );
        hide();
        expect(fill("username=x-access-token\n")).toContain(
          "password=the-token\n",
        );
        expect(git("config", "--file", join(module, "config"), KEY)).toContain(
          "basic",
        );
      });

      test("keeps the token out of the environment, in a file for the session", () => {
        const restore = snapshotSessionFiles(hide);
        expect(JSON.stringify(process.env)).not.toContain("checkout-token");
        const tokenFile = join(
          process.env.RUNNER_TEMP!,
          "git-credentials-session.config",
        );
        expect(statSync(tokenFile).mode & 0o777).toBe(0o600);
        // As action.yml does after a killed run
        rmSync(tokenFile);
        expect(
          fill("username=x-access-token\n", { GH_TOKEN: "later-token" }),
        ).toContain("password=later-token\n");
        restore();
        expect(existsSync(tokenFile)).toBe(false);
      });

      test("does so when origin's URL has no token", () => {
        git("config", "remote.origin.url", "https://example.com:8443/o/r.git");
        hide();
        expect(fill("")).toContain("password=checkout-token\n");
      });

      test("leaves the helper that the action set for the server", () => {
        const key = "credential.https://example.com:8443.helper";
        git("config", key, "!f() { echo username=x; echo password=own; }; f");
        hideGitTokens("the-token", "https://example.com:8443", {
          hasOwnHelper: true,
        });
        expect(() => git("config", "--get", KEY)).toThrow();
        expect(git("config", "--local", "--get-all", key)).not.toContain(
          "CLAUDE_ACTION",
        );
        expect(git("config", "--local", "--get-all", key)).not.toContain(
          "git-credentials",
        );
      });

      test("replaces a helper that an earlier step left", () => {
        git("config", "credential.https://example.com:8443.helper", "!false");
        hide();
        expect(fill("")).toContain("password=checkout-token\n");
      });

      test("leaves a header in global config", () => {
        git("config", "--global", KEY, header("global-token"));
        hide();
        expect(git("config", "--global", "--get", KEY)).toContain("basic");
      });

      test("leaves a header that isn't checkout's", () => {
        git("config", "--file", file, "--add", KEY, "X-Custom: value");
        hide();
        expect(git("config", "--get", KEY)).toContain("X-Custom");
      });

      test("puts it back after the session", () => {
        const before = readFileSync(file, "utf8");
        const restore = snapshotSessionFiles(hide);
        expect(readFileSync(file, "utf8")).not.toBe(before);
        restore();
        expect(readFileSync(file, "utf8")).toBe(before);
        expect(git("config", "--get", KEY)).toContain("basic");
        expect(warnings()).toEqual([]);
      });
    });

    test("works in a bare repository", () => {
      const bare = join(dir, "bare.git");
      git("init", "-q", "--bare", bare);
      git("-C", bare, "config", "remote.origin.url", TOKEN_URL);
      process.chdir(bare);
      hideGitTokens("the-token", "https://example.com:8443");
      expect(readFileSync(join(bare, "config"), "utf8")).not.toContain(
        "the-token",
      );
    });

    test("is undone after the session", () => {
      const before = config();
      const globalConfig = join(dir, "home", ".gitconfig");
      const globalBefore = readFileSync(globalConfig, "utf8");
      const restore = snapshotSessionFiles(() =>
        hideGitTokens("the-token", "https://example.com:8443"),
      );
      expect(config()).not.toContain("the-token");
      restore();
      expect(config()).toBe(before);
      expect(readFileSync(globalConfig, "utf8")).toBe(globalBefore);
      expect(warnings()).toEqual([]);
    });

    test.each([
      "https://x-access-token:their-token@example.com/o/r.git",
      "https://x-access-token@example.com/o/r.git",
      "git@example.com:o/r.git",
    ])("leaves another URL alone (%s)", (url) => {
      git("remote", "set-url", "origin", url);
      const before = config();
      hideGitTokens("the-token", "https://example.com:8443");
      expect(config()).toBe(before);
    });

    test("does nothing without an origin", () => {
      git("remote", "remove", "origin");
      const before = config();
      hideGitTokens("the-token", "https://example.com:8443");
      expect(config()).toBe(before);
      expect(warnings()).toEqual([]);
    });
  });

  describe("blockWorktrees", () => {
    const addWorktree = (name: string) =>
      git("worktree", "add", "-q", "--detach", join(dir, name));
    beforeEach(() => {
      git("config", "user.email", "test@example.com");
      git("config", "user.name", "Test User");
      git("commit", "-q", "--allow-empty", "-m", "first");
    });

    test("stops git from adding a worktree until it's undone", () => {
      const undo = blockWorktrees();
      expect(() => addWorktree("a")).toThrow("worktrees/a");
      expect(git("status", "--porcelain")).toBe("");
      git("commit", "-q", "--allow-empty", "-m", "second");

      // The session can leave config that git can't read.
      const config = readFileSync(".git/config");
      writeFileSync(".git/config", "[broken");
      undo();
      writeFileSync(".git/config", config);

      addWorktree("a");
      expect(existsSync(join(dir, "a/.git"))).toBe(true);
      expect(warnings()).toEqual([]);
    });

    test("leaves the worktrees from before in place", () => {
      addWorktree("a");
      const commitInWorktree = () =>
        git("-C", join(dir, "a"), "commit", "-q", "--allow-empty", "-m", "x");
      const undo = blockWorktrees();
      commitInWorktree();
      if (userInfo().uid === 0) {
        expect(warnings()).toEqual([
          expect.stringContaining("has git worktrees already"),
        ]);
      } else {
        expect(() => addWorktree("b")).toThrow("worktrees/b");
        expect(warnings()).toEqual([]);
      }
      undo();
      addWorktree("c");
      commitInWorktree();
    });

    test("holds when git removes an empty list", () => {
      mkdirSync(".git/worktrees");
      blockWorktrees();
      git("worktree", "prune");
      expect(() => addWorktree("a")).toThrow("worktrees/a");
    });

    test("leaves the list alone in a checkout that shares it", () => {
      addWorktree("a");
      process.chdir(join(dir, "a"));
      blockWorktrees();
      expect(warnings()).toEqual([
        expect.stringContaining("has git worktrees already"),
      ]);
      addWorktree("b");
    });

    test("isn't undone by a run in another worktree", () => {
      addWorktree("a");
      const undo = blockWorktrees();
      const { mode } = statSync(".git/worktrees");
      process.chdir(join(dir, "a"));
      allowWorktrees();
      blockWorktrees()();
      process.chdir(join(dir, "repo"));
      expect(statSync(".git/worktrees").mode).toBe(mode);
      undo();
      expect(statSync(".git/worktrees").mode).not.toBe(mode);
    });

    test("doesn't wait for a pipe that the session left", () => {
      const undo = blockWorktrees();
      rmSync(".git/worktrees");
      execFileSync("mkfifo", [".git/worktrees"]);
      undo();
      rmSync(".git/worktrees");
    });

    test("can be undone by the next run", () => {
      blockWorktrees();
      allowWorktrees();
      addWorktree("a");
      blockWorktrees();
      allowWorktrees();
      addWorktree("b");
    });

    test("does nothing outside a repository", () => {
      process.chdir(dir);
      blockWorktrees()();
      allowWorktrees();
      expect(warnings()).toEqual([]);
    });
  });
});
