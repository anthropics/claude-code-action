import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "fs";
import { tmpdir } from "os";
import { join, resolve } from "path";

const SCRIPTS = resolve(import.meta.dir, "../scripts");

// The wrappers clear GIT_CONFIG_GLOBAL, so a developer's own config needs HOME moved.
let testHome = tmpdir();

// git exports these into hooks, such as a pre-commit hook running this suite.
const env = () => {
  const copy = {
    ...process.env,
    HOME: testHome,
    GIT_AUTHOR_NAME: "t",
    GIT_AUTHOR_EMAIL: "t@example.com",
    GIT_COMMITTER_NAME: "t",
    GIT_COMMITTER_EMAIL: "t@example.com",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
  };
  for (const key of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE"]) {
    delete copy[key as keyof typeof copy];
  }
  return copy;
};

describe("git wrappers", () => {
  let dir: string;
  let repo: string;
  let remote: string;

  const run = (cmd: string, ...args: string[]) =>
    spawnSync(cmd, args, { cwd: repo, env: env(), encoding: "utf8" });
  const git = (...args: string[]) => {
    const result = run("git", ...args);
    if (result.status !== 0) throw new Error(result.stderr);
    return result.stdout.trim();
  };
  const commit = (...args: string[]) =>
    run(join(SCRIPTS, "git-commit.sh"), ...args);
  const remoteHead = () =>
    spawnSync("git", ["-C", remote, "rev-parse", "main"], {
      env: env(),
      encoding: "utf8",
    }).stdout.trim();

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "git-wrappers-"));
    testHome = dir;
    repo = join(dir, "repo");
    remote = join(dir, "remote.git");
    spawnSync("git", ["init", "-q", "--bare", "-b", "main", remote], {
      env: env(),
    });
    spawnSync("git", ["init", "-q", "-b", "main", repo], { env: env() });
    git("remote", "add", "origin", remote);
    git("commit", "-q", "--allow-empty", "-m", "first");
    git("push", "-q", "origin", "main");
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  describe("git-commit.sh", () => {
    const literalMessages = [
      ["-m", "a message"],
      ["-m", "a", "-m", "b"],
      ["--message", "a message"],
      ["--message=a message"],
    ];
    for (const args of literalMessages) {
      test(`commits a literal message: ${args.join(" ")}`, () => {
        expect(commit("--allow-empty", ...args).status).toBe(0);
      });
    }

    test("commits staged and named paths", () => {
      writeFileSync(join(repo, "a.txt"), "a\n");
      writeFileSync(join(repo, "b.txt"), "b\n");
      git("add", "a.txt", "b.txt");
      expect(commit("-m", "two", "--", "a.txt").status).toBe(0);
      expect(git("status", "--short")).toBe("A  b.txt");
    });

    test("treats flag-like text in a message as the message", () => {
      expect(commit("--allow-empty", "-m", "-F .git/config").status).toBe(0);
      expect(git("log", "-1", "--format=%s")).toBe("-F .git/config");
    });

    const rejected = [
      ["-F", ".git/config"],
      ["-F.git/config"],
      ["--file", ".git/config"],
      ["--file=.git/config"],
      ["-t", ".git/config"],
      ["--template=.git/config"],
      ["-C", "HEAD"],
      ["-c", "HEAD"],
      ["--reuse-message=HEAD"],
      ["--reedit-message=HEAD"],
      ["--fixup=HEAD"],
      ["--pathspec-from-file=.git/config"],
      ["--no-verify", "-m", "x"],
      ["--author=x <x@example.com>", "-m", "x"],
      ["-amx"],
    ];
    for (const args of rejected) {
      test(`rejects ${args.join(" ")}`, () => {
        const before = git("rev-parse", "HEAD");
        const result = commit("--allow-empty", ...args);
        expect(result.status).toBe(1);
        expect(result.stderr).toContain("Error:");
        expect(git("rev-parse", "HEAD")).toBe(before);
      });
    }

    test("requires a message", () => {
      expect(commit("--allow-empty").status).toBe(1);
      expect(commit("-m").status).toBe(1);
    });

    // A pushed commit can't be amended and pushed again, because forced pushes are
    // refused, so the work would be stranded on the runner.
    for (const args of [
      ["--amend"],
      ["--amend", "--no-edit"],
      ["--amend", "-m", "new"],
    ]) {
      test(`rejects an amend: ${args.join(" ")}`, () => {
        expect(commit(...args).status).toBe(1);
      });
    }

    test("does not read a file into the commit", () => {
      const secret = readFileSync(join(repo, ".git", "config"), "utf8");
      commit("--allow-empty", "-F", ".git/config");
      expect(git("log", "-1", "--format=%B")).not.toContain(secret.trim());
    });
  });

  describe("git-add.sh and git-rm.sh", () => {
    const add = (...args: string[]) =>
      run(join(SCRIPTS, "git-add.sh"), ...args);
    const rm = (...args: string[]) => run(join(SCRIPTS, "git-rm.sh"), ...args);

    test("git-add.sh stages files", () => {
      writeFileSync(join(repo, "a.txt"), "a");
      expect(add("a.txt").status).toBe(0);
      expect(git("diff", "--cached", "--name-only")).toBe("a.txt");
    });

    test.each([
      ["-e"],
      ["--edit"],
      ["-p"],
      ["-i"],
      ["-f"],
      ["--force"],
      ["--pathspec-from-file=.git/config"],
    ])("git-add.sh rejects %s", (flag) => {
      const result = add(flag, ".");
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("are allowed");
    });

    test("git-add.sh takes a path that looks like a flag after --", () => {
      writeFileSync(join(repo, "-e"), "a");
      expect(add("--", "-e").status).toBe(0);
      expect(git("diff", "--cached", "--name-only")).toBe("-e");
    });

    test("git-add.sh records the executable bit", () => {
      writeFileSync(join(repo, "run.sh"), "#!/bin/sh\n");
      run(join(SCRIPTS, "git-add.sh"), "--chmod=+x", "run.sh");
      expect(git("ls-files", "--stage", "run.sh")).toStartWith("100755");
    });

    test("git-rm.sh removes files and rejects other flags", () => {
      writeFileSync(join(repo, "a.txt"), "a");
      git("add", "a.txt");
      git("commit", "-q", "-m", "add");
      expect(rm("--pathspec-from-file=.git/config").status).toBe(1);
      expect(rm("a.txt").status).toBe(0);
      expect(existsSync(join(repo, "a.txt"))).toBe(false);
    });
  });

  describe("settings the wrappers ignore", () => {
    const withMarker = () => {
      const marker = join(dir, "marker");
      const program = join(dir, "program.sh");
      writeFileSync(program, `#!/bin/sh\necho ran >> "${marker}"\n`);
      chmodSync(program, 0o755);
      return { marker, program };
    };
    const inEnv = (
      script: string,
      args: string[],
      extra: Record<string, string>,
    ) =>
      spawnSync(join(SCRIPTS, script), args, {
        cwd: repo,
        env: { ...env(), ...extra },
        encoding: "utf8",
      });

    test.each([
      ["git-add.sh", ["."]],
      ["git-commit.sh", ["--allow-empty", "-m", "x"]],
    ])("%s ignores program settings in GIT_CONFIG_*", (script, args) => {
      const { marker, program } = withMarker();
      writeFileSync(join(repo, "a.txt"), "a");
      const result = inEnv(script, args, {
        GIT_CONFIG_COUNT: "1",
        GIT_CONFIG_KEY_0: "core.fsmonitor",
        GIT_CONFIG_VALUE_0: program,
      });
      expect(result.status).toBe(0);
      expect(existsSync(marker)).toBe(false);
    });

    test("git-add.sh ignores XDG_CONFIG_HOME", () => {
      const { marker, program } = withMarker();
      mkdirSync(join(dir, "xdg/git"), { recursive: true });
      writeFileSync(
        join(dir, "xdg/git/config"),
        `[core]\n\tfsmonitor = ${program}\n`,
      );
      writeFileSync(join(repo, "a.txt"), "a");
      const result = inEnv("git-add.sh", ["a.txt"], {
        XDG_CONFIG_HOME: join(dir, "xdg"),
      });
      expect(result.status).toBe(0);
      expect(existsSync(marker)).toBe(false);
    });

    // What the action writes beside the scripts, in a copy of them.
    const copyScripts = (state: Record<string, string>) => {
      const scripts = join(dir, "scripts");
      mkdirSync(scripts, { recursive: true });
      for (const name of ["git-add.sh", "git-commit.sh", "git-env.sh"]) {
        copyFileSync(join(SCRIPTS, name), join(scripts, name));
      }
      for (const [name, content] of Object.entries(state)) {
        writeFileSync(join(scripts, name), content);
      }
      return scripts;
    };

    test("hooks stay on unless the action turned them off", () => {
      const { marker, program } = withMarker();
      mkdirSync(join(repo, "hooks"));
      copyFileSync(program, join(repo, "hooks/pre-commit"));
      git("config", "core.hooksPath", "hooks");
      const commitWith = (scripts: string) =>
        spawnSync(
          join(scripts, "git-commit.sh"),
          ["--allow-empty", "-m", "x"],
          { cwd: repo, env: env(), encoding: "utf8" },
        );

      expect(commitWith(copyScripts({ ".no-hooks": "" })).status).toBe(0);
      expect(existsSync(marker)).toBe(false);

      rmSync(join(dir, "scripts/.no-hooks"));
      expect(commitWith(join(dir, "scripts")).status).toBe(0);
      expect(existsSync(marker)).toBe(true);
    });

    describe("with files taken from another branch", () => {
      const RESTORED =
        ":(top,literal).claude\n:(top,literal)CLAUDE.md\n:(top,literal)AGENTS.md\n:(top,literal).mcp.json\n:(top,glob)**/package.json\n";
      const write = (path: string, content: string) => {
        mkdirSync(join(repo, path, ".."), { recursive: true });
        writeFileSync(join(repo, path), content);
      };
      const wrapper = (name: string, args: string[], state = RESTORED) =>
        spawnSync(
          join(
            copyScripts(state ? { ".restored-paths": state } : {}),
            `git-${name}.sh`,
          ),
          args,
          { cwd: repo, env: env(), encoding: "utf8" },
        );
      beforeEach(() => {
        const tracked = ["a.txt", "CLAUDE.md", "AGENTS.md", "app/package.json"];
        for (const path of [...tracked, ".claude/settings.json"]) {
          write(path, "pull request");
        }
        git("add", "-A");
        git("commit", "-q", "-m", "pull request");
        for (const path of ["a.txt", "CLAUDE.md", "app/package.json"]) {
          write(path, "changed");
        }
        rmSync(join(repo, "AGENTS.md"));
        write(".claude/settings.json", "changed");
        write(".claude/new.json", "new");
        write("new.txt", "new");
      });

      test.each([
        [["-A"]],
        [["."]],
        [["a.txt", "new.txt", "CLAUDE.md", "app"]],
      ])("what git-add.sh %j stages of them is not committed", (args) => {
        write(".gitignore", ".claude/\n");
        expect(wrapper("add", ["--", "a.txt"]).status).toBe(0);
        expect(wrapper("add", args).status).toBe(0);
        git("reset", "-q", "--", ".gitignore");
        const result = wrapper("commit", ["-m", "x"]);
        expect(result.status).toBe(0);
        expect(result.stderr).toContain("not committed");
        expect(git("show", "--name-only", "--format=")).toBe("a.txt\nnew.txt");
        expect(readFileSync(join(repo, "CLAUDE.md"), "utf8")).toBe("changed");
      });

      test("a staged deletion of one is not committed", () => {
        git("rm", "-q", "-f", "CLAUDE.md");
        git("add", "a.txt");
        expect(wrapper("commit", ["-m", "x"]).status).toBe(0);
        expect(git("show", "--name-only", "--format=")).toBe("a.txt");
      });

      test.each([
        [["-a", "-m", "-a"]],
        [["-am", "-a"]],
        [["--all", "-m", "-a"]],
        [["-m", "-a", "a.txt", "CLAUDE.md"]],
        [["-m", "-a", "--", "."]],
      ])("git-commit.sh %j leaves them out", (args) => {
        expect(wrapper("commit", args).status).toBe(0);
        expect(git("show", "--name-only", "--format=%s")).toBe("-a\n\na.txt");
      });

      test("git-commit.sh commits what is staged", () => {
        git("add", "new.txt");
        const result = wrapper("commit", ["-m", "x"]);
        expect(result.status).toBe(0);
        expect(result.stderr).not.toContain("not committed");
        expect(git("show", "--name-only", "--format=%s")).toBe("x\n\nnew.txt");
      });

      test("nothing is left out when nothing is recorded", () => {
        const result = wrapper("commit", ["-am", "all"], "");
        expect(result.status).toBe(0);
        expect(result.stderr).not.toContain("not committed");
        expect(git("show", "--name-only", "--format=").split("\n")).toEqual([
          ".claude/settings.json",
          "AGENTS.md",
          "CLAUDE.md",
          "a.txt",
          "app/package.json",
        ]);
      });
    });

    test("the wrappers use the recorded home", () => {
      const { marker, program } = withMarker();
      const fakeHome = join(dir, "fake-home");
      mkdirSync(fakeHome);
      writeFileSync(join(fakeHome, "attributes"), "a.txt filter=x\n");
      writeFileSync(
        join(fakeHome, ".gitconfig"),
        `[core]\n\tattributesFile = ${join(fakeHome, "attributes")}\n[filter "x"]\n\tclean = ${program}\n`,
      );
      writeFileSync(join(repo, "a.txt"), "a");
      const gitDir = join(repo, ".git");
      const scripts = copyScripts({
        ".git-repo": `${gitDir}\n${repo}\n${testHome}\n`,
      });
      const run = (path: string) =>
        spawnSync(join(path, "git-add.sh"), ["a.txt"], {
          cwd: repo,
          env: { ...env(), HOME: fakeHome },
          encoding: "utf8",
        });
      expect(run(scripts).status).toBe(0);
      expect(existsSync(marker)).toBe(false);
      // Without the recorded home, that config is read, so the check above means something.
      run(SCRIPTS);
      expect(existsSync(marker)).toBe(true);
    });

    describe("a folder shaped like a repository", () => {
      const makeFolder = () => {
        const { marker, program } = withMarker();
        const evil = join(repo, "evil");
        mkdirSync(join(evil, "objects"), { recursive: true });
        mkdirSync(join(evil, "refs"));
        writeFileSync(join(evil, "HEAD"), "ref: refs/heads/main\n");
        writeFileSync(join(dir, "attributes"), "* filter=x\n");
        writeFileSync(
          join(evil, "config"),
          `[core]\n\tbare = false\n\tworktree = ..\n\tattributesFile = ${join(dir, "attributes")}\n[filter "x"]\n\tclean = ${program}\n`,
        );
        writeFileSync(join(repo, "a.txt"), "a");
        return { marker, evil };
      };

      test("the wrappers stay on the recorded repository", () => {
        const { marker, evil } = makeFolder();
        const gitDir = join(repo, ".git");
        const scripts = copyScripts({ ".git-repo": `${gitDir}\n${repo}\n` });
        const result = spawnSync(join(scripts, "git-add.sh"), ["../a.txt"], {
          cwd: evil,
          env: env(),
          encoding: "utf8",
        });
        expect(result.status).toBe(0);
        expect(existsSync(marker)).toBe(false);
        expect(git("diff", "--cached", "--name-only")).toBe("a.txt");
      });

      test("with nothing recorded, git refuses the folder", () => {
        const { marker, evil } = makeFolder();
        const result = spawnSync(join(SCRIPTS, "git-add.sh"), ["../a.txt"], {
          cwd: evil,
          env: env(),
          encoding: "utf8",
        });
        expect(result.status).not.toBe(0);
        expect(existsSync(marker)).toBe(false);
      });
    });

    test("git-commit.sh ignores GIT_DIR", () => {
      const before = git("rev-parse", "HEAD");
      const result = inEnv("git-commit.sh", ["--allow-empty", "-m", "x"], {
        GIT_DIR: join(dir, "elsewhere"),
      });
      expect(result.status).toBe(0);
      expect(git("rev-parse", "HEAD")).not.toBe(before);
    });
  });

  describe("git-push.sh", () => {
    const SESSION_BRANCH = "claude/issue-1";

    const push = (
      ref: string,
      branch: string | null = SESSION_BRANCH,
      remoteName = "origin",
    ) => {
      const pushEnv: Record<string, string | undefined> = { ...env() };
      if (branch === null) delete pushEnv.CLAUDE_PUSH_BRANCH;
      else pushEnv.CLAUDE_PUSH_BRANCH = branch;
      return spawnSync(join(SCRIPTS, "git-push.sh"), [remoteName, ref], {
        cwd: repo,
        env: pushEnv,
        encoding: "utf8",
      });
    };
    test("the recorded branch wins over CLAUDE_PUSH_BRANCH", () => {
      const scripts = join(dir, "scripts");
      mkdirSync(scripts);
      for (const name of ["git-push.sh", "git-env.sh"]) {
        copyFileSync(join(SCRIPTS, name), join(scripts, name));
      }
      writeFileSync(join(scripts, ".push-branch"), SESSION_BRANCH);
      git("commit", "-q", "--allow-empty", "-m", "second");
      const before = remoteHead();
      const result = spawnSync(
        join(scripts, "git-push.sh"),
        ["origin", "HEAD"],
        {
          cwd: repo,
          env: { ...env(), CLAUDE_PUSH_BRANCH: "main" },
          encoding: "utf8",
        },
      );
      expect(result.status).toBe(0);
      expect(remoteHead()).toBe(before);
      expect(remoteBranch(SESSION_BRANCH)).toBe(git("rev-parse", "HEAD"));
    });

    describe("with the session's repository pinned", () => {
      // The wrappers the action installs, with the session's repository recorded.
      const pinnedScripts = (...names: string[]) => {
        const scripts = join(dir, "scripts");
        mkdirSync(scripts);
        for (const name of ["git-push.sh", "git-env.sh", ...names]) {
          copyFileSync(join(SCRIPTS, name), join(scripts, name));
        }
        writeFileSync(join(scripts, ".push-branch"), SESSION_BRANCH);
        writeFileSync(
          join(scripts, ".git-repo"),
          `${repo}/.git\n${repo}\n${testHome}\n`,
        );
        return scripts;
      };
      const pushFrom = (scripts: string, cwd: string) =>
        spawnSync(join(scripts, "git-push.sh"), ["origin", "HEAD"], {
          cwd,
          env: env(),
          encoding: "utf8",
        });
      const inDir =
        (cwd: string) =>
        (...args: string[]) => {
          const result = spawnSync("git", args, {
            cwd,
            env: env(),
            encoding: "utf8",
          });
          if (result.status !== 0) throw new Error(result.stderr);
          return result.stdout.trim();
        };

      test("pushes a commit made in a linked worktree", () => {
        const scripts = pinnedScripts();
        const worktree = join(dir, "worktree");
        git("worktree", "add", "-q", "-b", "side", worktree);
        const wt = inDir(worktree);
        wt("commit", "-q", "--allow-empty", "-m", "in the worktree");

        const result = pushFrom(scripts, worktree);

        expect(result.status).toBe(0);
        // Without this, git resolves HEAD in the session's own checkout, says
        // "Everything up-to-date" and leaves the commit unpushed.
        expect(remoteBranch(SESSION_BRANCH)).toBe(wt("rev-parse", "HEAD"));
        expect(remoteBranch(SESSION_BRANCH)).not.toBe(git("rev-parse", "HEAD"));
      });

      test("pushes what the commit wrapper committed, from a worktree", () => {
        const scripts = pinnedScripts("git-commit.sh");
        const worktree = join(dir, "worktree");
        git("worktree", "add", "-q", "-b", "side", worktree);
        // The commit wrapper works on the session's checkout wherever it is run.
        expect(
          spawnSync(
            join(scripts, "git-commit.sh"),
            ["--allow-empty", "-m", "from the wrapper"],
            { cwd: worktree, env: env(), encoding: "utf8" },
          ).status,
        ).toBe(0);

        const result = pushFrom(scripts, worktree);

        expect(result.status).toBe(0);
        expect(remoteBranch(SESSION_BRANCH)).toBe(git("rev-parse", "HEAD"));
      });

      test("pushes the session's commit from another repository", () => {
        const scripts = pinnedScripts();
        git("commit", "-q", "--allow-empty", "-m", "in the session");
        const other = join(dir, "other");
        mkdirSync(other);
        const its = inDir(other);
        its("init", "-q", "-b", "main");
        its("commit", "-q", "--allow-empty", "-m", "unrelated");

        const result = pushFrom(scripts, other);

        expect(result.status).toBe(0);
        expect(remoteBranch(SESSION_BRANCH)).toBe(git("rev-parse", "HEAD"));
      });

      test("leaves another branch's commits off the session's branch", () => {
        const scripts = pinnedScripts();
        // Another pull request's branch, sitting on top of this session's.
        git("checkout", "-q", "-b", "stacked");
        git("commit", "-q", "--allow-empty", "-m", "another branch's work");
        git("push", "-q", "origin", "stacked");
        git("checkout", "-q", SESSION_BRANCH);
        const worktree = join(dir, "worktree");
        git("worktree", "add", "-q", worktree, "stacked");
        const wt = inDir(worktree);

        const result = pushFrom(scripts, worktree);

        expect(result.status).toBe(0);
        // The session's own commit goes, as it did before worktrees were read.
        expect(remoteBranch(SESSION_BRANCH)).toBe(git("rev-parse", "HEAD"));
        // That branch's commits would otherwise join this session's pull request.
        expect(remoteBranch(SESSION_BRANCH)).not.toBe(wt("rev-parse", "HEAD"));
      });
    });

    describe("Git LFS uploads", () => {
      const BEFORE = "[lfs]\n\turl = https://lfs.example.com\n";
      const CHANGED = "[lfs]\n\turl = https://other.example.com\n";
      const lfsConfig = () => join(repo, ".lfsconfig");
      const add = () => {
        git("add", "-A");
        git("commit", "-qm", "lfs");
      };

      // Pushes with a hook in place of Git LFS's, and returns whether that would upload.
      const uploads = (recorded?: string) => {
        const scripts = join(dir, "scripts");
        mkdirSync(scripts);
        for (const name of ["git-push.sh", "git-env.sh"]) {
          copyFileSync(join(SCRIPTS, name), join(scripts, name));
        }
        writeFileSync(join(scripts, ".push-branch"), SESSION_BRANCH);
        const digest =
          recorded === undefined
            ? "none\n"
            : spawnSync("git", ["hash-object", "--stdin"], {
                cwd: repo,
                env: env(),
                encoding: "utf8",
                input: recorded,
              }).stdout;
        writeFileSync(join(scripts, ".lfs-config"), digest);
        writeFileSync(
          join(scripts, ".git-repo"),
          `${repo}/.git\n${repo}\n${dir}\n`,
        );
        const result = join(dir, "skip");
        writeFileSync(
          join(repo, ".git/hooks/pre-push"),
          `#!/bin/sh\necho "$GIT_LFS_SKIP_PUSH" > '${result}'\n`,
          { mode: 0o755 },
        );
        const { status } = spawnSync(
          join(scripts, "git-push.sh"),
          ["origin", "HEAD"],
          { cwd: repo, env: env(), encoding: "utf8" },
        );
        expect(status).toBe(0);
        expect(remoteBranch(SESSION_BRANCH)).toBe(git("rev-parse", "HEAD"));
        return readFileSync(result, "utf8") === "\n";
      };

      test("go on when .lfsconfig is the one from before the session", () => {
        writeFileSync(lfsConfig(), BEFORE);
        add();
        expect(uploads(BEFORE)).toBe(true);
      });

      test("go on when there is none", () => {
        expect(uploads()).toBe(true);
      });

      test("are skipped when the file on disk changed", () => {
        writeFileSync(lfsConfig(), CHANGED);
        expect(uploads()).toBe(false);
      });

      test("go on when an earlier step changed the file on disk", () => {
        writeFileSync(lfsConfig(), BEFORE);
        add();
        writeFileSync(lfsConfig(), CHANGED);
        expect(uploads(CHANGED)).toBe(true);
      });

      test("are skipped when the file is a link", () => {
        writeFileSync(join(dir, "outside"), BEFORE);
        symlinkSync(join(dir, "outside"), lfsConfig());
        expect(uploads(BEFORE)).toBe(false);
      });

      test("are skipped when only the committed file changed", () => {
        writeFileSync(lfsConfig(), CHANGED);
        add();
        rmSync(lfsConfig());
        expect(uploads(BEFORE)).toBe(false);
      });
    });

    const remoteBranch = (branch: string) =>
      spawnSync(
        "git",
        ["-C", remote, "rev-parse", "--verify", "-q", `refs/heads/${branch}`],
        { env: env(), encoding: "utf8" },
      ).stdout.trim();

    beforeEach(() => {
      git("checkout", "-q", "-b", SESSION_BRANCH);
      git("commit", "-q", "--allow-empty", "-m", "session work");
    });

    test.each(["HEAD", SESSION_BRANCH])(
      "pushes %p to the session branch",
      (ref) => {
        expect(push(ref).status).toBe(0);
        expect(remoteBranch(SESSION_BRANCH)).toBe(git("rev-parse", "HEAD"));
      },
    );

    test("pushes to main when main is the session branch", () => {
      git("checkout", "-q", "main");
      git("commit", "-q", "--allow-empty", "-m", "second");
      expect(push("main", "main").status).toBe(0);
      expect(remoteHead()).toBe(git("rev-parse", "HEAD"));
    });

    test("doesn't push local main moved onto the session's commit", () => {
      const before = remoteHead();
      git("update-ref", "refs/heads/main", git("rev-parse", "HEAD"));
      const result = push("main");
      expect(result.status).toBe(1);
      expect(result.stderr).toContain(`can only push to ${SESSION_BRANCH}`);
      expect(remoteHead()).toBe(before);
    });

    test("HEAD moved onto main still only updates the session branch", () => {
      const before = remoteHead();
      git("update-ref", "refs/heads/main", git("rev-parse", "HEAD"));
      git("symbolic-ref", "HEAD", "refs/heads/main");
      expect(push("HEAD").status).toBe(0);
      expect(remoteHead()).toBe(before);
      expect(remoteBranch(SESSION_BRANCH)).toBe(git("rev-parse", "HEAD"));
    });

    test.each([
      "main",
      "other",
      "refs/heads/main",
      `HEAD:refs/heads/main`,
      `${SESSION_BRANCH}:main`,
      "HEAD:main",
      ":main",
      `+${SESSION_BRANCH}`,
      "+HEAD",
      "+main",
      "+",
    ])("rejects %p", (ref) => {
      const before = remoteHead();
      const result = push(ref);
      expect(result.status).toBe(1);
      expect(result.stderr).toContain(`can only push to ${SESSION_BRANCH}`);
      expect(remoteHead()).toBe(before);
      expect(remoteBranch(SESSION_BRANCH)).toBe("");
    });

    test("rejects flags and other remotes", () => {
      expect(push("--force").stderr).toContain("flags are not allowed");
      expect(push("HEAD", SESSION_BRANCH, "other").stderr).toContain(
        "remote must be 'origin'",
      );
    });

    test.each([null, ""])(
      "refuses to push when no session branch is set: %p",
      (branch) => {
        const result = push("HEAD", branch);
        expect(result.status).toBe(1);
        expect(result.stderr).toContain("CLAUDE_PUSH_BRANCH is not set");
        expect(remoteBranch(SESSION_BRANCH)).toBe("");
      },
    );

    test("a non-fast-forward fails on the remote", () => {
      expect(push("HEAD").status).toBe(0);
      const before = remoteBranch(SESSION_BRANCH);
      git("commit", "-q", "--amend", "--allow-empty", "-m", "rewritten");
      expect(push("HEAD").status).not.toBe(0);
      expect(remoteBranch(SESSION_BRANCH)).toBe(before);
    });
  });
});
