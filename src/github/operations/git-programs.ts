import { execFileSync } from "child_process";
import { lstatSync, readlinkSync, realpathSync } from "fs";
import { homedir } from "os";
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from "path";

type ConfigEntry = { file?: string; key: string; value: string };

type Env = Record<string, string | undefined>;

const runGit = (
  args: string[],
  cwd = process.cwd(),
  env: Env = process.env,
): string | undefined => {
  try {
    return execFileSync("git", args, {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      env: { ...env },
      maxBuffer: Infinity,
    });
  } catch {
    return undefined;
  }
};

const revParse = (arg: string): string | undefined =>
  runGit(["rev-parse", arg])?.replace(/\r?\n$/, "") || undefined;

function listConfig(args: string[], root: string, env?: Env): ConfigEntry[] {
  const listing =
    runGit(["config", "--list", "--show-origin", "-z", ...args], root, env) ??
    "";
  // "<origin>" and "<key>\n<value>", each ended by a NUL. A key can be without a value.
  const fields = listing.split("\0");
  return Array.from({ length: Math.floor(fields.length / 2) }, (_, i) => {
    const origin = fields[i * 2]!;
    const [key = "", value = ""] = fields[i * 2 + 1]!.split(/\n(.*)/s);
    return {
      file: origin.startsWith("file:")
        ? resolve(root, origin.slice("file:".length))
        : undefined,
      key,
      value,
    };
  });
}

/** Every setting git reads here, in order, and the file that each one is in. */
export const listGitConfig = (env?: Env): ConfigEntry[] =>
  // Git names the repository's own config relative to this directory.
  listConfig(["--includes"], revParse("--show-toplevel") ?? process.cwd(), env);

/** As git expands a path in its config, such as ~/a or ~user/a. */
const expandPath = (path: string): string =>
  /^[~%]/.test(path)
    ? (runGit(["-c", `x.path=${path}`, "config", "--type=path", "x.path"])
        // It ends the output with a line break.
        ?.slice(0, -1) ??
      path.replace(/^~(?=\/|$)/, () => process.env.HOME || homedir()))
    : path;

/**
 * The files that git's config includes, whether or not they exist, hold a setting or
 * have a condition that applies now, and what they set.
 */
function includedConfig(entries: ConfigEntry[]): {
  files: string[];
  entries: ConfigEntry[];
} {
  const files = new Set<string>();
  const found: ConfigEntry[] = [];
  const follow = (from: ConfigEntry[]) => {
    for (const { file, key, value } of from) {
      if (!value || !/^include(if\..*)?\.path$/s.test(key)) continue;
      const path = resolve(file ? dirname(file) : ".", expandPath(value));
      if (files.has(path)) continue;
      files.add(path);
      const included = listConfig(["--file", path], process.cwd());
      found.push(...included);
      follow(included);
    }
  };
  follow(entries);
  return { files: [...files], entries: found };
}

export const includedConfigFiles = (entries: ConfigEntry[]): string[] =>
  includedConfig(entries).files;

// The programs that a .gitattributes can have git run on any file, and those that git
// runs by itself with core.hooksPath turned off. Git LFS ignores the case of its settings.
const PROGRAM =
  /^(filter\..*\.(clean|process|smudge)|diff\.external|diff\..*\.(command|textconv)|hook\..*\.command|lfs\.extension\..*\.(clean|smudge)|lfs\.customtransfer\..*\.path|merge\..*\.driver)$/is;

// These run nothing from the directory they are in, which is the repository's root, for
// any arguments. Git for Windows sets astextplain itself.
const SAFE_PROGRAM =
  /^(astextplain|cat|false|git-crypt|git-lfs|tr|true)(\.exe)?$/;
// These run only the file that they are given first.
const INTERPRETER =
  /^((ba|da|k|z)?sh|node(js)?|perl|python|ruby)[\d.]*(\.exe)?$/;
// These run code that their arguments or files in the directory they are in hold.
const RUNS_OTHER_CODE =
  /^([cf]i?sh|tcsh|pwsh|[gmn]?awk|g?sed|bunx?|bundle|busybox|cargo|deno|dotnet|env|eslint|expect|g?make|git|go|gradle|java|just|lua|mvn|npm|npx|php|pipenv|pnpm|pnpx|poetry|prettier|pypy|rake|Rscript|sudo|task|tclsh|ts-node|tsx|uvx?|xargs|yarn)[\d.]*(\.exe|\.cmd)?$/;

const isInside = (path: string, parent: string): boolean => {
  const inParent = relative(parent, path);
  return (
    inParent !== ".." &&
    !inParent.startsWith(`..${sep}`) &&
    !isAbsolute(inParent)
  );
};

/** Follows links, also where what they lead to doesn't exist. */
function realPath(path: string, depth = 0): string {
  try {
    return realpathSync(path);
  } catch {
    const parent = dirname(path);
    if (parent === path) return path;
    const place = join(realPath(parent, depth), basename(path));
    try {
      const target = resolve(dirname(place), readlinkSync(place));
      return depth < 40 ? realPath(target, depth + 1) : place;
    } catch {
      return place;
    }
  }
}

