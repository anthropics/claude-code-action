#!/usr/bin/env bun

/**
 * Unified entrypoint for the Claude Code Action.
 * Merges all previously separate action.yml steps (prepare, install, run, cleanup)
 * into a single TypeScript orchestrator.
 */

import "./start-directory"; // first
import * as core from "@actions/core";
import { delimiter, dirname, resolve } from "path";
import { spawn } from "child_process";
import { appendFile } from "fs/promises";
import { existsSync, readFileSync } from "fs";
import { setupGitHubToken, WorkflowValidationSkipError } from "../github/token";
import {
  checkBotActorPullRequestAuthor,
  checkWritePermissions,
} from "../github/validation/permissions";
import { checkHumanActor } from "../github/validation/actor";
import {
  isCommentOnRefusedForkPr,
  isRefusedForkEvent,
} from "../github/validation/fork-pr";
import { getUntrustedPrDisallowedTools } from "../github/validation/untrusted-pr";
import { createOctokit } from "../github/api/client";
import type { Octokits } from "../github/api/client";
import {
  parseGitHubContext,
  isEntityContext,
  isPullRequestEvent,
  isPullRequestReviewEvent,
  isPullRequestReviewCommentEvent,
  isWorkflowRunEvent,
} from "../github/context";
import type { GitHubContext } from "../github/context";
import { detectMode } from "../modes/detector";
import { prepareTagMode } from "../modes/tag";
import { prepareAgentMode } from "../modes/agent";
import {
  checkContainsTrigger,
  isModeration,
} from "../github/validation/trigger";
import {
  actionDenyRules,
  clearSessionState,
  disableGitPrograms,
  hideGitTokens,
  isSameOrInside,
  mixHomeDenyRules,
  pinRestoredPaths,
  prepareGitForSession,
  snapshotSessionFiles,
  tokenFileDenyRules,
} from "../github/operations/session-guard";
import { refuseGitProgramsInCheckout } from "../github/operations/git-programs";
import { chooseConfigBranch } from "../github/operations/config-branch";
import {
  fetchBranch,
  keepHeadHistory,
  restoreConfigFromBase,
} from "../github/operations/restore-config";
import {
  restoreToolConfigFromBase,
  toolConfigDenyRules,
} from "../github/operations/tool-config";
import {
  namedConfigPaths,
  refuseWorktree,
  restoreConfigPathsFromBase,
} from "../github/operations/config-paths";
import { validateBranchName } from "../github/operations/branch";
import type { BranchInfo } from "../github/operations/branch";
import { collectActionInputsPresence } from "./collect-inputs";
import { postBufferedInlineComments } from "./post-buffered-inline-comments";
import { updateCommentLink } from "./update-comment-link";
import { formatTurnsFromData } from "./format-turns";
import type { Turn } from "./format-turns";
import { redactSecrets } from "../github/utils/sanitizer";
// Base-action imports (used directly instead of subprocess)
import { setupWorkloadIdentity } from "../../base-action/src/workload-identity";
import type { WorkloadIdentityHandle } from "../../base-action/src/workload-identity";
import { validateEnvironmentVariables } from "../../base-action/src/validate-env";
import { setupClaudeCodeSettings } from "../../base-action/src/setup-claude-code-settings";
import { installPlugins } from "../../base-action/src/install-plugins";
import { preparePrompt } from "../../base-action/src/prepare-prompt";
import { onCancel } from "../../base-action/src/cancel";
import { GITHUB_SERVER_URL } from "../github/api/config";
import { findProgramsOnPathOnly } from "../../base-action/src/program-lookup";
import { escapeConsoleOutput } from "../../base-action/src/log";
import { readPrivateEnv } from "../../base-action/src/private-env";
import { signingKeyDenyRules } from "../github/operations/git-config";
import { runClaude } from "../../base-action/src/run-claude";
import type { ClaudeRunResult } from "../../base-action/src/run-claude-sdk";
import { setExecutionFileOutputIfPresent } from "../../base-action/src/execution-file";

