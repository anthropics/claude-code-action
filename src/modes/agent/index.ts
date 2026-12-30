import { mkdir, rm, writeFile } from "fs/promises";
import { prepareMcpConfig } from "../../mcp/install-mcp-server";
import { parseAllowedTools } from "./parse-tools";
import {
  configureGitAuth,
  replaceCheckoutCredentials,
  setupSshSigning,
} from "../../github/operations/git-config";
import { checkHumanActor } from "../../github/validation/actor";
import { defaultsToAutoMode } from "../permission-mode";
import { isEntityContext, type GitHubContext } from "../../github/context";
import type { Octokits } from "../../github/api/client";

const PULL_REQUEST_REVIEW_COMMAND = /(^|\s)\/(code-review|review-pr)(\s|$)/;

export function scopePullRequestReviewPrompt(
  prompt: string,
  changedFiles: string[],
): string {
  const files = [...new Set(changedFiles)].filter(Boolean).sort();
  if (!PULL_REQUEST_REVIEW_COMMAND.test(prompt) || files.length === 0) {
    return prompt;
  }

  return `${prompt}

The pull request review scope is limited to these changed files:
${files.map((file) => `- ${file}`).join("\n")}

Review only these files. You may read other files for context, but do not report findings for files outside this list or for unchanged code.`;
}

async function getPullRequestChangedFiles(
  context: GitHubContext,
  octokit: Octokits,
  prompt: string,
): Promise<string[]> {
  if (
    !isEntityContext(context) ||
    !context.isPR ||
    !PULL_REQUEST_REVIEW_COMMAND.test(prompt)
  ) {
    return [];
  }

  const files = await octokit.rest.paginate(octokit.rest.pulls.listFiles, {
    owner: context.repository.owner,
    repo: context.repository.repo,
    pull_number: context.entityNumber,
    per_page: 100,
  });

  return files.map((file) => file.filename);
}

/**
 * Commits made through the API land on the branch of this name in this repository,
 * so a run on a pull request or issue has to use its own branch. A fork's branch name
 * means nothing here, and a comment event only knows the default branch. Tag mode uses
 * pr-N too.
 */
function getEntityBranch(context: GitHubContext): string | undefined {
  if (!isEntityContext(context)) {
    return process.env.GITHUB_HEAD_REF;
  }
  if (!context.isPR) {
    return `issue-${context.entityNumber}`;
  }
  const head =
    "pull_request" in context.payload
      ? context.payload.pull_request.head
      : undefined;
  const isSameRepository =
    head?.repo?.full_name?.toLowerCase() ===
    context.repository.full_name.toLowerCase();
  return isSameRepository && head ? head.ref : `pr-${context.entityNumber}`;
}

/**
 * Adds repository context to the workflow's prompt. Text after a slash command would
 * become its arguments, so a command stays as it is.
 */
export function createAgentPrompt({
  inputs: { prompt },
  repository: { full_name: repository },
}: GitHubContext): string {
  if (!prompt) return `Repository: ${repository}`;
  if (prompt.trimStart().startsWith("/")) return prompt;
  return `${prompt}\n\nThis workflow runs in the GitHub repository ${repository}. If your task belongs in another repository, take its name from your instructions. Never guess a repository's name. When you open an issue, name its repository explicitly, because gh's default and the project's docs can point to a public upstream.`;
}

/**
 * Prepares the agent mode execution context.
 *
 * Agent mode runs whenever an explicit prompt is provided in the workflow configuration.
 * It bypasses the standard @claude mention checking and comment tracking used by tag mode,
 * providing direct access to Claude Code for automation workflows.
 */
