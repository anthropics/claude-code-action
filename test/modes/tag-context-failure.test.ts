import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import type { Octokits } from "../../src/github/api/client";
import { prepareTagMode } from "../../src/modes/tag";
import {
  mockIssueCommentContext,
  mockPullRequestReviewCommentContext,
} from "../mockContext";

const savedOutput = process.env.GITHUB_OUTPUT;
let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "tag-fetch-"));
  process.env.GITHUB_OUTPUT = join(dir, "output");
});

afterEach(() => {
  if (savedOutput === undefined) delete process.env.GITHUB_OUTPUT;
  else process.env.GITHUB_OUTPUT = savedOutput;
  rmSync(dir, { recursive: true, force: true });
});

function failingContext({ fallback = false, failUpdate = false } = {}) {
  const issues = {
    createComment: mock(async () => ({ data: { id: 41 } })),
    updateComment: mock(async (_args: { body: string }) => {
      if (failUpdate) throw new Error("update failed");
      return { data: { id: 41 } };
    }),
  };
  const pulls = {
    createReplyForReviewComment: mock(async () => {
      if (fallback) throw new Error("thread unavailable");
      return { data: { id: 42, pull_request_review_id: 100 } };
    }),
    updateReviewComment: mock(async (_args: { body: string }) => {
      if (failUpdate)
        throw Object.assign(new Error("deleted reply"), { status: 404 });
      return { data: { id: 42 } };
    }),
  };
  const octokit = {
    rest: {
      users: { getByUsername: async () => ({ data: { type: "User" } }) },
      rest: { issues, pulls },
    },
    graphql: async () => {
      throw new Error("upstream response details");
    },
  } as unknown as Octokits;
  return { octokit, issues, pulls };
}

test.each(["issue", "review", "fallback"])(
  "finishes the %s tracking comment when GitHub context cannot be read",
  async (kind) => {
    const context =
      kind === "issue"
        ? mockIssueCommentContext
        : mockPullRequestReviewCommentContext;
    const { octokit, issues, pulls } = failingContext({
      fallback: kind === "fallback",
    });
    await expect(
      prepareTagMode({
        context,
        octokit,
        githubToken: "test",
        isUntrustedPr: false,
      }),
    ).rejects.toThrow(
      kind === "issue"
        ? "Failed to fetch issue data"
        : "Failed to fetch PR data",
    );

    const inline = kind === "review";
    const update = inline ? pulls.updateReviewComment : issues.updateComment;
    expect(update).toHaveBeenCalledTimes(1);
    expect(
      inline ? issues.updateComment : pulls.updateReviewComment,
    ).not.toHaveBeenCalled();
    expect(update).toHaveBeenCalledWith({
      owner: context.repository.owner,
      repo: context.repository.repo,
      comment_id: inline ? 42 : 41,
      body: expect.stringContaining("could not load"),
    });
    const [{ body }] = update.mock.calls[0]!;
    expect(body).toContain(
      "/test-owner/test-repo/actions/runs/" + context.runId,
    );
    expect(body).not.toContain("upstream response details");
    expect(body).not.toContain("is working");
  },
);

test("a failed tracking update does not replace the context error", async () => {
  const { octokit, issues } = failingContext({ failUpdate: true });
  await expect(
    prepareTagMode({
      context: mockIssueCommentContext,
      octokit,
      githubToken: "test",
      isUntrustedPr: false,
    }),
  ).rejects.toThrow("Failed to fetch issue data");
  expect(issues.updateComment).toHaveBeenCalledTimes(1);
  expect(issues.createComment).toHaveBeenCalledTimes(1);
});

test("a deleted review reply is not retried against an unrelated issue comment", async () => {
  const { octokit, pulls, issues } = failingContext({ failUpdate: true });
  await expect(
    prepareTagMode({
      context: mockPullRequestReviewCommentContext,
      octokit,
      githubToken: "test",
      isUntrustedPr: false,
    }),
  ).rejects.toThrow("Failed to fetch PR data");
  expect(pulls.updateReviewComment).toHaveBeenCalledTimes(1);
  expect(issues.updateComment).not.toHaveBeenCalled();
  expect(issues.createComment).not.toHaveBeenCalled();
});
