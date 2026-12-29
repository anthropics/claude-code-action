import { expect, mock, test } from "bun:test";
import type { Octokit } from "@octokit/rest";
import type { PullRequestReviewCommentEvent } from "@octokit/webhooks-types";
import { mkdtempSync, readFileSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { createInitialComment } from "../src/github/operations/comments/create-initial";
import { mockPullRequestReviewCommentContext as context } from "./mockContext";

test.each([
  { trigger: "top-level comment", parent: undefined, expected: 42 },
  { trigger: "reply", parent: 17, expected: 17 },
])(
  "tracks a $trigger in the original review thread",
  async ({ parent, expected }) => {
    const payload = context.payload as PullRequestReviewCommentEvent;
    const createReplyForReviewComment = mock(async () => ({
      data: { id: 99 },
    }));
    const createComment = mock(async () => ({ data: { id: 100 } }));
    const octokit = {
      rest: {
        pulls: { createReplyForReviewComment },
        issues: { createComment },
      },
    } as unknown as Octokit;
    const previous = process.env.GITHUB_OUTPUT;
    const dir = mkdtempSync(join(tmpdir(), "tracking-reply-"));
    const output = join(dir, "output");
    process.env.GITHUB_OUTPUT = output;
    try {
      const result = await createInitialComment(octokit, {
        ...context,
        payload: {
          ...payload,
          comment: { ...payload.comment, id: 42, in_reply_to_id: parent },
        },
      });
      expect(createReplyForReviewComment).toHaveBeenCalledWith(
        expect.objectContaining({
          pull_number: context.entityNumber,
          comment_id: expected,
        }),
      );
      expect(createComment).not.toHaveBeenCalled();
      expect(result.id).toBe(99);
      expect(readFileSync(output, "utf8")).toBe("claude_comment_id=99\n");
    } finally {
      if (previous === undefined) delete process.env.GITHUB_OUTPUT;
      else process.env.GITHUB_OUTPUT = previous;
      rmSync(dir, { recursive: true, force: true });
    }
  },
);
