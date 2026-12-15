import { randomBytes } from "crypto";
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
import {
  cleanQuotes,
  findPhrases,
  JOINER,
  quoteStart,
  type TypedText,
} from "../utils/typed-request";

// Tags that start with the name of a section of the prompt, if it isn't common in code, that
// name a comment's author, or that end in what looks like a run's ID (see formatSection).
// White space and characters that look like it can be in the tag.
const PROMPT_TAG =
  /<(?=[\s\uFE0F\u2800]*(?:\/[\s\uFE0F\u2800]*)?(?:trigger_comment|pr_or_issue_body|pr_body|issue_body|formatted_context|review_comment|changed_files|diff_hunk|(?:comment|review)[\w-]*\s[^<>]*author\s*=|custom_instructions|\w{1,40}_[0-9a-f]{8}(?![\w-])))/gi;

// Claude can take a section that someone typed for a real one, also if its tag lacks the ID
// or has another.
export function escapePromptTags(text: string): string {
  return text.replace(PROMPT_TAG, "&lt;");
}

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
  return escapePromptTags(
    redactGitHubTokens(
      stripInvisibleCharacters(githubHtmlToText(html, imageUrlMap)),
    ),
  );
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
    return escapePromptTags(`PR Title: ${sanitizedTitle}
PR Author: ${prData.author?.login ?? "ghost"}
PR Branch: ${prData.headRefName} -> ${prData.baseRefName}
PR State: ${prData.state}
PR Labels: ${formatLabels(prData.labels.nodes)}
PR Additions: ${prData.additions}
PR Deletions: ${prData.deletions}
Total Commits: ${prData.commits.totalCount}
Changed Files: ${prData.files ? `${prData.files.nodes.length} files` : "unknown (file list unavailable)"}`);
  } else {
    const issueData = contextData as GitHubIssue;
    const sanitizedTitle = sanitizeContent(issueData.title);
    return escapePromptTags(`Issue Title: ${sanitizedTitle}
Issue Author: ${issueData.author?.login ?? "ghost"}
Issue State: ${issueData.state}
Issue Labels: ${formatLabels(issueData.labels.nodes)}`);
  }
}

export function formatBody(
  body: string,
  imageUrlMap: Map<string, string>,
  bodyHTML?: string,
): string {
  return displayedText(body, bodyHTML, imageUrlMap);
}

/**
 * The text that can hold the request, which the person who triggered the run typed. Where
 * the page doesn't show all of it, known hidden forms are taken out of what comes before
 * the person's trigger phrase, and of the quotes after it. The rest stays as typed, because
 * what is missing on the page can be the person's own words.
 *
 * Other people's text can hide more than itself, so from the first trigger phrase on, or
 * from the start of the quote that has it, each quote and each part between them is cleaned
 * by itself.
 */
export function formatTypedText(
  text: string,
  typedText: TypedText | undefined,
  triggerPhrase: string,
  imageUrlMap: Map<string, string>,
): string {
  for (const [originalUrl, localPath] of imageUrlMap) {
    text = text.replaceAll(originalUrl, localPath);
  }
  text = redactGitHubTokens(text.replace(/\r\n?/g, "\n"));
  if (typedText?.isShown) return text;
  const phrases = [...findPhrases(text, triggerPhrase)];
  const first = phrases.find(({ isByItself }) => isByItself);
  if (!typedText || !first) return sanitizeContent(text);
  const start = quoteStart(text, first.start);
  // The person's own, if the first one is in a quote
  const own = phrases.find((phrase) => phrase.isByItself && !phrase.isQuoted);
  const ownStart = own?.start ?? start;
  const after =
    cleanQuotes(text.slice(start, ownStart), true) +
    cleanQuotes(stripInvisibleCharacters(text.slice(ownStart)));
  // Cleaned in one piece, because a hidden part can go on past the phrase.
  const mark = `x${randomBytes(8).toString("hex")}x`;
  const cleaned = sanitizeContent(
    `${text.slice(0, start)}${mark}${text.slice(start)}`,
  );
  const end = cleaned.indexOf(mark);
  // Cleaning can complete a token.
  return redactGitHubTokens(
    end < 0 ? `${cleaned}\n\n${after}` : cleaned.slice(0, end) + after,
  );
}