// Exported for unit testing. `set -o pipefail` makes curl's non-zero exit
// propagate through the pipe so the install retry logic actually triggers
// on 429/403 instead of silently succeeding (see #1136).
export function buildInstallCommand(version: string): string {
  return `set -o pipefail; curl -fsSL https://claude.ai/install.sh | bash -s -- ${version}`;
}

// The limits base-action/action.yml applies when `timeout` is available.
const INSTALL_TIMEOUT_MS = 120_000;
const INSTALL_KILL_GRACE_MS = 10_000;

/**
 * Run the install pipeline with a deadline, so a stalled download fails into
 * the retry loop instead of hanging until the job times out.
 *
 * The pipeline gets its own process group because signalling only `bash` would
 * leave `curl` and the installer running alongside the next attempt.
 */
export function runInstallCommand(
  command: string,
  timeoutMs: number = INSTALL_TIMEOUT_MS,
  killGraceMs: number = INSTALL_KILL_GRACE_MS,
): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const useProcessGroup = process.platform !== "win32";
    const child = spawn("bash", ["-c", command], {
      stdio: "inherit",
      detached: useProcessGroup,
    });

    const signalInstall = (signal: NodeJS.Signals) => {
      try {
        if (useProcessGroup && child.pid) {
          process.kill(-child.pid, signal);
        } else {
          child.kill(signal);
        }
      } catch {
        // The process group has already exited.
      }
    };

    let timedOut = false;
    let receivedSignal: NodeJS.Signals | undefined;
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    const terminate = (signal: NodeJS.Signals) => {
      signalInstall(signal);
      killTimer ??= setTimeout(() => signalInstall("SIGKILL"), killGraceMs);
    };

    const deadline = setTimeout(() => {
      timedOut = true;
      terminate("SIGTERM");
    }, timeoutMs);

    // The detached group no longer receives signals sent to Bun's own group, so
    // pass them on. Bun stays alive until the group has exited so the SIGKILL
    // escalation can run, then cleanup() re-raises the signal.
    const forwardedSignals: NodeJS.Signals[] = useProcessGroup
      ? ["SIGINT", "SIGTERM", "SIGHUP"]
      : [];
    const onSignal = (signal: NodeJS.Signals) => {
      receivedSignal = signal;
      clearTimeout(deadline);
      terminate(signal);
    };
    for (const signal of forwardedSignals) {
      process.on(signal, onSignal);
    }

    const cleanup = () => {
      clearTimeout(deadline);
      clearTimeout(killTimer);
      for (const signal of forwardedSignals) {
        process.off(signal, onSignal);
      }
      if (receivedSignal) {
        process.kill(process.pid, receivedSignal);
      }
    };

    child.on("close", (code) => {
      if (timedOut || receivedSignal) {
        // bash can exit while a descendant ignores the signal.
        signalInstall("SIGKILL");
      }
      cleanup();
      if (timedOut) {
        // Exit 0 after the deadline may be a SIGTERM handler, not a finished
        // install.
        reject(new Error(`Install timed out after ${timeoutMs}ms`));
      } else if (code === 0) {
        resolve();
      } else {
        reject(new Error(`Install failed with exit code ${code}`));
      }
    });
    child.on("error", (error) => {
      cleanup();
      reject(error);
    });
  });
}

/**
 * Install Claude Code CLI, handling retry logic and custom executable paths.
 * Returns the absolute path to the claude executable.
 */
