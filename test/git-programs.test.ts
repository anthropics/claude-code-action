import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execFileSync } from "child_process";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "fs";
import { tmpdir } from "os";
import { dirname, join } from "path";
import { refuseGitProgramsInCheckout } from "../src/github/operations/git-programs";

const KEYS = [
  "HOME",
  "GIT_CONFIG_GLOBAL",
  "GIT_CONFIG_NOSYSTEM",
  "GIT_CONFIG_COUNT",
  "GIT_CONFIG_KEY_0",
  "GIT_CONFIG_VALUE_0",
  "GIT_EXTERNAL_DIFF",
  "GITHUB_WORKSPACE",
  "RUNNER_TEMP",
  "XDG_CONFIG_HOME",
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_INDEX_FILE",
  "GIT_COMMON_DIR",
  "GIT_PREFIX",
];

const git = (...args: string[]) =>
  execFileSync("git", args, { encoding: "utf8", env: { ...process.env } });

describe("refuseGitProgramsInCheckout", () => {
  let dir: string;
  let repo: string;
  let cwd: string;
  let saved: Record<string, string | undefined>;

  const write = (path: string, content = "") => {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, content);
  };

  beforeEach(() => {
    saved = Object.fromEntries(KEYS.map((key) => [key, process.env[key]]));
    KEYS.forEach((key) => delete process.env[key]);
    process.env.GIT_CONFIG_NOSYSTEM = "1";
    cwd = process.cwd();
    dir = realpathSync(mkdtempSync(join(tmpdir(), "git-programs-")));
    repo = join(dir, "repo");
    process.env.HOME = join(dir, "home");
    process.env.GITHUB_WORKSPACE = repo;
    process.env.RUNNER_TEMP = join(dir, "temp");
    mkdirSync(process.env.HOME);
    git("init", "-q", repo);
    process.chdir(repo);
    write("scripts/filter");
    write(join(dir, "temp/filter"));
  });

  afterEach(() => {
    process.chdir(cwd);
    rmSync(dir, { recursive: true, force: true });
    for (const key of KEYS) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  });

  // "@" stands for the directory above the checkout.
  const smudgeWith = (command: string) =>
    git("config", "filter.x.smudge", command.replaceAll("@", dir));

  test.each([
    "./scripts/filter",
    "scripts/filter %f",
    "./scripts/not-there-yet",
    "ci/not-there-yet",
    "../repo/scripts/filter",
    "@/repo/scripts/filter",
    "@/temp/../repo/scripts/filter",
    "@/temp/../temp/filter",
    '@/temp/filter "%f"',
    "@/temp/filter '%f'",
    "git-lfs smudge -- '%f'",
    "'@/repo/with space/filter'",
    '"$GITHUB_WORKSPACE"/scripts/filter',
    "${GITHUB_WORKSPACE}/scripts/filter",
    "$PWD/scripts/filter",
    "$UNKNOWN/scripts/filter",
    "$(git rev-parse --show-toplevel)/scripts/filter",
    "`git rev-parse --show-toplevel`/scripts/filter",
    'sed "s/REV/$(./scripts/filter)/"',
    "cat | ./scripts/filter",
    "cat && ./scripts/filter",
    "cat; ./scripts/filter",
    "cat & ./scripts/filter",
    "cat || ./scripts/filter",
    "cat |",
    "cat\n./scripts/filter",
    "cat <(./scripts/filter)",
    "X=1 ./scripts/filter",
    "sh -c 'exec scripts/filter'",
    'sh -c "exec \\"./scripts/filter\\""',
    "with\\ space/filter",
    "/bin/sh ./scripts/filter",
    "/usr/bin/env scripts/filter",
    "/usr/bin/env FOO=1 /opt/filter",
    "python3 filter.py",
    "/usr/bin/python3 -m nbstripout",
    "python3 -mjson.tool",
    "python3 -I -m nbstripout",
    "/usr/bin/node -r./scripts/filter /opt/x.js",
    "/usr/bin/node /opt/x.js --plugin=./scripts/filter",
    "/opt/filter --config=@/repo/filter.yml",
    "/opt/filter /etc/a:@/repo/filter.yml",
    "/opt/filter --config=filter.yml",
    "/opt/filter --config=~/filter.yml",
    "/opt/filter --config=filter",
    "/opt/filter --config filter",
    "/opt/filter -cfilter",
    "/opt/filter --config=/etc/a,filter",
    "/opt/filter --config=--filter",
    "/opt/filter --plugins=@",
    "/usr/bin/flock /tmp/lock -c '/bin/sh scripts/filter'",
    "bash /opt/filter.sh filter",
    "/usr/bin/python3 /opt/filter.py -cfilter",
    "sed '1e ./scripts/filter'",
    "/usr/bin/sed -f /opt/filter.sed",
    "/usr/bin/awk '/REV/{system(\"./scripts/filter\")} 1'",
    "/usr/bin/nodejs filter.js",
    "/usr/bin/php8.3 filter",
    "/usr/bin/lua5.4 filter",
    "/bin/ash filter",
    "bun /opt/filter.ts",
    "'~/bin/filter'",
    '"~/bin/filter" %f',
    "'$RUNNER_TEMP/filter'",
    "/opt/fil~/ter",
    "make -s filter",
    "/usr/bin/make -s filter",
    "npx --yes some-filter@1.0.0",
    "unknown-filter",
    "/usr/bin/env /usr/bin/python3 -m nbstripout",
    "/usr/bin/timeout 5 python3 -m nbstripout",
  ])("refuses %j", (command) => {
    smudgeWith(command);
    expect(refuseGitProgramsInCheckout).toThrow("(filter.x.smudge)");
  });

  test.each([
    "",
    "cat",
    "true",
    "git-lfs smudge -- %f",
    "git-lfs filter-process --skip",
    '"git-crypt" smudge --key-name=other',
    '"/usr/local/bin/git-crypt" clean',
    "astextplain",
    "cat | tr 'a-z' n-za-m",
    '"$RUNNER_TEMP"/filter',
    "${RUNNER_TEMP}/filter %f",
    "'@/temp/other filter' --size=-3 -n5 -q -L%f %f",
    "/opt/filter --paths=/etc/a:/etc/b -- %f",
    "~/bin/filter",
    "/opt/filter.sh %f",
    "/opt/python-filter.py",
    "$HOME/bin/filter --config=/etc/filter.yml",
    "bash /opt/filter.sh --clean %f",
    "/usr/bin/python3 @/temp/filter --width 3",
    "@/repo/.git/filter",
  ])("allows %j", (command) => {
    smudgeWith(command);
    expect(refuseGitProgramsInCheckout).not.toThrow();
  });

  test.each([
    "filter.a.b.clean",
    "filter.x.process",
    "diff.external",
    "diff.x.command",
    "hook.x.command",
    "lfs.customtransfer.x.path",
    "lfs.extension.x.clean",
    "diff.x.textconv",
    "merge.x.driver",
  ])("checks %s", (key) => {
    git("config", "--global", key, "./scripts/filter");
    expect(refuseGitProgramsInCheckout).toThrow(`(${key})`);
  });

  test.each([
    ["/usr/bin/timeout", "30 ./scripts/filter", true],
    ["/usr/bin/timeout", "30 scripts/filter", true],
    ["/opt/agent", "; ./scripts/filter", true],
    ["/opt/agent", "--stdio /srv/lfs", false],
    ["/usr/bin/python3", "/opt/agent.py", false],
    ["", "--stdio ./scripts", false],
  ])("checks %s with the arguments %j", (path, args, isRefused) => {
    git("config", "--global", "lfs.customtransfer.x.path", path);
    git("config", "lfs.customtransfer.X.args", args);
    const run = expect(refuseGitProgramsInCheckout);
    if (isRefused)
      run.toThrow("(lfs.customtransfer.x.path with lfs.customtransfer.X.args)");
    else run.not.toThrow();
  });

  test.each([
    ["lfs.extension.x.clean", "~/bin/filter %f"],
    ["lfs.extension.x.smudge", '"$RUNNER_TEMP"/filter'],
    ["lfs.extension.x.clean", "cat\t/opt/filter"],
    ["lfs.extension.x.clean", "python3  /opt/filter.py"],
    ["lfs.customtransfer.x.path", "$RUNNER_TEMP/filter"],
    ["lfs.customtransfer.x.path", "cat ./scripts/filter"],
  ])("refuses %s as %j, which Git LFS doesn't expand", (key, value) => {
    git("config", key, value);
    expect(refuseGitProgramsInCheckout).toThrow(`(${key})`);
  });

  test("allows Git LFS's programs outside the checkout", () => {
    git("config", "lfs.extension.x.clean", "/opt/filter.sh %f");
    git("config", "lfs.customtransfer.x.path", "/opt/agent");
    expect(refuseGitProgramsInCheckout).not.toThrow();
  });

  test("checks Git LFS's settings in any case", () => {
    git("config", "lfs.Extension.x.clean", "./scripts/filter");
    expect(refuseGitProgramsInCheckout).toThrow("(lfs.Extension.x.clean)");
  });

  test("leaves settings alone that .gitattributes can't choose", () => {
    git("config", "alias.x", "!./scripts/filter");
    git("config", "filter.x.required", "true");
    expect(refuseGitProgramsInCheckout).not.toThrow();
  });

  test("goes by the last value", () => {
    git("config", "--global", "filter.x.clean", "./scripts/filter");
    git("config", "filter.x.clean", "");
    expect(refuseGitProgramsInCheckout).not.toThrow();
  });

  test("checks settings in the environment", () => {
    process.env.GIT_CONFIG_COUNT = "1";
    process.env.GIT_CONFIG_KEY_0 = "filter.x.clean";
    process.env.GIT_CONFIG_VALUE_0 = "./scripts/filter";
    expect(refuseGitProgramsInCheckout).toThrow("(filter.x.clean)");
  });

  test("checks GIT_EXTERNAL_DIFF", () => {
    process.env.GIT_EXTERNAL_DIFF = "./scripts/filter";
    expect(refuseGitProgramsInCheckout).toThrow("(GIT_EXTERNAL_DIFF)");
  });

  test("checks what the environment overrides, for the git wrappers", () => {
    git("config", "--global", "filter.x.clean", "./scripts/filter");
    process.env.GIT_CONFIG_COUNT = "1";
    process.env.GIT_CONFIG_KEY_0 = "filter.x.clean";
    process.env.GIT_CONFIG_VALUE_0 = "cat";
    expect(refuseGitProgramsInCheckout).toThrow("(filter.x.clean)");
  });

  test("follows links into the checkout", () => {
    symlinkSync(join(repo, "scripts"), join(dir, "link"));
    git("config", "filter.x.clean", join(dir, "link", "filter"));
    expect(refuseGitProgramsInCheckout).toThrow("(filter.x.clean)");
  });

  test.each(["tools/filter", "./tools/filter"])(
    "refuses %s through a link out of the checkout, which can be replaced",
    (command) => {
      symlinkSync(join(dir, "temp"), "tools");
      git("config", "filter.x.clean", command);
      expect(refuseGitProgramsInCheckout).toThrow("(filter.x.clean)");
      git("config", "filter.x.clean", join(repo, command));
      expect(refuseGitProgramsInCheckout).toThrow("(filter.x.clean)");
    },
  );

  test("knows the checkout by the workspace's other name", () => {
    symlinkSync(repo, join(dir, "workspace"));
    process.env.GITHUB_WORKSPACE = join(dir, "workspace");
    git("config", "filter.x.clean", "$GITHUB_WORKSPACE/new/filter");
    expect(refuseGitProgramsInCheckout).toThrow("(filter.x.clean)");
  });

  test("follows links above a directory that doesn't exist yet", () => {
    symlinkSync(repo, join(dir, "link"));
    git("config", "filter.x.clean", join(dir, "link", "new", "filter"));
    expect(refuseGitProgramsInCheckout).toThrow("(filter.x.clean)");
  });

  test("follows a link to what doesn't exist yet", () => {
    symlinkSync(join(repo, "build", "filter"), join(dir, "link"));
    git("config", "filter.x.clean", join(dir, "link"));
    expect(refuseGitProgramsInCheckout).toThrow("(filter.x.clean)");
  });

  test("stops at links that lead to each other", () => {
    symlinkSync(join(dir, "b"), join(dir, "a"));
    symlinkSync(join(dir, "a"), join(dir, "b"));
    git("config", "filter.x.clean", join(dir, "a"));
    expect(refuseGitProgramsInCheckout).not.toThrow();
  });

  test("checks programs in a config file that isn't in use yet", () => {
    const later = join(dir, "temp/later.config");
    write(later, '[filter "x"]\n\tclean = ./scripts/filter\n');
    git("config", "includeIf.onbranch:later.path", later);
    expect(refuseGitProgramsInCheckout).toThrow("(filter.x.clean)");
  });

  test("allows a program beside a checkout in a subdirectory of the workspace", () => {
    process.env.GITHUB_WORKSPACE = dir;
    git("config", "filter.x.clean", "$GITHUB_WORKSPACE/temp/filter");
    expect(refuseGitProgramsInCheckout).not.toThrow();
  });

  test("works from a subdirectory, where git still runs programs in the root", () => {
    git("config", "filter.x.clean", "scripts/filter");
    process.chdir("scripts");
    expect(refuseGitProgramsInCheckout).toThrow("(filter.x.clean)");
  });

  test.each([
    ["is tracked", true],
    ["doesn't exist yet", false],
  ])("refuses an included config file in the checkout that %s", (_, exists) => {
    if (exists) {
      write(".gitconfig", "[core]\n\tabbrev = 12\n");
      git("add", ".gitconfig");
    }
    git("config", "include.path", "../.gitconfig");
    expect(refuseGitProgramsInCheckout).toThrow("includes a file");
  });

  test("refuses an included config file below a file", () => {
    git("config", "include.path", "../scripts/filter/config");
    expect(refuseGitProgramsInCheckout).toThrow("includes a file");
  });

  test("refuses a tracked link to a config file elsewhere", () => {
    write(join(dir, "temp/config"), "[core]\n\tabbrev = 12\n");
    symlinkSync(join(dir, "temp/config"), ".gitconfig");
    git("add", ".gitconfig");
    git("config", "include.path", "../.gitconfig");
    expect(refuseGitProgramsInCheckout).toThrow("includes a file");
  });

  test("refuses a config file through a tracked link to a directory", () => {
    write(join(dir, "temp/config"), "[core]\n\tabbrev = 12\n");
    symlinkSync(join(dir, "temp"), "conf");
    git("add", "conf");
    git("config", "include.path", "../conf/config");
    expect(refuseGitProgramsInCheckout).toThrow("includes a file");
  });

  test("refuses a config file that is tracked in another case", () => {
    write(".home/.gitconfig", "[core]\n\tabbrev = 12\n");
    process.env.HOME = join(repo, ".home");
    const oid = git("hash-object", "-w", ".home/.gitconfig").trim();
    git(
      "update-index",
      "--add",
      "--cacheinfo",
      `100644,${oid},.HOME/.gitconfig`,
    );
    expect(refuseGitProgramsInCheckout).toThrow("includes a file");
  });

  test("refuses a config file in a submodule", () => {
    write("sub/.gitconfig", "[core]\n\tabbrev = 12\n");
    git("config", "include.path", "../sub/.gitconfig");
    expect(refuseGitProgramsInCheckout).not.toThrow();
    git("update-index", "--add", "--cacheinfo", `160000,${"1".repeat(40)},sub`);
    expect(refuseGitProgramsInCheckout).toThrow("includes a file");
  });

  test("allows a config file that an earlier step made in the checkout", () => {
    write(".home/.gitconfig", "[core]\n\tabbrev = 12\n");
    process.env.HOME = join(repo, ".home");
    expect(refuseGitProgramsInCheckout).not.toThrow();
    git("add", ".home");
    expect(refuseGitProgramsInCheckout).toThrow("includes a file");
  });

  test("allows an included config file elsewhere, and in .git", () => {
    write(join(dir, "temp/credentials.config"), "[core]\n\tabbrev = 12\n");
    git(
      "config",
      "--add",
      "include.path",
      join(dir, "temp/credentials.config"),
    );
    git("config", "--add", "include.path", "more.config");
    git("config", "includeIf.gitdir:/nowhere/.path", "~/other.config");
    expect(refuseGitProgramsInCheckout).not.toThrow();
  });

  test("does nothing outside a repository", () => {
    git("config", "--global", "filter.x.clean", "./scripts/filter");
    process.chdir(dir);
    expect(refuseGitProgramsInCheckout).not.toThrow();
  });
});
