import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { execFileSync } from "child_process";
import { mkdirSync, mkdtempSync, rmSync, statSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import {
  configureGitAuth,
  replaceCheckoutCredentials,
  restoreOriginUrl,
} from "../src/github/operations/git-config";
import { GITHUB_SERVER_URL } from "../src/github/api/config";
import { createMockAutomationContext } from "./mockContext";

// Derive host-specific expectations from GITHUB_SERVER_URL so the suite passes
// on GHES runners (where Actions exports that variable) as well as github.com.
const SERVER = new URL(GITHUB_SERVER_URL);
const NOREPLY_DOMAIN =
  SERVER.hostname === "github.com"
    ? "users.noreply.github.com"
    : `users.noreply.${SERVER.hostname}`;
const EXTRAHEADER_KEY = `http.${GITHUB_SERVER_URL}/.extraheader`;
const HELPER_KEY = `credential.https://${SERVER.host}.helper`;

// git exports these into hooks (e.g. a pre-commit hook running the test
// suite); if inherited they would point every git command below at the
// enclosing repository instead of the temp repo.
const GIT_ENV_OVERRIDES = [
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_INDEX_FILE",
  "GIT_COMMON_DIR",
  "GIT_PREFIX",
] as const;

// Pass an explicit env copy: unlike bun's `$`, execFileSync does not pick up
// deletions from process.env, so the GIT_* overrides removed in beforeEach
// would otherwise still reach the child process.
function runGit(args: string[], cwd?: string): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: "pipe",
    env: { ...process.env },
  }).trim();
}

function gitConfigGetAll(key: string): string {
  try {
    return runGit(["config", "--local", "--get-all", key]);
  } catch {
    return "";
  }
}

function remoteUrl(): string {
  return runGit(["remote", "get-url", "origin"]);
}