export async function installClaudeCode(
  installTimeoutMs?: number,
): Promise<string> {
  const customExecutable = process.env.PATH_TO_CLAUDE_CODE_EXECUTABLE;
  if (customExecutable) {
    if (/[\x00-\x1f\x7f]/.test(customExecutable)) {
      throw new Error(
        "PATH_TO_CLAUDE_CODE_EXECUTABLE contains control characters (e.g. newlines), which is not allowed",
      );
    }
    console.log(`Using custom Claude Code executable: ${customExecutable}`);
    // A directory in the checkout stays off PATH. For a bare name, that would be the
    // checkout itself, though the name is found on PATH already.
    if (isSameOrInside(resolve(customExecutable), process.cwd())) {
      return customExecutable;
    }
    const claudeDir = dirname(customExecutable);
    // Add to PATH by appending to GITHUB_PATH
    const githubPath = process.env.GITHUB_PATH;
    if (githubPath) {
      await appendFile(githubPath, `${claudeDir}\n`);
    }
    // Also add to current process PATH
    process.env.PATH = `${claudeDir}${delimiter}${process.env.PATH}`;
    return customExecutable;
  }

  const claudeCodeVersion = "2.1.357";
  console.log(`Installing Claude Code v${claudeCodeVersion}...`);

  for (let attempt = 1; attempt <= 3; attempt++) {
    console.log(`Installation attempt ${attempt}...`);
    try {
      await runInstallCommand(
        buildInstallCommand(claudeCodeVersion),
        installTimeoutMs,
      );
      console.log("Claude Code installed successfully");
      // Add to PATH
      const homeBin = `${process.env.HOME}/.local/bin`;
      const githubPath = process.env.GITHUB_PATH;
      if (githubPath) {
        await appendFile(githubPath, `${homeBin}\n`);
      }
      process.env.PATH = `${homeBin}${delimiter}${process.env.PATH}`;
      return `${homeBin}/claude`;
    } catch (error) {
      if (attempt === 3) {
        throw new Error(
          `Failed to install Claude Code after 3 attempts: ${error}`,
        );
      }
      console.log(`Installation failed, retrying: ${error}`);
      await new Promise((resolve) => setTimeout(resolve, 5000));
    }
  }
  throw new Error("unreachable");
}

/**
 * Write the step summary from Claude's execution output file.
 */
async function writeStepSummary(executionFile: string): Promise<void> {
  const summaryFile = process.env.GITHUB_STEP_SUMMARY;
  if (!summaryFile) return;

  try {
    const fileContent = readFileSync(executionFile, "utf-8");
    const data: Turn[] = JSON.parse(fileContent);
    const markdown = formatTurnsFromData(data);
    await appendFile(summaryFile, markdown);
    console.log("Successfully formatted Claude Code report");
  } catch (error) {
    console.error(`Failed to format output: ${error}`);
    // Fall back to raw JSON
    try {
      let fallback = "## Claude Code Report (Raw Output)\n\n";
      fallback +=
        "Failed to format output (please report). Here's the raw JSON:\n\n";
      fallback += "```json\n";
      fallback += redactSecrets(readFileSync(executionFile, "utf-8"));
      fallback += "\n```\n";
      await appendFile(summaryFile, fallback);
    } catch {
      console.error("Failed to write raw output to step summary");
    }
  }
}

const FORK_REFUSED =
  "Skipped, because allow_fork_prs is not true and this pull request or workflow run is from a fork. To allow forks, read 'Pull requests from forks' in docs/security.md in anthropics/claude-code-action, then set allow_fork_prs: \"true\".";