// A file's name for the prompt. Git allows nearly any character in a name, so
// this escapes the ones that a person wouldn't see, and the ones that could end
// the name's line or section in the prompt.
function formatPath(path: string): string {
  let index = 0;
  return Array.from(path, (char) => {
    JOINER.lastIndex = index;
    const isJoiner = JOINER.test(path);
    index += char.length;
    const isEscaped =
      /[\p{Cc}\p{Zl}\p{Zp}<>]/u.test(char) ||
      (!isJoiner && !stripInvisibleCharacters(char));
    return isEscaped ? `\\u{${char.codePointAt(0)!.toString(16)}}` : char;
  }).join("");
}

/**
 * Wraps text from GitHub in a tag for the prompt. The tag's name ends in the run's random
 * ID, so nobody who wrote text on GitHub can have typed a tag that ends this one.
 */
export function formatSection(
  tagId: string,
  name: string,
  text: string,
  attributes: Record<string, string | number> = {},
): string {
  const start = Object.entries(attributes)
    .map(([key, value]) => ` ${key}="${value}"`)
    .join("");
  return `<${name}_${tagId}${start}>\n${text}\n</${name}_${tagId}>`;
}

export function formatComments(
  comments: GitHubComment[],
  tagId: string,
  imageUrlMap?: Map<string, string>,
): string {
  return comments
    .filter((comment) => !comment.isMinimized)
    .map((comment) => {
      const body = displayedText(comment.body, comment.bodyHTML, imageUrlMap);
      return formatSection(tagId, "comment", body, {
        author: comment.author?.login ?? "ghost",
        created_at: comment.createdAt,
      });
    })
    .join("\n\n");
}

export function formatReviewComments(
  reviewData: { nodes: GitHubReview[] } | null,
  tagId: string,
  imageUrlMap?: Map<string, string>,
): string {
  if (!reviewData || !reviewData.nodes) {
    return "";
  }

  const formattedReviews = reviewData.nodes.map((review) => {
    const parts: string[] = [];

    if (review.body && review.body.trim()) {
      parts.push(displayedText(review.body, review.bodyHTML, imageUrlMap));
    }

    for (const comment of review.comments?.nodes ?? []) {
      if (comment.isMinimized) continue;
      parts.push(
        formatSection(
          tagId,
          "review_comment",
          displayedText(comment.body, comment.bodyHTML, imageUrlMap),
          {
            path: formatPath(comment.path).replaceAll('"', "\\u{22}"),
            line: comment.line || "?",
          },
        ),
      );
      // The diff hunk is the code the comment was left on. Without it the
      // comment arrives without the context it was written against. The reviewer
      // didn't write it, so it isn't in their comment's tag.
      if (comment.diffHunk) {
        parts.push(
          formatSection(
            tagId,
            "diff_hunk",
            escapePromptTags(sanitizeContent(comment.diffHunk)),
          ),
        );
      }
    }

    return formatSection(tagId, "review", parts.join("\n"), {
      author: review.author?.login ?? "ghost",
      submitted_at: review.submittedAt,
      state: review.state,
    });
  });

  return formattedReviews.join("\n\n");
}

export function formatChangedFiles(changedFiles: GitHubFile[]): string {
  return changedFiles
    .map(
      (file) =>
        `- ${formatPath(file.path)} (${file.changeType}) +${file.additions}/-${file.deletions}`,
    )
    .join("\n");
}

export function formatChangedFilesWithSHA(
  changedFiles: GitHubFileWithSHA[],
): string {
  return changedFiles
    .map(
      (file) =>
        `- ${formatPath(file.path)} (${file.changeType}) +${file.additions}/-${file.deletions} SHA: ${file.sha}`,
    )
    .join("\n");
}
