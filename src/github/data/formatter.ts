import type {
  GitHubPullRequest,
  GitHubIssue,
  GitHubComment,
  GitHubFile,
  GitHubReview,
} from "../types";
import type { GitHubFileWithSHA } from "./fetcher";
import {
  redactGitHubTokens,
  sanitizeContent,
  stripInvisibleCharacters,
} from "../utils/sanitizer";
import { githubHtmlToText } from "../utils/html-to-text";

// Text for the prompt from what GitHub displays. Without GitHub's rendering,
// the text is left out, because raw Markdown isn't what people see.
export function displayedText(
  body: string,
  html: string | undefined,
  imageUrlMap?: Map<string, string>,
): string {
  if (html === undefined) {
    if (!body.trim()) return "";
    console.warn(
      "Left some text out of the prompt because GitHub's rendering of it wasn't available",
    );
    return "(text left out because GitHub's rendering of it wasn't available)";
  }
  // sanitizeContent isn't used here because its Markdown and HTML strippers
  // would cut text that GitHub displays.
  return redactGitHubTokens(
    stripInvisibleCharacters(githubHtmlToText(html, imageUrlMap)),
  );
}

// A diffHunk runs from the hunk start to the commented line, so a comment far
// down a new file carries the whole file above it (#1819). Keep the tail.
export const MAX_DIFF_HUNK_LINES = 20;

export function truncateDiffHunk(
  diffHunk: string,
  maxLines: number = MAX_DIFF_HUNK_LINES,
): string {
  const lines = diffHunk.split("\n");
  const headerCount = lines[0]?.startsWith("@@") ? 1 : 0;
  const body = lines.slice(headerCount);
  if (body.length <= maxLines) {
    return diffHunk;
  }
  const omitted = body.length - maxLines;
  return [
    ...lines.slice(0, headerCount),
    `... ${omitted} line${omitted === 1 ? "" : "s"} omitted ...`,
    ...body.slice(-maxLines),
  ].join("\n");
}

function formatLabels(labelNodes: Array<{ name: string }>): string {
  if (labelNodes.length === 0) return "none";
  return labelNodes.map((l) => l.name).join(", ");
}

export function formatContext(
  contextData: GitHubPullRequest | GitHubIssue,
  isPR: boolean,
): string {
  if (isPR) {
    const prData = contextData as GitHubPullRequest;
    const sanitizedTitle = sanitizeContent(prData.title);
    return `PR Title: ${sanitizedTitle}
PR Author: ${prData.author?.login ?? "ghost"}
PR Branch: ${prData.headRefName} -> ${prData.baseRefName}
PR State: ${prData.state}
PR Labels: ${formatLabels(prData.labels.nodes)}
PR Additions: ${prData.additions}
PR Deletions: ${prData.deletions}
Total Commits: ${prData.commits.totalCount}
Changed Files: ${prData.files ? `${prData.files.nodes.length} files` : "unknown (file list unavailable)"}`;
  } else {
    const issueData = contextData as GitHubIssue;
    const sanitizedTitle = sanitizeContent(issueData.title);
    return `Issue Title: ${sanitizedTitle}
Issue Author: ${issueData.author?.login ?? "ghost"}
Issue State: ${issueData.state}
Issue Labels: ${formatLabels(issueData.labels.nodes)}`;
  }
}

export function formatBody(
  body: string,
  imageUrlMap: Map<string, string>,
  bodyHTML?: string,
): string {
  return displayedText(body, bodyHTML, imageUrlMap);
}

// A body as its author typed it.
export function formatTypedBody(
  body: string,
  imageUrlMap: Map<string, string>,
): string {
  for (const [originalUrl, localPath] of imageUrlMap) {
    body = body.replaceAll(originalUrl, localPath);
  }
  return sanitizeContent(body);
}

export function formatComments(
  comments: GitHubComment[],
  imageUrlMap?: Map<string, string>,
): string {
  return comments
    .filter((comment) => !comment.isMinimized)
    .map((comment) => {
      const body = displayedText(comment.body, comment.bodyHTML, imageUrlMap);
      return `[${comment.author?.login ?? "ghost"} at ${comment.createdAt}]: ${body}`;
    })
    .join("\n\n");
}

export function formatReviewComments(
  reviewData: { nodes: GitHubReview[] } | null,
  imageUrlMap?: Map<string, string>,
): string {
  if (!reviewData || !reviewData.nodes) {
    return "";
  }

  const formattedReviews = reviewData.nodes.map((review) => {
    let reviewOutput = `[Review by ${review.author?.login ?? "ghost"} at ${review.submittedAt}]: ${review.state}`;

    if (review.body && review.body.trim()) {
      reviewOutput += `\n${displayedText(review.body, review.bodyHTML, imageUrlMap)}`;
    }

    if (
      review.comments &&
      review.comments.nodes &&
      review.comments.nodes.length > 0
    ) {
      const comments = review.comments.nodes
        .filter((comment) => !comment.isMinimized)
        .map((comment) => {
          const body = displayedText(
            comment.body,
            comment.bodyHTML,
            imageUrlMap,
          );

          let formatted = `  [Comment on ${comment.path}:${comment.line || "?"}]: ${body}`;

          // The diff hunk is the code the comment was left on. Without it the
          // comment arrives without the context it was written against.
          if (comment.diffHunk) {
            // Sanitize first so an HTML comment spanning the cut goes whole.
            const diffHunk = truncateDiffHunk(
              sanitizeContent(comment.diffHunk),
            );
            formatted += `\n  Diff context:\n\`\`\`diff\n${diffHunk}\n\`\`\``;
          }

          return formatted;
        })
        .join("\n");
      if (comments) {
        reviewOutput += `\n${comments}`;
      }
    }

    return reviewOutput;
  });

  return formattedReviews.join("\n\n");
}

export function formatChangedFiles(changedFiles: GitHubFile[]): string {
  return changedFiles
    .map(
      (file) =>
        `- ${file.path} (${file.changeType}) +${file.additions}/-${file.deletions}`,
    )
    .join("\n");
}

export function formatChangedFilesWithSHA(
  changedFiles: GitHubFileWithSHA[],
): string {
  return changedFiles
    .map(
      (file) =>
        `- ${file.path} (${file.changeType}) +${file.additions}/-${file.deletions} SHA: ${file.sha}`,
    )
    .join("\n");
}