describe("git-config", () => {
  let originalCwd: string;
  let tempDir: string;
  let repoDir: string;
  let originalActionPath: string | undefined;
  let originalNonWriteUsers: string | undefined;
  let originalGhToken: string | undefined;
  let originalGitEnv: Record<string, string | undefined>;
  let consoleLogSpy: any;

  beforeEach(() => {
    originalCwd = process.cwd();
    originalActionPath = process.env.GITHUB_ACTION_PATH;
    originalNonWriteUsers = process.env.ALLOWED_NON_WRITE_USERS;
    originalGhToken = process.env.GH_TOKEN;
    delete process.env.ALLOWED_NON_WRITE_USERS;
    originalGitEnv = {};
    for (const name of GIT_ENV_OVERRIDES) {
      originalGitEnv[name] = process.env[name];
      delete process.env[name];
    }

    tempDir = mkdtempSync(join(tmpdir(), "git-config-test-"));
    repoDir = join(tempDir, "repo");
    runGit(["init", repoDir]);
    process.env.GITHUB_ACTION_PATH = tempDir;
    process.chdir(repoDir);

    git(["remote", "add", "origin", `https://${SERVER.host}/test/repo.git`]);
    // Mimic the credential actions/checkout persists in the local config
    git([
      "config",
      "--local",
      "--add",
      EXTRAHEADER_KEY,
      "AUTHORIZATION: basic one",
    ]);
    git([
      "config",
      "--local",
      "--add",
      EXTRAHEADER_KEY,
      "AUTHORIZATION: basic two",
    ]);
    git(["config", "--local", "user.name", "pre-existing"]);

    consoleLogSpy = spyOn(console, "log").mockImplementation(() => {});
  });

  afterEach(() => {
    restoreOriginUrl();
    process.chdir(originalCwd);
    rmSync(tempDir, { recursive: true, force: true });
    consoleLogSpy?.mockRestore();
    restoreEnv("GITHUB_ACTION_PATH", originalActionPath);
    restoreEnv("ALLOWED_NON_WRITE_USERS", originalNonWriteUsers);
    restoreEnv("GH_TOKEN", originalGhToken);
    for (const name of GIT_ENV_OVERRIDES) {
      restoreEnv(name, originalGitEnv[name]);
    }
  });

  describe("replaceCheckoutCredentials", () => {
    test("removes the checkout extraheader and sets a token remote URL", async () => {
      expect(gitConfigGetAll(EXTRAHEADER_KEY)).toContain("AUTHORIZATION");

      await replaceCheckoutCredentials(
        "test-token",
        createMockAutomationContext(),
      );

      expect(gitConfigGetAll(EXTRAHEADER_KEY)).toBe("");
      expect(remoteUrl()).toBe(
        `https://x-access-token:test-token@${SERVER.host}/test-owner/test-repo.git`,
      );
      // Only the credential is touched — the git identity is left alone
      expect(gitConfigGetAll("user.name")).toBe("pre-existing");
    });

    test("uses a credential helper when non-write users are allowed", async () => {
      process.env.ALLOWED_NON_WRITE_USERS = "someone";

      await replaceCheckoutCredentials(
        "helper-token",
        createMockAutomationContext(),
      );

      expect(gitConfigGetAll(EXTRAHEADER_KEY)).toBe("");
      expect(remoteUrl()).toBe(
        `https://x-access-token@${SERVER.host}/test-owner/test-repo.git`,
      );
      const helperPath = join(tempDir, ".git-credential-gh-token");
      expect(gitConfigGetAll(HELPER_KEY)).toBe(`!'${helperPath}'`);
      expect(statSync(helperPath).mode & 0o777).toBe(0o700);
      expect(process.env.GH_TOKEN).toBe("helper-token");
    });

    describe("credential helper answers", () => {
      const fill = (host: string, token: string) =>
        execFileSync("git", ["credential", "fill"], {
          cwd: repoDir,
          encoding: "utf8",
          input: `protocol=https\nhost=${host}\n\n`,
          env: {
            ...process.env,
            GH_TOKEN: token,
            GIT_CONFIG_GLOBAL: "/dev/null",
            GIT_CONFIG_NOSYSTEM: "1",
            GIT_ASKPASS: "echo",
            GIT_TERMINAL_PROMPT: "0",
          },
        });

      beforeEach(() => {
        process.env.ALLOWED_NON_WRITE_USERS = "someone";
      });

      test("gives the token to this server", async () => {
        await replaceCheckoutCredentials(
          "helper-token",
          createMockAutomationContext(),
        );
        expect(fill(SERVER.host, "helper-token")).toContain(
          "password=helper-token",
        );
      });

      test("gives the token to no other host", async () => {
        await replaceCheckoutCredentials(
          "helper-token",
          createMockAutomationContext(),
        );
        expect(fill("other.example.com", "helper-token")).not.toContain(
          "helper-token",
        );
      });

      test("leaves it to other credentials when there is no token", async () => {
        await replaceCheckoutCredentials(
          "helper-token",
          createMockAutomationContext(),
        );
        // GIT_ASKPASS is `echo`, which prints its prompt, so a password that
        // isn't empty came from the next credential source.
        expect(fill(SERVER.host, "")).toMatch(/password=.+/);
      });

      test("runs from a path with a space", async () => {
        const spaced = join(tempDir, "action dir");
        mkdirSync(spaced);
        process.env.GITHUB_ACTION_PATH = spaced;
        await replaceCheckoutCredentials(
          "helper-token",
          createMockAutomationContext(),
        );
        expect(fill(SERVER.host, "helper-token")).toContain(
          "password=helper-token",
        );
      });
    });

    test("uses a credential helper when bots are allowed", async () => {
      const context = createMockAutomationContext({
        inputs: {
          ...createMockAutomationContext().inputs,
          allowedBots: "sentry-io[bot]",
        },
      } as any);

      await replaceCheckoutCredentials("bot-token", context);

      expect(remoteUrl()).toBe(
        `https://x-access-token@${SERVER.host}/test-owner/test-repo.git`,
      );
      expect(gitConfigGetAll(HELPER_KEY)).toBe(
        `!'${join(tempDir, ".git-credential-gh-token")}'`,
      );
      expect(process.env.GH_TOKEN).toBe("bot-token");
    });

    test("succeeds when there is no checkout extraheader to remove", async () => {
      git(["config", "--local", "--unset-all", EXTRAHEADER_KEY]);

      await expect(
        replaceCheckoutCredentials("test-token", createMockAutomationContext()),
      ).resolves.toBeUndefined();

      expect(remoteUrl()).toContain("x-access-token:test-token@");
    });
  });

  describe("configureGitAuth", () => {
    test("configures the git user and replaces the checkout credential", async () => {
      await configureGitAuth("test-token", createMockAutomationContext(), {
        login: "claude[bot]",
        id: 42,
      });

      expect(gitConfigGetAll("user.name")).toBe("claude[bot]");
      expect(gitConfigGetAll("user.email")).toBe(
        `42+claude[bot]@${NOREPLY_DOMAIN}`,
      );
      expect(gitConfigGetAll(EXTRAHEADER_KEY)).toBe("");
      expect(remoteUrl()).toBe(
        `https://x-access-token:test-token@${SERVER.host}/test-owner/test-repo.git`,
      );
    });
  });

  describe("restoreOriginUrl (#2158)", () => {
    test("restores the exact pre-action origin URL without .git suffix after token rewrite", async () => {
      const checkoutUrl = `https://${SERVER.host}/test-owner/test-repo`;
      git(["remote", "set-url", "origin", checkoutUrl]);

      await replaceCheckoutCredentials(
        "test-token",
        createMockAutomationContext(),
      );
      expect(remoteUrl()).toBe(
        `https://x-access-token:test-token@${SERVER.host}/test-owner/test-repo.git`,
      );

      restoreOriginUrl();
      expect(gitConfigGetAll("remote.origin.url")).toBe(checkoutUrl);
    });

    test("restores the exact pre-action origin URL after credential-helper rewrite", async () => {
      process.env.ALLOWED_NON_WRITE_USERS = "someone";
      const checkoutUrl = `https://${SERVER.host}/test-owner/test-repo`;
      git(["remote", "set-url", "origin", checkoutUrl]);

      await replaceCheckoutCredentials(
        "helper-token",
        createMockAutomationContext(),
      );
      expect(remoteUrl()).toBe(
        `https://x-access-token@${SERVER.host}/test-owner/test-repo.git`,
      );

      restoreOriginUrl();
      expect(gitConfigGetAll("remote.origin.url")).toBe(checkoutUrl);
    });

    test("preserves the original URL if replaceCheckoutCredentials is called more than once", async () => {
      const checkoutUrl = `https://${SERVER.host}/test-owner/test-repo`;
      git(["remote", "set-url", "origin", checkoutUrl]);

      await replaceCheckoutCredentials(
        "first-token",
        createMockAutomationContext(),
      );
      await replaceCheckoutCredentials(
        "second-token",
        createMockAutomationContext(),
      );

      restoreOriginUrl();
      expect(gitConfigGetAll("remote.origin.url")).toBe(checkoutUrl);
    });

    test("leaves origin untouched when replaceCheckoutCredentials was never called", () => {
      const customUrl = `https://${SERVER.host}/custom/repo`;
      git(["remote", "set-url", "origin", customUrl]);

      restoreOriginUrl();
      expect(gitConfigGetAll("remote.origin.url")).toBe(customUrl);
    });

    test("is idempotent when called multiple times", async () => {
      const checkoutUrl = `https://${SERVER.host}/test-owner/test-repo`;
      git(["remote", "set-url", "origin", checkoutUrl]);

      await configureGitAuth("test-token", createMockAutomationContext(), {
        login: "claude[bot]",
        id: 42,
      });

      restoreOriginUrl();
      expect(gitConfigGetAll("remote.origin.url")).toBe(checkoutUrl);

      // Subsequent calls do not fail or alter origin
      restoreOriginUrl();
      expect(gitConfigGetAll("remote.origin.url")).toBe(checkoutUrl);
    });
  });

  function git(args: string[]): void {
    runGit(args, repoDir);
  }
});

function restoreEnv(name: string, value: string | undefined): void {
  if (value === undefined) {
    delete process.env[name];
  } else {
    process.env[name] = value;
  }
}