export async function prepareAgentMode({
  context,
  octokit,
  githubToken,
}: {
  context: GitHubContext;
  octokit: Octokits;
  githubToken: string;
}) {
  // Check if actor is human (prevents bot-triggered loops)
  await checkHumanActor(octokit.rest, context);

  // Configure git authentication for agent mode (same as tag mode)
  // SSH signing takes precedence if provided
  const useSshSigning = !!context.inputs.sshSigningKey;
  const useApiCommitSigning = context.inputs.useCommitSigning && !useSshSigning;

  if (useSshSigning) {
    // Setup SSH signing for commits
    await setupSshSigning(context.inputs.sshSigningKey);

    // Still configure git auth for push operations (user/email and remote URL)
    const user = {
      login: context.inputs.botName,
      id: parseInt(context.inputs.botId),
    };
    try {
      await configureGitAuth(githubToken, context, user);
    } catch (error) {
      console.error("Failed to configure git authentication:", error);
      // Continue anyway - git operations may still work with default config
    }
  } else if (!useApiCommitSigning) {
    // Use bot_id and bot_name from inputs directly
    const user = {
      login: context.inputs.botName,
      id: parseInt(context.inputs.botId),
    };

    try {
      // Use the shared git configuration function
      await configureGitAuth(githubToken, context, user);
    } catch (error) {
      console.error("Failed to configure git authentication:", error);
      // Continue anyway - git operations may still work with default config
    }
  } else {
    // Commits go through the GitHub API, so no git user setup is needed, but
    // the credential actions/checkout left in git config should still be
    // replaced with the action's own.
    try {
      await replaceCheckoutCredentials(githubToken, context);
    } catch (error) {
      console.error("Failed to configure git credentials:", error);
      // Continue anyway - git operations may still work with default config
    }
  }

  // Create prompt directory. Clear any stale files from a prior invocation first —
  // see src/create-prompt/index.ts for context (non-ephemeral self-hosted runners
  // do not reliably honor the RUNNER_TEMP cleanup contract).
  const promptDir = `${process.env.RUNNER_TEMP || "/tmp"}/claude-prompts`;
  await rm(promptDir, { recursive: true, force: true });
  await mkdir(promptDir, { recursive: true });

  await writeFile(`${promptDir}/claude-prompt.txt`, createAgentPrompt(context));

  // Parse allowed tools from user's claude_args
  const userClaudeArgs = process.env.CLAUDE_ARGS || "";
  const allowedTools = parseAllowedTools(userClaudeArgs);

  // Check for branch info from environment variables (useful for auto-fix workflows)
  const claudeBranch = process.env.CLAUDE_BRANCH || undefined;
  const defaultBranch = context.repository.default_branch || "main";
  const baseBranch = context.inputs.baseBranch || defaultBranch;

  // Detect current branch from GitHub environment
  const currentBranch =
    claudeBranch ||
    getEntityBranch(context) ||
    process.env.GITHUB_REF_NAME ||
    defaultBranch;

  // Get our GitHub MCP servers config
  const ourMcpConfig = await prepareMcpConfig({
    githubToken,
    owner: context.repository.owner,
    repo: context.repository.repo,
    branch: currentBranch,
    baseBranch: baseBranch,
    claudeCommentId: undefined, // No tracking comment in agent mode
    allowedTools,
    mode: "agent",
    context,
  });

  // Build final claude_args with multiple --mcp-config flags. The user's come last,
  // so another --permission-mode there wins.
  let claudeArgs = defaultsToAutoMode() ? "--permission-mode auto" : "";

  // Add our GitHub servers config if we have any
  const ourConfig = JSON.parse(ourMcpConfig);
  if (ourConfig.mcpServers && Object.keys(ourConfig.mcpServers).length > 0) {
    const escapedOurConfig = ourMcpConfig.replace(/'/g, "'\\''");
    claudeArgs = `${claudeArgs} --mcp-config '${escapedOurConfig}'`;
  }

  // Append user's claude_args (which may have more --mcp-config flags)
  claudeArgs = `${claudeArgs} ${userClaudeArgs}`.trim();

  return {
    commentId: undefined,
    branchInfo: {
      baseBranch: baseBranch,
      currentBranch: baseBranch, // Use base branch as current when creating new branch
      claudeBranch: claudeBranch,
    },
    mcpConfig: ourMcpConfig,
    claudeArgs,
  };
}