function isOnDisk(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}

/** The places in the checkout, relative to its root, that a path is or leads to. */
type Locate = (path: string) => string[];

function checkoutLocator(root: string): Locate {
  const workspace = process.env.GITHUB_WORKSPACE || root;
  const roots = [
    resolve(root),
    realPath(root),
    // It can have another name than the one that git gives.
    ...(realPath(workspace) === realPath(root) ? [resolve(workspace)] : []),
  ];
  // A pull request can't change these.
  const gitDirs = ["--absolute-git-dir", "--git-common-dir"].flatMap((arg) => {
    const gitDir = revParse(arg);
    return gitDir ? [resolve(gitDir), realPath(resolve(gitDir))] : [];
  });
  return (path) =>
    // The pull request can replace a link, and add what isn't there yet.
    [path, join(realPath(dirname(path)), basename(path)), realPath(path)]
      .filter((place) => !gitDirs.some((gitDir) => isInside(place, gitDir)))
      .flatMap((place) =>
        roots
          .filter((parent) => isInside(place, parent))
          .map((parent) => relative(parent, place)),
      );
}

/** The words of each command in a pipeline, or undefined if there is anything else. */
function parsePipeline(command: string): string[][] | undefined {
  let isKnown = true;
  const expand = (text: string, allowed: RegExp): string =>
    text.replace(/\$(?:(\w+)|\{(\w+)\})/g, (_, name, braced) => {
      const value = process.env[name ?? braced]?.replaceAll("\\", "/") ?? "";
      // Git and the shell set these themselves.
      isKnown &&=
        allowed.test(value) && !/^(GIT_.*|OLDPWD|PWD)$/.test(name ?? braced);
      return value;
    });

  const variable = String.raw`\$\w+|\$\{\w+\}`;
  const piece = new RegExp(
    // Git quotes the file names that it puts in place of %f, so other quotes undo that.
    String.raw`'([^'%\n]*)'|"((?:[^"$%\`\\\n]|${variable})*)"|((?:[\w./%:=@+,-]|${variable})+)|(~(?=/))|([ \t]+)|(\|)(?![|&])`,
    "y",
  );
  const commands: string[][] = [[]];
  let word: string | undefined;
  const endWord = () => {
    if (word !== undefined) commands.at(-1)!.push(word);
    word = undefined;
  };
  while (piece.lastIndex < command.length) {
    const match = piece.exec(command);
    if (!match) return undefined;
    const [, single, double, bare, home, space, pipe] = match;
    if (space !== undefined) endWord();
    else if (pipe !== undefined) {
      endWord();
      commands.push([]);
    } else {
      // The shell expands it only there.
      if (home && word !== undefined) return undefined;
      word =
        (word ?? "") +
        (single ??
          (double !== undefined
            ? expand(double, /^[\w./: -]+$/)
            : home
              ? process.env.HOME || homedir()
              : expand(bare!, /^[\w./:-]+$/)));
    }
  }
  endWord();
  return isKnown ? commands : undefined;
}

/**
 * Whether a command surely runs nothing from the checkout. Git runs it through sh, in
 * the repository's root. Only simple commands pass, because there are too many ways to
 * run something to list those that don't.
 */
function isSafe(command: string, locate: Locate): boolean {
  if (command === "") return true;
  // Git for Windows runs commands in a shell that has /c/ for C:/.
  const toNative = (word: string): string =>
    sep === "\\" ? word.replace(/^\/([a-z])(?:\/|$)/i, "$1:/") : word;
  const isOutside = (word = ""): boolean => {
    const path = toNative(word);
    // ".." goes up from where a link leads.
    return (
      isAbsolute(path) &&
      !path.split("/").includes("..") &&
      locate(resolve(path)).length === 0
    );
  };
  // Any other word could name a file in the repository's root, also as an option's value
  // or right after its letter. A colon after one letter is a Windows drive's. What has a
  // space or a semicolon could be a command.
  const namesNoFileInside = (arg: string): boolean =>
    /^[\w./:=%@+,-]*$/.test(arg) &&
    arg.split(/[=,]|(?<!(?:^|[=,])[a-z]):/i).every(
      (part, index) =>
        /^(%\w|-?\d*)$/.test(part) ||
        (index === 0 && /^-(-[\w-]*|\w?(%\w|\d*))$/.test(part)) ||
        // A directory above the checkout has the pull request's files in it too.
        (isOutside(part) &&
          !isInside(
            realPath(process.cwd()),
            realPath(resolve(toNative(part))),
          )),
    );

  return !!parsePipeline(command)?.every(([program = "", ...args]) => {
    const name = basename(program);
    const isInPath = program === name;
    if (!isInPath && !isOutside(program)) return false;
    if (SAFE_PROGRAM.test(name)) return true;
    // As in "python3 /opt/filter.py"
    if (INTERPRETER.test(name)) {
      const [script, ...rest] = args;
      return isOutside(script) && rest.every(namesNoFileInside);
    }
    return (
      !isInPath &&
      ![program, ...args].some(
        (word) =>
          RUNS_OTHER_CODE.test(basename(word)) ||
          (word !== program && INTERPRETER.test(basename(word))),
      ) &&
      args.every(namesNoFileInside)
    );
  });
}