async function run() {
  // Bun has read this by now, and it's only for the action's own scripts
  delete process.env.BUN_RUNTIME_TRANSPILER_CACHE_PATH;

  findProgramsOnPathOnly();

  let githubToken: string | undefined;
  let commentId: number | undefined;
  let claudeBranch: string | undefined;
  let baseBranch: string | undefined;
  let executionFile: string | undefined;
  let claudeSuccess = false;
  let prepareSuccess = true;
  let prepareError: string | undefined;
  let context: GitHubContext | undefined;
  let octokit: Octokits | undefined;
  let workloadIdentity: WorkloadIdentityHandle | undefined;
  // Paths reverted to the PR base branch, which cleanup must not commit back
  // onto the PR author's branch. Empty unless restoreConfigFromBase ran.
  let restoredConfigPaths: string[] = [];
  // Track whether we've completed prepare phase, so we can attribute errors correctly
  let prepareCompleted = false;
  // Set while a session could be running
  let restoreSessionFiles: (() => void) | undefined;
  let hadSession = false;
  let isFinishing = false;

  // Revoking the app token depends on this output. A session can write it, and what it
  // wrote is still there if the file could not be restored.
  const keepRevocationOn = () =>
    core.setOutput("skipped_due_to_workflow_validation_mismatch", "false");

  onCancel(
    [
      () => restoreSessionFiles?.(),
      () => restoreSessionFiles && keepRevocationOn(),
      // The step that revokes the app token reads it from here.
      () => githubToken && core.setOutput("github_token", githubToken),
      () => core.setOutput("branch_name", claudeBranch),
      // The same goes for this one.
      () => core.setOutput("conclusion", claudeSuccess ? "success" : "failure"),
      clearSessionState,
      () => workloadIdentity?.stop(),
    ],
    () => isFinishing,
  );

  try {
    // Phase 1: Prepare
    const actionInputsPresent = collectActionInputsPresence();
    context = parseGitHubContext();

    // A fork's event with no credentials is skipped before a token is needed. One that
    // has them goes through the actor checks first: a run those refuse must fail, as
    // later steps in the job could use the credentials. pull_request_target and
    // workflow_run always have them. Other events from forks can have them only in a
    // private repository, depending on its settings.
    const isRefusedFork = isRefusedForkEvent(context);
    const hasRepositoryCredentials =
      isWorkflowRunEvent(context) ||
      process.env.GITHUB_EVENT_NAME === "pull_request_target" ||
      ((context.payload.repository as { private?: boolean } | undefined)
        ?.private === true &&
        !!(
          process.env.OVERRIDE_GITHUB_TOKEN ||
          process.env.ACTIONS_ID_TOKEN_REQUEST_URL ||
          process.env.ANTHROPIC_API_KEY ||
          process.env.CLAUDE_CODE_OAUTH_TOKEN
        ));
    if (isRefusedFork && !hasRepositoryCredentials) {
      core.warning(FORK_REFUSED);
      return;
    }

    const modeName = detectMode(context);
    console.log(
      `Auto-detected mode: ${modeName} for event: ${context.eventName}`,
    );

    try {
      githubToken = await setupGitHubToken();
    } catch (error) {
      if (error instanceof WorkflowValidationSkipError) {
        core.setOutput("skipped_due_to_workflow_validation_mismatch", "true");
        console.log("Exiting due to workflow validation skip");
        return;
      }
      throw error;
    }

    octokit = createOctokit(githubToken);

    // Set GITHUB_TOKEN and GH_TOKEN in process env for downstream usage
    process.env.GITHUB_TOKEN = githubToken;
    process.env.GH_TOKEN = githubToken;

    // Check write permissions for entity contexts, and for workflow_run
    // events, whose upstream run may have been started by an actor without
    // write access (e.g. the author of a fork pull request)
    if (isEntityContext(context) || isWorkflowRunEvent(context)) {
      const hasWritePermissions = await checkWritePermissions(
        octokit.rest,
        context,
        context.inputs.allowedNonWriteUsers,
        !!process.env.OVERRIDE_GITHUB_TOKEN,
      );
      if (!hasWritePermissions) {
        throw new Error(
          "Actor does not have write permissions to the repository",
        );
      }
    }

    // Check trigger conditions
    const containsTrigger =
      modeName === "tag"
        ? isEntityContext(context) && checkContainsTrigger(context)
        : !!context.inputs?.prompt &&
          !(isEntityContext(context) && isModeration(context));
    console.log(`Mode: ${modeName}`);
    console.log(`Trigger result: ${containsTrigger}`);

    if (!containsTrigger) {
      console.log("No trigger found, skipping remaining steps");
      core.setOutput("github_token", githubToken);
      return;
    }

    const { rest } = octokit;
    const checkAuthorForBot = async (context: GitHubContext) => {
      const isAllowed = await checkBotActorPullRequestAuthor(
        rest,
        context,
        context.inputs.allowedNonWriteUsers,
        !!process.env.OVERRIDE_GITHUB_TOKEN,
      );
      if (!isAllowed) {
        throw new Error(
          "A bot acted on this pull request, but its author does not have write access",
        );
      }
    };
    if (isPullRequestEvent(context)) await checkAuthorForBot(context);

    // Before the action checks anything out
    if (
      isRefusedFork ||
      (await isCommentOnRefusedForkPr(octokit.rest, context))
    ) {
      // Prepare would have refused a bot that isn't allowed
      await checkHumanActor(octokit.rest, context);
      core.warning(FORK_REFUSED);
      return;
    }

    // Bots comment on and review refused forks too, and those runs are only skipped.
    if (!isPullRequestEvent(context)) await checkAuthorForBot(context);

    // Run prepare
    // Commands that run checkout code are denied on PRs from authors without write
    // access. Hooks go off here, before the action checks out such a PR's head, and
    // keep running for trusted authors, whose repositories may rely on them.
    const untrustedPrDisallowedTools = isEntityContext(context)
      ? await getUntrustedPrDisallowedTools(octokit.rest, context)
      : [];
    const hooksOff = untrustedPrDisallowedTools.length > 0;
    disableGitPrograms({ hooks: hooksOff });
    clearSessionState();

    console.log(
      `Preparing with mode: ${modeName} for event: ${context.eventName}`,
    );
    const prepareResult =
      modeName === "tag"
        ? await prepareTagMode({
            context,
            octokit,
            githubToken,
            isUntrustedPr: hooksOff,
          })
        : await prepareAgentMode({ context, octokit, githubToken });

    commentId = prepareResult.commentId;
    claudeBranch = prepareResult.branchInfo.claudeBranch;
    baseBranch = prepareResult.branchInfo.baseBranch;
    if (hooksOff) refuseWorktree(prepareResult.claudeArgs);
    // Tag mode sets claudeBranch only when it branched from the base instead of
    // checking out the PR's head, as for a closed or merged PR.
    const checkedOutPrHead = modeName !== "tag" || !claudeBranch;
    const isUntrustedCheckout =
      checkedOutPrHead && untrustedPrDisallowedTools.length > 0;
    // Tag mode does this before the checkout too, which can then add files that git's
    // config names.
    if (isUntrustedCheckout) refuseGitProgramsInCheckout();
    prepareCompleted = true;

    // Only for what is above. Claude and the plugins don't need these: the action has
    // given git, gh and the MCP servers the tokens that they use.
    delete process.env.DEFAULT_WORKFLOW_TOKEN;
    delete process.env.OVERRIDE_GITHUB_TOKEN;
    delete process.env.SSH_SIGNING_KEY;

    // Phase 2: Install Claude Code CLI
    const claudeExecutable = await installClaudeCode();

    // Phase 3: Run Claude (import base-action directly)
    // Set env vars needed by the base-action code
    process.env.INPUT_ACTION_INPUTS_PRESENT = actionInputsPresent;
    process.env.CLAUDE_CODE_ACTION = "1";
    process.env.DETAILED_PERMISSION_MESSAGES = "1";

    // When workload identity federation is configured, fetch the GitHub OIDC
    // identity token and expose it to the CLI before validating auth env vars.
    workloadIdentity = await setupWorkloadIdentity();

    validateEnvironmentVariables();

    let restoredToolConfig: string[] = [];
    let configPathDenyRules: string[] = [];

    // On PRs, .claude/ and .mcp.json in the checkout are attacker-controlled.
    // Restore them from a trusted branch before the CLI reads them.
    //
    // We read pull_request.base.ref from the payload directly because agent
    // mode's branchInfo.baseBranch defaults to the repo's default branch rather
    // than the PR's actual target (agent/index.ts). For issue_comment on a PR the payload
    // lacks base.ref, so we fall back to the mode-provided value — tag mode
    // fetches it from GraphQL; agent mode on issue_comment is an edge case
    // that at worst restores from the wrong trusted branch (still secure).
    if (isEntityContext(context) && context.isPR) {
      let restoreBase = baseBranch;
      if (
        isPullRequestEvent(context) ||
        isPullRequestReviewEvent(context) ||
        isPullRequestReviewCommentEvent(context)
      ) {
        restoreBase = context.payload.pull_request.base.ref;
        validateBranchName(restoreBase);
      }
      if (restoreBase) {
        const { isFork }: BranchInfo = prepareResult.branchInfo;
        const configBranch = chooseConfigBranch(
          context,
          restoreBase,
          untrustedPrDisallowedTools.length > 0,
          isFork,
        );
        const isOtherBranch = configBranch !== restoreBase;
        if (isOtherBranch) {
          core.warning(
            `Claude's config comes from ${configBranch}, not from the base branch ${restoreBase}, because the pull request's author is not confirmed to have write access. See docs/security.md in anthropics/claude-code-action.`,
          );
        }
        const restoreHeadHistory = isOtherBranch
          ? keepHeadHistory()
          : undefined;
        restoredConfigPaths = restoreConfigFromBase(configBranch);
        // Before plugins are installed, which can already start package managers here.
        if (isUntrustedCheckout) {
          restoredToolConfig = restoreToolConfigFromBase(configBranch);
          const configPaths = restoreConfigPathsFromBase(
            configBranch,
            namedConfigPaths(prepareResult.claudeArgs),
          );
          configPathDenyRules = configPaths.denyRules;
          restoredConfigPaths.push(
            ...restoredToolConfig,
            ...configPaths.replaced,
          );
        }
        if (isOtherBranch) {
          // A branch from the base has none of the pull request's version of them.
          if (checkedOutPrHead) pinRestoredPaths(restoredConfigPaths);
          // Claude still compares the pull request with its base.
          restoreHeadHistory?.();
          fetchBranch(restoreBase);
        }
      }
    }

    await setupClaudeCodeSettings(process.env.INPUT_SETTINGS);

    await installPlugins(
      process.env.INPUT_PLUGIN_MARKETPLACES,
      process.env.INPUT_PLUGINS,
      claudeExecutable,
    );

    const promptFile =
      process.env.INPUT_PROMPT_FILE ||
      `${process.env.RUNNER_TEMP}/claude-prompts/claude-prompt.txt`;
    const promptConfig = await preparePrompt({
      prompt: "",
      promptFile,
    });

    // Passed separately because text added to claudeArgs can be lost: a comment at
    // the end of the user's claude_args would swallow it.
    const disallowedTools = [
      ...mixHomeDenyRules(),
      ...tokenFileDenyRules(workloadIdentity?.tokenFile),
      ...actionDenyRules(),
      ...(isUntrustedCheckout
        ? [
            ...untrustedPrDisallowedTools,
            ...toolConfigDenyRules(restoredToolConfig),
            ...configPathDenyRules,
          ]
        : []),
      ...signingKeyDenyRules(),
    ];

    // A hook runs in the session's current directory, and only the repository root's tool
    // config comes from the base branch. This keeps Bash from moving the session.
    if (isUntrustedCheckout) {
      process.env.CLAUDE_BASH_MAINTAIN_PROJECT_WORKING_DIR = "1";
    }

    const sessionToken = githubToken;
    const { allowedBots } = context.inputs;
    restoreSessionFiles = snapshotSessionFiles(() => {
      // First, because git may not find a bare repository after the other.
      const undo = hideGitTokens(
        sessionToken,
        new URL(GITHUB_SERVER_URL).origin,
        {
          hasOwnHelper: !!(process.env.ALLOWED_NON_WRITE_USERS || allowedBots),
        },
      );
      prepareGitForSession({ hooks: hooksOff });
      return undo;
    });

    let claudeResult: ClaudeRunResult;
    hadSession = true;
    try {
      claudeResult = await runClaude(promptConfig.path, {
        claudeArgs: prepareResult.claudeArgs,
        disallowedTools: disallowedTools.join(","),
        appendSystemPrompt: process.env.APPEND_SYSTEM_PROMPT,
        model: process.env.ANTHROPIC_MODEL,
        pathToClaudeCodeExecutable: claudeExecutable,
        showFullOutput: process.env.INPUT_SHOW_FULL_OUTPUT,
        // Tag mode has no allow rules for file edits, so it needs a mode that allows them.
        ...(modeName === "tag" && { fallbackPermissionMode: "acceptEdits" }),
      });
    } finally {
      restoreSessionFiles();
      // The action's own git commands from here on hold the job's credentials,
      // and the session could have edited a tracked hook.
      disableGitPrograms({ hooks: true });
      keepRevocationOn();
      restoreSessionFiles = undefined;
    }

    claudeSuccess = claudeResult.conclusion === "success";
    executionFile = claudeResult.executionFile;

    // Set action-level outputs
    if (claudeResult.executionFile) {
      core.setOutput("execution_file", claudeResult.executionFile);
    }
    if (claudeResult.sessionId) {
      core.setOutput("session_id", claudeResult.sessionId);
    }
    if (claudeResult.structuredOutput) {
      core.setOutput("structured_output", claudeResult.structuredOutput);
    }
    core.setOutput("conclusion", claudeResult.conclusion);
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    executionFile ??= setExecutionFileOutputIfPresent();
    // Only mark as prepare failure if we haven't completed the prepare phase
    if (!prepareCompleted) {
      prepareSuccess = false;
      prepareError = errorMessage;
    }
    core.setFailed(`Action failed with error: ${redactSecrets(errorMessage)}`);
  } finally {
    // Phase 4: Cleanup (always runs)
    isFinishing = true;
    clearSessionState();

    // Stop refreshing the workload identity token file and delete the token
    // material so it doesn't outlive this step
    workloadIdentity?.stop();

    // Update tracking comment
    if (
      commentId &&
      context &&
      isEntityContext(context) &&
      githubToken &&
      octokit
    ) {
      try {
        await updateCommentLink({
          commentId,
          githubToken,
          claudeBranch,
          baseBranch: baseBranch || context.repository.default_branch || "main",
          triggerUsername: context.actor,
          context,
          octokit,
          claudeSuccess,
          outputFile: executionFile,
          prepareSuccess,
          prepareError,
          useCommitSigning: context.inputs.useCommitSigning,
          restoredConfigPaths,
        });
      } catch (error) {
        console.error("Error updating comment with job link:", error);
      }
    }

    // Write step summary (unless display_report is set to false)
    if (
      executionFile &&
      existsSync(executionFile) &&
      process.env.DISPLAY_REPORT !== "false"
    ) {
      await writeStepSummary(executionFile);
    }

    // Set remaining action-level outputs
    core.setOutput("branch_name", claudeBranch);
    core.setOutput("github_token", githubToken);

    // Last, because the step that revokes the app token needs the outputs. This isn't a
    // step of its own, so that only the run step is given the API key.
    if (hadSession && context?.inputs.classifyInlineComments && githubToken) {
      try {
        await postBufferedInlineComments({ context, githubToken });
      } catch (error) {
        core.setFailed(
          `Posting buffered inline comments failed: ${redactSecrets(String(error))}`,
        );
      }
    }
  }
}

if (import.meta.main) {
  escapeConsoleOutput();
  readPrivateEnv();
  run();
}
