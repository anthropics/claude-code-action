import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import {
  updateCommentLink,
  type UpdateCommentLinkParams,
} from "../src/entrypoints/update-comment-link";
import { mockPullRequestOpenedContext } from "./mockContext";

let dir: string;
const originalOutput = process.env.GITHUB_OUTPUT;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "deferred-comment-"));
  process.env.GITHUB_OUTPUT = join(dir, "output");
});
afterEach(() => {
  if (originalOutput === undefined) delete process.env.GITHUB_OUTPUT;
  else process.env.GITHUB_OUTPUT = originalOutput;
  rmSync(dir, { recursive: true, force: true });
});

function setup(sticky = false) {
  const createComment = mock(async (_params: { body: string }) => ({
    data: { id: 123 },
  }));
  const updateComment = mock(
    async (_params: { comment_id: number; body: string }) => ({
      data: { id: 42 },
    }),
  );
  const listComments = mock(async () => ({
    data: [{ id: 42, user: { id: 209825114 } }],
  }));
  const params: UpdateCommentLinkParams = {
    commentId: undefined,
    githubToken: "test-token",
    baseBranch: "main",
    triggerUsername: "reviewer",
    context: {
      ...mockPullRequestOpenedContext,
      inputs: {
        ...mockPullRequestOpenedContext.inputs,
        trackProgress: true,
        skipInitialComment: true,
        useStickyComment: sticky,
      },
    },
    octokit: {
      rest: {
        rest: { issues: { createComment, updateComment, listComments } },
      },
    } as unknown as UpdateCommentLinkParams["octokit"],
    claudeSuccess: true,
    prepareSuccess: true,
    useCommitSigning: false,
    finalResponse: "Review complete.",
  };
  return { params, createComment, updateComment };
}

test("posts the sanitized final answer once and exports its ID", async () => {
  const { params, createComment, updateComment } = setup();
  params.finalResponse +=
    " <!-- hidden --> ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ1234567890";
  await updateCommentLink(params);
  expect(createComment).toHaveBeenCalledTimes(1);
  expect(updateComment).not.toHaveBeenCalled();
  const body = createComment.mock.calls[0]![0].body;
  expect(body).toContain("Review complete.");
  expect(body).toContain("[View job]");
  expect(body).not.toContain("hidden");
  expect(body).not.toContain("ghp_");
  expect(body).not.toContain("Claude Code is working");
  expect(readFileSync(join(dir, "output"), "utf8")).toBe(
    "claude_comment_id=123\n",
  );
});

test("updates the sticky comment with the result directly", async () => {
  const { params, createComment, updateComment } = setup(true);
  await updateCommentLink(params);
  expect(createComment).not.toHaveBeenCalled();
  expect(updateComment).toHaveBeenCalledTimes(1);
  expect(updateComment.mock.calls[0]![0].comment_id).toBe(42);
  expect(updateComment.mock.calls[0]![0].body).toContain("Review complete.");
});

test("reports a failed run without publishing a partial result", async () => {
  const { params, createComment } = setup();
  params.claudeSuccess = false;
  await updateCommentLink(params);
  const body = createComment.mock.calls[0]![0].body;
  expect(body).toContain("Claude encountered an error");
  expect(body).not.toContain("Review complete.");
});

test("does not retry a failed final write", async () => {
  const { params, createComment } = setup();
  createComment.mockRejectedValueOnce(new Error("write failed"));
  await expect(updateCommentLink(params)).rejects.toThrow("write failed");
  expect(createComment).toHaveBeenCalledTimes(1);
});
