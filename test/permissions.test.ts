import { describe, expect, test, spyOn, beforeEach, afterEach } from "bun:test";
import * as core from "@actions/core";
import {
  checkBotActorPullRequestAuthor,
  checkWritePermissions,
} from "../src/github/validation/permissions";
import type { ParsedGitHubContext } from "../src/github/context";
import { CLAUDE_APP_BOT_ID, CLAUDE_BOT_LOGIN } from "../src/github/constants";
import { createMockAutomationContext } from "./mockContext";

describe("checkWritePermissions", () => {
  let coreInfoSpy: any;
  let coreWarningSpy: any;
  let coreErrorSpy: any;

  beforeEach(() => {
    // Spy on core methods
    coreInfoSpy = spyOn(core, "info").mockImplementation(() => {});
    coreWarningSpy = spyOn(core, "warning").mockImplementation(() => {});
    coreErrorSpy = spyOn(core, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    coreInfoSpy.mockRestore();
    coreWarningSpy.mockRestore();
    coreErrorSpy.mockRestore();
  });

  const createMockOctokit = (permission: string) => {
    return {
      repos: {
        getCollaboratorPermissionLevel: async () => ({
          data: { permission },
        }),
      },
    } as any;
  };

  const createContext = (): ParsedGitHubContext => ({
    runId: "1234567890",
    eventName: "issue_comment",
    eventAction: "created",
    repository: {
      full_name: "test-owner/test-repo",
      owner: "test-owner",
      repo: "test-repo",
    },
    actor: "test-user",
    payload: {
      action: "created",
      issue: {
        number: 1,
        title: "Test Issue",
        body: "Test body",
        user: { login: "test-user" },
      },
      comment: {
        id: 123,
        body: "@claude test",
        user: { login: "test-user" },
        html_url:
          "https://github.com/test-owner/test-repo/issues/1#issuecomment-123",
      },
    } as any,
    entityNumber: 1,
    isPR: false,
    inputs: {
      prompt: "",
      triggerPhrase: "@claude",
      assigneeTrigger: "",
      labelTrigger: "",
      branchPrefix: "claude/",
      useStickyComment: false,
      classifyInlineComments: true,
      useCommitSigning: false,
      sshSigningKey: "",
      botId: String(CLAUDE_APP_BOT_ID),
      botName: CLAUDE_BOT_LOGIN,
      allowedBots: "",
      allowedNonWriteUsers: "",
      trackProgress: false,
      skipInitialComment: false,
      includeFixLinks: true,
      includeCommentsByActor: "",
      excludeCommentsByActor: "",
    },
  });

  test("should return true for admin permissions", async () => {
    const mockOctokit = createMockOctokit("admin");
    const context = createContext();

    const result = await checkWritePermissions(mockOctokit, context);

    expect(result).toBe(true);
    expect(coreInfoSpy).toHaveBeenCalledWith(
      "Checking permissions for actor: test-user",
    );
    expect(coreInfoSpy).toHaveBeenCalledWith(
      "Permission level retrieved: admin",
    );
    expect(coreInfoSpy).toHaveBeenCalledWith("Actor has write access: admin");
  });

  test("should return true for write permissions", async () => {
    const mockOctokit = createMockOctokit("write");
    const context = createContext();

    const result = await checkWritePermissions(mockOctokit, context);

    expect(result).toBe(true);
    expect(coreInfoSpy).toHaveBeenCalledWith("Actor has write access: write");
  });

  test("should return false for read permissions", async () => {
    const mockOctokit = createMockOctokit("read");
    const context = createContext();

    const result = await checkWritePermissions(mockOctokit, context);

    expect(result).toBe(false);
    expect(coreWarningSpy).toHaveBeenCalledWith(
      "Actor has insufficient permissions: read",
    );
  });

  test("should return false for none permissions", async () => {
    const mockOctokit = createMockOctokit("none");
    const context = createContext();

    const result = await checkWritePermissions(mockOctokit, context);

    expect(result).toBe(false);
    expect(coreWarningSpy).toHaveBeenCalledWith(
      "Actor has insufficient permissions: none",
    );
  });

  test("should return true for bot user", async () => {
    const mockOctokit = createMockOctokit("none");
    const context = createContext();
    context.actor = "test-bot[bot]";

    const result = await checkWritePermissions(mockOctokit, context);

    expect(result).toBe(true);
  });

  test("should throw error when permission check fails", async () => {
    const error = new Error("API error");
    const mockOctokit = {
      repos: {
        getCollaboratorPermissionLevel: async () => {
          throw error;
        },
      },
    } as any;
    const context = createContext();

    await expect(checkWritePermissions(mockOctokit, context)).rejects.toThrow(
      "Failed to check permissions for test-user: Error: API error",
    );

    expect(coreErrorSpy).toHaveBeenCalledWith(
      "Failed to check permissions: Error: API error",
    );
  });

  test("should call API with correct parameters", async () => {
    let capturedParams: any;
    const mockOctokit = {
      repos: {
        getCollaboratorPermissionLevel: async (params: any) => {
          capturedParams = params;
          return { data: { permission: "write" } };
        },
      },
    } as any;
    const context = createContext();

    await checkWritePermissions(mockOctokit, context);

    expect(capturedParams).toEqual({
      owner: "test-owner",
      repo: "test-repo",
      username: "test-user",
    });
  });

  describe("allowed_non_write_users bypass", () => {
    test("should bypass permission check for specific user when github_token provided", async () => {
      const mockOctokit = createMockOctokit("read");
      const context = createContext();

      const result = await checkWritePermissions(
        mockOctokit,
        context,
        "test-user,other-user",
        true,
      );

      expect(result).toBe(true);
      expect(coreWarningSpy).toHaveBeenCalledWith(
        "⚠️ SECURITY WARNING: Bypassing write permission check for test-user due to allowed_non_write_users configuration. This should only be used for workflows with very limited permissions.",
      );
    });

    test("should bypass permission check for all users with wildcard", async () => {
      const mockOctokit = createMockOctokit("read");
      const context = createContext();

      const result = await checkWritePermissions(
        mockOctokit,
        context,
        "*",
        true,
      );

      expect(result).toBe(true);
      expect(coreWarningSpy).toHaveBeenCalledWith(
        "⚠️ SECURITY WARNING: Bypassing write permission check for test-user due to allowed_non_write_users='*'. This should only be used for workflows with very limited permissions.",
      );
    });

    test("should NOT bypass permission check when user not in allowed list", async () => {
      const mockOctokit = createMockOctokit("read");
      const context = createContext();

      const result = await checkWritePermissions(
        mockOctokit,
        context,
        "other-user,another-user",
        true,
      );

      expect(result).toBe(false);
      expect(coreWarningSpy).toHaveBeenCalledWith(
        "Actor has insufficient permissions: read",
      );
    });

    test("should NOT bypass permission check when github_token not provided", async () => {
      const mockOctokit = createMockOctokit("read");
      const context = createContext();

      const result = await checkWritePermissions(
        mockOctokit,
        context,
        "test-user",
        false,
      );

      expect(result).toBe(false);
      expect(coreWarningSpy).toHaveBeenCalledWith(
        "Actor has insufficient permissions: read",
      );
    });

    test("should NOT bypass permission check when allowed_non_write_users is empty", async () => {
      const mockOctokit = createMockOctokit("read");
      const context = createContext();

      const result = await checkWritePermissions(
        mockOctokit,
        context,
        "",
        true,
      );

      expect(result).toBe(false);
      expect(coreWarningSpy).toHaveBeenCalledWith(
        "Actor has insufficient permissions: read",
      );
    });

    test("should handle whitespace in allowed_non_write_users list", async () => {
      const mockOctokit = createMockOctokit("read");
      const context = createContext();

      const result = await checkWritePermissions(
        mockOctokit,
        context,
        " test-user , other-user ",
        true,
      );

      expect(result).toBe(true);
      expect(coreWarningSpy).toHaveBeenCalledWith(
        "⚠️ SECURITY WARNING: Bypassing write permission check for test-user due to allowed_non_write_users configuration. This should only be used for workflows with very limited permissions.",
      );
    });

    test("should bypass for bot users even when allowed_non_write_users is set", async () => {
      const mockOctokit = createMockOctokit("none");
      const context = createContext();
      context.actor = "test-bot[bot]";

      const result = await checkWritePermissions(
        mockOctokit,
        context,
        "some-user",
        true,
      );

      expect(result).toBe(true);
      expect(coreInfoSpy).toHaveBeenCalledWith(
        "Actor is a GitHub App: test-bot[bot]",
      );
    });
  });

  describe("non-[bot] actors (e.g. GitHub Copilot)", () => {
    // GitHub Copilot SWE Agent sets GITHUB_ACTOR="Copilot" which doesn't
    // end with [bot] and is not a valid GitHub user, so the collaborator
    // permission API returns 404 with "is not a user". allowed_bots is
    // applied in that catch path once the API has confirmed the actor is
    // not a regular user account.

    const createMockOctokitThat404s = () =>
      ({
        repos: {
          getCollaboratorPermissionLevel: async () => {
            const err = new Error(
              "HttpError: Copilot is not a user - https://docs.github.com/rest/collaborators/collaborators#get-repository-permissions-for-a-user",
            );
            (err as any).status = 404;
            throw err;
          },
        },
      }) as any;

    test("should return true for non-[bot] app actor in allowed_bots", async () => {
      const mockOctokit = createMockOctokitThat404s();
      const context = createContext();
      context.actor = "Copilot";
      context.inputs.allowedBots = "copilot,cursor";

      const result = await checkWritePermissions(mockOctokit, context);

      expect(result).toBe(true);
      expect(coreInfoSpy).toHaveBeenCalledWith(
        "Non-user actor Copilot is in allowed_bots list, granting access",
      );
    });

    test("should return true for non-[bot] app actor when allowed_bots is '*'", async () => {
      const mockOctokit = createMockOctokitThat404s();
      const context = createContext();
      context.actor = "Copilot";
      context.inputs.allowedBots = "*";

      const result = await checkWritePermissions(mockOctokit, context);

      expect(result).toBe(true);
    });

    test("should match config entries written with the [bot] suffix", async () => {
      const mockOctokit = createMockOctokitThat404s();
      const context = createContext();
      context.actor = "SomeNewBot";
      context.inputs.allowedBots = "somenewbot[bot]";

      const result = await checkWritePermissions(mockOctokit, context);

      expect(result).toBe(true);
    });

    test("should return false for non-[bot] app actor that is not in allowed_bots", async () => {
      const mockOctokit = createMockOctokitThat404s();
      const context = createContext();
      context.actor = "Copilot";
      context.inputs.allowedBots = "cursor";

      const result = await checkWritePermissions(mockOctokit, context);

      expect(result).toBe(false);
      expect(coreWarningSpy).toHaveBeenCalledWith(
        "Non-user actor Copilot is not in allowed_bots list. Add it to allowed_bots or use '*' to allow all bots.",
      );
    });

    test("should return false for non-[bot] app actor with empty allowed_bots", async () => {
      const mockOctokit = createMockOctokitThat404s();
      const context = createContext();
      context.actor = "Copilot";
      context.inputs.allowedBots = "";

      const result = await checkWritePermissions(mockOctokit, context);

      expect(result).toBe(false);
    });

    test("should still throw for non-404 API errors", async () => {
      const mockOctokit = {
        repos: {
          getCollaboratorPermissionLevel: async () => {
            throw new Error("Internal Server Error");
          },
        },
      } as any;
      const context = createContext();
      context.actor = "Copilot";
      context.inputs.allowedBots = "";

      await expect(checkWritePermissions(mockOctokit, context)).rejects.toThrow(
        "Failed to check permissions for Copilot",
      );
    });
  });

  describe("allowed_bots only applies to non-user actors", () => {
    // The permission endpoint resolves the actor's account type. Actors
    // that resolve to a regular user account go through the standard write
    // permission check; allowed_bots does not short-circuit it for them.

    test("should require write permission for a user account whose name matches allowed_bots", async () => {
      const mockOctokit = createMockOctokit("read");
      const context = createContext();
      context.actor = "renovate";
      context.inputs.allowedBots = "renovate";

      const result = await checkWritePermissions(mockOctokit, context);

      expect(result).toBe(false);
      expect(coreWarningSpy).toHaveBeenCalledWith(
        "Actor has insufficient permissions: read",
      );
    });

    test("should require write permission for a user account when allowed_bots uses the [bot] form", async () => {
      const mockOctokit = createMockOctokit("read");
      const context = createContext();
      context.actor = "renovate";
      context.inputs.allowedBots = "renovate[bot]";

      const result = await checkWritePermissions(mockOctokit, context);

      expect(result).toBe(false);
    });

    test("should require write permission for a user account when allowed_bots is '*'", async () => {
      const mockOctokit = createMockOctokit("none");
      const context = createContext();
      context.actor = "some-user";
      context.inputs.allowedBots = "*";

      const result = await checkWritePermissions(mockOctokit, context);

      expect(result).toBe(false);
    });

    test("should still grant access for a user account with write permission", async () => {
      const mockOctokit = createMockOctokit("write");
      const context = createContext();
      context.actor = "renovate";
      context.inputs.allowedBots = "renovate";

      const result = await checkWritePermissions(mockOctokit, context);

      expect(result).toBe(true);
    });
  });

  describe("pull requests a bot acted on", () => {
    const createBotContext = (author: string | null, allowedBots = "") => ({
      ...createContext(),
      eventName: "pull_request" as const,
      isPR: true,
      actor: "dependabot[bot]",
      inputs: { ...createContext().inputs, allowedBots },
      payload: {
        pull_request: { number: 1, user: author ? { login: author } : null },
      } as any,
    });

    test("should return false when the pull request's author lacks write access", async () => {
      expect(
        await checkBotActorPullRequestAuthor(
          createMockOctokit("read"),
          createBotContext("outsider", "dependabot[bot]"),
        ),
      ).toBe(false);
    });

    test("should return true when the pull request's author has write access", async () => {
      expect(
        await checkBotActorPullRequestAuthor(
          createMockOctokit("write"),
          createBotContext("maintainer", "dependabot[bot]"),
        ),
      ).toBe(true);
    });

    test("should return true for a pull request from an allowed bot", async () => {
      expect(
        await checkBotActorPullRequestAuthor(
          createMockOctokit("none"),
          createBotContext("dependabot[bot]", "dependabot[bot]"),
        ),
      ).toBe(true);
    });

    test("should return false for a pull request from a bot that is not allowed", async () => {
      expect(
        await checkBotActorPullRequestAuthor(
          createMockOctokit("none"),
          createBotContext("other-app[bot]", "dependabot[bot]"),
        ),
      ).toBe(false);
    });

    test("should leave a bot's own pull request to the allowed bots check", async () => {
      expect(
        await checkBotActorPullRequestAuthor(
          createMockOctokit("none"),
          createBotContext("dependabot[bot]"),
        ),
      ).toBe(true);
    });

    test("should check the author for a bot whose name has no [bot] suffix", async () => {
      const context = createBotContext("outsider", "Copilot");
      context.actor = "Copilot";
      context.payload.sender = { login: "Copilot", type: "Bot" };
      const check = (level: string) =>
        checkBotActorPullRequestAuthor(createMockOctokit(level), context);
      expect(await check("read")).toBe(false);
      expect(await check("write")).toBe(true);
    });

    describe.each([
      "issue_comment",
      "pull_request_review",
      "pull_request_review_comment",
    ] as const)("on %s events", (eventName) => {
      const createEventContext = (author: string, isPR = true) => {
        const user = { login: author };
        return {
          ...createBotContext(author, "reviewer"),
          eventName,
          actor: "reviewer[bot]",
          isPR,
          payload: (eventName === "issue_comment"
            ? { issue: { user } }
            : { pull_request: { user } }) as any,
        };
      };

      test("should check an author who is a person", async () => {
        const context = createEventContext("outsider");
        const check = (level: string) =>
          checkBotActorPullRequestAuthor(createMockOctokit(level), context);
        expect(await check("read")).toBe(false);
        expect(await check("write")).toBe(true);
      });

      test("should let an allowed bot act on another bot's pull request", async () => {
        expect(
          await checkBotActorPullRequestAuthor(
            createMockOctokit("none"),
            createEventContext("claude[bot]"),
          ),
        ).toBe(true);
        const context = createEventContext("Copilot");
        const { issue, pull_request } = context.payload;
        (issue ?? pull_request).user.type = "Bot";
        expect(
          await checkBotActorPullRequestAuthor(
            createMockOctokit("none"),
            context,
          ),
        ).toBe(true);
      });
    });

    test("should not check who opened an issue", async () => {
      const context = {
        ...createBotContext("outsider"),
        eventName: "issue_comment" as const,
        isPR: false,
        payload: { issue: { user: { login: "outsider" } } } as any,
      };
      expect(
        await checkBotActorPullRequestAuthor(
          createMockOctokit("read"),
          context,
        ),
      ).toBe(true);
    });

    test("should not stop a bot activity at the first permission check", async () => {
      expect(
        await checkWritePermissions(
          createMockOctokit("read"),
          createBotContext("outsider"),
        ),
      ).toBe(true);
    });

    test("should return false when the author is missing", async () => {
      expect(
        await checkBotActorPullRequestAuthor(
          createMockOctokit("write"),
          createBotContext(null, "dependabot[bot]"),
        ),
      ).toBe(false);
    });

    test("should not check the author when a person triggered the run", async () => {
      const context = {
        ...createBotContext("outsider"),
        actor: "maintainer",
      };
      const levels: Record<string, string> = {
        maintainer: "write",
        outsider: "read",
      };
      const octokit = {
        repos: {
          getCollaboratorPermissionLevel: async (params: {
            username: string;
          }) => ({ data: { permission: levels[params.username] } }),
        },
      } as any;
      expect(await checkBotActorPullRequestAuthor(octokit, context)).toBe(true);
    });
  });

  describe("workflow_run contexts", () => {
    const createWorkflowRunContext = (
      actor: string,
      runActor: string = actor,
      headRepository: unknown = { full_name: "test-owner/test-repo" },
    ) =>
      createMockAutomationContext({
        eventName: "workflow_run",
        eventAction: "completed",
        actor,
        payload: {
          action: "completed",
          workflow_run: {
            id: 123,
            event: "pull_request",
            actor: { login: runActor },
            head_repository: headRepository,
          },
        } as any,
      });

    const createMockOctokitWithLevels = (levels: Record<string, string>) =>
      ({
        repos: {
          getCollaboratorPermissionLevel: async (params: {
            username: string;
          }) => ({
            data: { permission: levels[params.username] ?? "none" },
          }),
        },
      }) as any;

    test("should only allow a bot that started the upstream run if it is in allowed_bots", async () => {
      const context = createWorkflowRunContext("maintainer", "other-app[bot]");
      const octokit = createMockOctokitWithLevels({ maintainer: "write" });
      const check = (allowedBots: string) => {
        context.inputs.allowedBots = allowedBots;
        return checkWritePermissions(octokit, context);
      };
      expect(await check("")).toBe(false);
      expect(await check("dependabot")).toBe(false);
      expect(await check("other-app")).toBe(true);
      expect(await check("*")).toBe(true);
    });

    test("should return false when a fork's owner lacks write access, whoever triggered the run", async () => {
      const context = createWorkflowRunContext("maintainer", "maintainer", {
        full_name: "fork-owner/test-repo",
      });
      const octokit = createMockOctokitWithLevels({
        maintainer: "write",
        "fork-owner": "read",
      });
      expect(await checkWritePermissions(octokit, context)).toBe(false);
    });

    test("should return true when a fork's owner has write access", async () => {
      const context = createWorkflowRunContext("maintainer", "maintainer", {
        full_name: "Maintainer/test-repo",
      });
      const octokit = createMockOctokitWithLevels({
        maintainer: "write",
        Maintainer: "write",
      });
      expect(await checkWritePermissions(octokit, context)).toBe(true);
    });

    test("should return false when the run's repository is unknown", async () => {
      const context = createWorkflowRunContext(
        "maintainer",
        "maintainer",
        null,
      );
      const octokit = createMockOctokitWithLevels({ maintainer: "write" });
      expect(await checkWritePermissions(octokit, context)).toBe(false);
    });

    test("should return false when the run actor lacks write access", async () => {
      const mockOctokit = createMockOctokit("read");
      const context = createWorkflowRunContext("fork-contributor");

      const result = await checkWritePermissions(mockOctokit, context);

      expect(result).toBe(false);
      expect(coreWarningSpy).toHaveBeenCalledWith(
        "Actor has insufficient permissions: read",
      );
    });

    test("should return true when the run actor has write access", async () => {
      const mockOctokit = createMockOctokit("write");
      const context = createWorkflowRunContext("maintainer");

      const result = await checkWritePermissions(mockOctokit, context);

      expect(result).toBe(true);
    });

    test("should return true when the run actor has admin access", async () => {
      const mockOctokit = createMockOctokit("admin");
      const context = createWorkflowRunContext("maintainer");

      const result = await checkWritePermissions(mockOctokit, context);

      expect(result).toBe(true);
    });

    test("should also check the payload run actor when it differs from the workflow actor", async () => {
      const mockOctokit = createMockOctokitWithLevels({
        maintainer: "write",
        "fork-contributor": "read",
      });
      const context = createWorkflowRunContext(
        "maintainer",
        "fork-contributor",
      );

      const result = await checkWritePermissions(mockOctokit, context);

      expect(result).toBe(false);
      expect(coreInfoSpy).toHaveBeenCalledWith(
        "workflow_run was started by fork-contributor; checking permissions for that actor as well",
      );
    });

    test("should return true when both the workflow actor and run actor have write access", async () => {
      const mockOctokit = createMockOctokitWithLevels({
        maintainer: "write",
        "other-maintainer": "admin",
      });
      const context = createWorkflowRunContext(
        "maintainer",
        "other-maintainer",
      );

      const result = await checkWritePermissions(mockOctokit, context);

      expect(result).toBe(true);
    });

    test("should allow a run actor listed in allowed_non_write_users when github_token is provided", async () => {
      const mockOctokit = createMockOctokit("read");
      const context = createWorkflowRunContext("fork-contributor");

      const result = await checkWritePermissions(
        mockOctokit,
        context,
        "fork-contributor,other-user",
        true,
      );

      expect(result).toBe(true);
      expect(coreWarningSpy).toHaveBeenCalledWith(
        "⚠️ SECURITY WARNING: Bypassing write permission check for fork-contributor due to allowed_non_write_users configuration. This should only be used for workflows with very limited permissions.",
      );
    });

    test("should NOT bypass for a run actor in allowed_non_write_users when github_token is not provided", async () => {
      const mockOctokit = createMockOctokit("read");
      const context = createWorkflowRunContext("fork-contributor");

      const result = await checkWritePermissions(
        mockOctokit,
        context,
        "fork-contributor",
        false,
      );

      expect(result).toBe(false);
      expect(coreWarningSpy).toHaveBeenCalledWith(
        "Actor has insufficient permissions: read",
      );
    });

    test("should require the payload run actor to also be in allowed_non_write_users", async () => {
      const mockOctokit = createMockOctokit("read");
      const context = createWorkflowRunContext(
        "maintainer",
        "fork-contributor",
      );

      const result = await checkWritePermissions(
        mockOctokit,
        context,
        "maintainer",
        true,
      );

      expect(result).toBe(false);
    });

    test("should return true for [bot] run actors", async () => {
      const mockOctokit = createMockOctokit("none");
      const context = createWorkflowRunContext("dependabot[bot]");

      const result = await checkWritePermissions(mockOctokit, context);

      expect(result).toBe(true);
    });
  });
});