/**
 * Whether the shell would run the same program as Git LFS, which doesn't expand its own
 * settings: to it, ~/a is a file in the checkout. It takes all of a path as one name,
 * and splits other commands at each single space.
 */
const isSameWithoutShell = ({ key, value }: ConfigEntry): boolean =>
  !/^lfs\./i.test(key) ||
  !(/\.path$/i.test(key) ? /[\s~$"'|]/ : /[~$"'|]|[^\S ]|^ | $| {2}/).test(
    value,
  );

/**
 * For a pull request whose author doesn't have write access, both before its head is
 * checked out and after: throws if git's config could have git run programs from the
 * checkout, which the pull request could replace. A checkout alone runs the filters that
 * .gitattributes names, and it's the pull request's .gitattributes.
 *
 * Call disableGitPrograms first, because this runs git.
 */
export function refuseGitProgramsInCheckout(): void {
  const root = revParse("--show-toplevel");
  if (!root) return;
  const locate = checkoutLocator(root);
  // The git wrappers ignore the environment, so what it overrides can count too.
  const wrapperEnv = Object.fromEntries(
    Object.entries(process.env).filter(
      ([name]) => !/^(GIT_.*|XDG_CONFIG_HOME)$/.test(name),
    ),
  );
  const views = [listGitConfig(), listGitConfig(wrapperEnv)];
  const included = includedConfig(views.flat());
  const activeFiles = new Set(
    views.flat().flatMap(({ file }) => (file ? [file] : [])),
  );

  // One that an earlier step made there isn't the pull request's, until that tracks it,
  // or tracks a link or submodule above it.
  const isFromCheckout = (file: string) =>
    locate(file).some((place) => {
      if (!isOnDisk(join(root, place))) return true;
      const parts = place.split(sep);
      const paths = parts.map((_, i) => parts.slice(0, i + 1).join("/"));
      // File systems can ignore case, and how a character is encoded.
      const fold = (path: string) => path.normalize("NFKC").toLowerCase();
      const folded = paths.map(fold);
      const tracked = runGit(["ls-files", "-z"], root);
      return (
        tracked === undefined ||
        tracked.split("\0").some((path) => folded.includes(fold(path)))
      );
    });
  if ([...activeFiles, ...included.files].some(isFromCheckout)) {
    throw new Error(
      "Git's config in this job includes a file from the checkout, which a pull request from an author without write access could change to run its own programs. Keep the file outside the checkout, or don't include it in this job. See docs/security.md in anthropics/claude-code-action.",
    );
  }

  // The last value counts, and an empty one turns a program off. A file that isn't in
  // use now can be later, such as on the pull request's branch.
  const lastValues = (entries: ConfigEntry[]): ConfigEntry[] => [
    ...new Map(entries.map((entry) => [entry.key, entry])).values(),
  ];
  const settings = [
    ...views.flatMap(lastValues),
    ...included.entries.filter(({ file }) => !activeFiles.has(file ?? "")),
  ];
  const ownPrograms = settings.filter(({ key }) => PROGRAM.test(key));
  const programs = ownPrograms.flatMap(({ key, value }): ConfigEntry[] => {
    // Git LFS has the shell run a custom transfer's path with its args.
    const argsKey = key.replace(/\.path$/i, ".args").toLowerCase();
    const args = settings.filter(
      (setting) =>
        value !== "" &&
        argsKey !== key.toLowerCase() &&
        setting.key.toLowerCase() === argsKey,
    );
    return args.length === 0
      ? [{ key, value }]
      : args.map((arg) => ({
          key: `${key} with ${arg.key}`,
          value: `${value} ${arg.value}`,
        }));
  });
  // It's the same as diff.external.
  const key = "GIT_EXTERNAL_DIFF";
  programs.push({ key, value: process.env[key] ?? "" });
  const unsafe = new Set(
    [
      ...ownPrograms.filter((entry) => !isSameWithoutShell(entry)),
      ...programs.filter(({ value }) => !isSafe(value, locate)),
    ].map(({ key }) => key),
  );
  if (unsafe.size > 0) {
    throw new Error(
      `Git's config in this job could run programs from the checkout (${[...unsafe].join(", ")}), which a pull request from an author without write access could replace. Set each of these to the full path of a program outside the checkout, such as a script in RUNNER_TEMP, without arguments that could name a file, or unset it in this job. See docs/security.md in anthropics/claude-code-action.`,
    );
  }
}
