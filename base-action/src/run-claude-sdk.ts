import * as core from "@actions/core";
import { readFile, access } from "fs/promises";
import { dirname, join } from "path";
import { query } from "@anthropic-ai/claude-agent-sdk";
import type {
  SDKMessage,
  SDKResultMessage,
  SDKUserMessage,
} from "@anthropic-ai/claude-agent-sdk";
import type { ParsedSdkOptions } from "./parse-sdk-options";
import { writeExecutionFile } from "./execution-file";

export type ClaudeRunResult = {
  executionFile?: string;
  sessionId?: string;
  conclusion: "success" | "failure";
  structuredOutput?: string;
};

/** Filename for the user request file, written by prompt generation */
const USER_REQUEST_FILENAME = "claude-user-request.txt";

/**
 * Check if a file exists
 */
async function fileExists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

/**
 * Creates a prompt configuration for the SDK.
 * If a user request file exists alongside the prompt file, returns a multi-block
 * SDKUserMessage that enables slash command processing in the CLI.
 * Otherwise, returns the prompt as a simple string, or as a single-block message
 * when the session has to take control requests. Those need its input open, and
 * the SDK closes it once the prompt ends, so the prompt then waits for holdOpenUntil.
 */
async function createPromptConfig(
  promptPath: string,
  showFullOutput: boolean,
  holdOpenUntil?: Promise<void>,
): Promise<string | AsyncIterable<SDKUserMessage>> {
  const promptContent = await readFile(promptPath, "utf-8");

  // Check for user request file in the same directory
  const userRequestPath = join(dirname(promptPath), USER_REQUEST_FILENAME);
  const hasUserRequest = await fileExists(userRequestPath);

  if (!hasUserRequest) {
    // No user request file - use simple string prompt
    if (!holdOpenUntil) return promptContent;
    return (async function* (): AsyncGenerator<SDKUserMessage> {
      yield {
        type: "user",
        session_id: "",
        message: {
          role: "user",
          content: [{ type: "text", text: promptContent }],
        },
        parent_tool_use_id: null,
      };
      await holdOpenUntil;
    })();
  }

  // User request file exists - create multi-block message
  const userRequest = await readFile(userRequestPath, "utf-8");
  if (showFullOutput) {
    console.log("Using multi-block message with user request:", userRequest);
  } else {
    console.log("Using multi-block message with user request (content hidden)");
  }

  // Create an async generator that yields a single multi-block message
  // The context/instructions go first, then the user's actual request last
  // This allows the CLI to detect and process slash commands in the user request
  async function* createMultiBlockMessage(): AsyncGenerator<SDKUserMessage> {
    yield {
      type: "user",
      session_id: "",
      message: {
        role: "user",
        content: [
          { type: "text", text: promptContent }, // Instructions + GitHub context
          { type: "text", text: userRequest }, // User's request (may be a slash command)
        ],
      },
      parent_tool_use_id: null,
    };
    await holdOpenUntil;
  }

  return createMultiBlockMessage();
}

type ModelUsageSummary = Record<
  string,
  {
    contextWindow: number;
    maxOutputTokens: number;
  }
>;

/**
 * Keep resolved model limits visible without exposing token usage or cost details.
 */
function sanitizeModelUsage(
  modelUsage: SDKResultMessage["modelUsage"] | undefined,
): ModelUsageSummary | undefined {
  if (!modelUsage) {
    return undefined;
  }

  return Object.fromEntries(
    Object.entries(modelUsage).map(([model, usage]) => [
      model,
      {
        contextWindow: usage.contextWindow,
        maxOutputTokens: usage.maxOutputTokens,
      },
    ]),
  );
}

/**
 * Sanitizes SDK output to match CLI sanitization behavior
 */
function sanitizeSdkOutput(
  message: SDKMessage,
  showFullOutput: boolean,
): string | null {
  if (showFullOutput) {
    return JSON.stringify(message, null, 2);
  }

  // System initialization - safe to show
  if (message.type === "system" && message.subtype === "init") {
    return JSON.stringify(
      {
        type: "system",
        subtype: "init",
        message: "Claude Code initialized",
        model: "model" in message ? message.model : "unknown",
      },
      null,
      2,
    );
  }

  // Result messages - show sanitized summary
  if (message.type === "result") {
    const resultMsg = message as SDKResultMessage;
    return JSON.stringify(
      {
        type: "result",
        subtype: resultMsg.subtype,
        is_error: resultMsg.is_error,
        duration_ms: resultMsg.duration_ms,
        num_turns: resultMsg.num_turns,
        total_cost_usd: resultMsg.total_cost_usd,
        permission_denials_count: resultMsg.permission_denials?.length ?? 0,
        modelUsage: sanitizeModelUsage(resultMsg.modelUsage),
      },
      null,
      2,
    );
  }

  // Suppress other message types in non-full-output mode
  return null;
}

/**
 * Run Claude using the Agent SDK
 */
export async function runClaudeWithSdk(
  promptPath: string,
  {
    sdkOptions,
    showFullOutput,
    hasJsonSchema,
    fallbackPermissionMode,
    timeoutMs,
  }: ParsedSdkOptions,
): Promise<ClaudeRunResult> {
  // Create prompt configuration - may be a string or multi-block message
  let releasePrompt = () => {};
  const promptHeldOpen = new Promise<void>((resolve) => {
    releasePrompt = resolve;
  });
  const prompt = await createPromptConfig(
    promptPath,
    showFullOutput,
    fallbackPermissionMode ? promptHeldOpen : undefined,
  );

  if (!showFullOutput) {
    console.log(
      "Running Claude Code via SDK (full output hidden for security)...",
    );
    console.log(
      "Rerun in debug mode or enable `show_full_output: true` in your workflow file for full output.",
    );
  }

  console.log(`Running Claude with prompt from file: ${promptPath}`);
  // Log SDK options without env (which could contain sensitive data)
  const { env, extraArgs, ...optionsToLog } = sdkOptions;
  console.log("SDK options:", JSON.stringify(optionsToLog, null, 2));

  const messages: SDKMessage[] = [];
  let resultMessage: SDKResultMessage | undefined;

  // Bounds the whole session (including a hung tool call that never returns) rather than relying solely on the surrounding job's timeout-minutes. Unset applies no internal bound, matching previous behaviour.
  let timedOut = false;
  let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
  let queryOptions = sdkOptions;
  if (timeoutMs !== undefined) {
    const abortController = sdkOptions.abortController ?? new AbortController();
    queryOptions = { ...sdkOptions, abortController };
    timeoutHandle = setTimeout(() => {
      timedOut = true;
      releasePrompt();
      abortController.abort();
    }, timeoutMs);
  }

  try {
    const session = query({ prompt, options: queryOptions });
    for await (const message of session) {
      messages.push(message);

      if (message.type === "system" && message.subtype === "init") {
        // A session that can't use auto mode starts in Manual without an error.
        if (fallbackPermissionMode && message.permissionMode === "default") {
          core.warning(
            `Auto mode is not available for this run, for example because of its model. Using ${fallbackPermissionMode} instead.`,
          );
          try {
            await session.setPermissionMode(fallbackPermissionMode);
          } catch {
            core.warning(
              `Could not switch to ${fallbackPermissionMode}, so tool calls that need permission will be denied.`,
            );
          }
        }
        releasePrompt();
      }

      const sanitized = sanitizeSdkOutput(message, showFullOutput);
      if (sanitized) {
        console.log(sanitized);
      }

      if (message.type === "result") {
        resultMessage = message as SDKResultMessage;
        // The SDK's query() iterator should close itself after the
        // result message, but in some workflow contexts (notably
        // pull_request-triggered runs) it stays open indefinitely and
        // the for-await hangs until the workflow's timeout-minutes
        // kills the job. This causes the action to "succeed" inside
        // Claude (verdict posted, $cost recorded) but be reported as
        // cancelled with no execution-output.json written. Break
        // explicitly: by SDK contract no further messages follow a
        // result, so the break is safe.
        break;
      }
    }
  } catch (error) {
    if (timedOut) {
      console.error(
        `Claude Code session aborted: exceeded timeout_minutes (${String(timeoutMs)}ms) before producing a result`,
      );
      await writeExecutionFile(messages);
      throw new Error(
        `Claude Code session aborted after exceeding timeout_minutes (${String(timeoutMs)}ms)`,
      );
    }
    console.error("SDK execution error:", error);
    await writeExecutionFile(messages);
    throw new Error(`SDK execution error: ${error}`);
  } finally {
    if (timeoutHandle !== undefined) {
      clearTimeout(timeoutHandle);
    }
    releasePrompt();
  }

  const result: ClaudeRunResult = {
    conclusion: "failure",
  };

  const executionFile = await writeExecutionFile(messages);
  if (executionFile) {
    result.executionFile = executionFile;
  }

  // Extract session_id from system.init message
  const initMessage = messages.find(
    (m) => m.type === "system" && "subtype" in m && m.subtype === "init",
  );
  if (initMessage && "session_id" in initMessage && initMessage.session_id) {
    result.sessionId = initMessage.session_id as string;
    core.info(`Set session_id: ${result.sessionId}`);
  }

  if (timedOut && !resultMessage) {
    console.error(
      `Claude Code session aborted: exceeded timeout_minutes (${String(timeoutMs)}ms) before producing a result`,
    );
    throw new Error(
      `Claude Code session aborted after exceeding timeout_minutes (${String(timeoutMs)}ms)`,
    );
  }

  if (!resultMessage) {
    core.error("No result message received from Claude");
    throw new Error("No result message received from Claude");
  }

  if (
    resultMessage.subtype === "success" &&
    !resultMessage.is_error &&
    sdkOptions.maxTurns !== undefined &&
    resultMessage.num_turns > sdkOptions.maxTurns
  ) {
    const message = `Claude reported a successful result after ${resultMessage.num_turns} turns, exceeding the configured maximum of ${sdkOptions.maxTurns}`;
    core.error(message);
    throw new Error(message);
  }

  // subtype "success" with is_error:true means the run errored without producing
  // a real result — treat it as failure so CI does not show a misleading green check.
  const isSuccess =
    resultMessage.subtype === "success" && !resultMessage.is_error;
  result.conclusion = isSuccess ? "success" : "failure";

  // Handle structured output
  if (hasJsonSchema) {
    if (
      isSuccess &&
      "structured_output" in resultMessage &&
      resultMessage.structured_output
    ) {
      result.structuredOutput = JSON.stringify(resultMessage.structured_output);
      core.info(
        `Set structured_output with ${Object.keys(resultMessage.structured_output as object).length} field(s)`,
      );
    } else {
      core.setFailed(
        `--json-schema was provided but Claude did not return structured_output. Result subtype: ${resultMessage.subtype}`,
      );
      result.conclusion = "failure";
      throw new Error(
        `--json-schema was provided but Claude did not return structured_output. Result subtype: ${resultMessage.subtype}`,
      );
    }
  }

  if (!isSuccess) {
    if (resultMessage.subtype === "success" && resultMessage.is_error) {
      core.error(
        "Claude result reported subtype success with is_error:true (run did not complete successfully)",
      );
    }
    if ("errors" in resultMessage && resultMessage.errors) {
      core.error(`Execution failed: ${resultMessage.errors.join(", ")}`);
    }
    throw new Error(
      `Claude execution failed: ${
        resultMessage.subtype === "success" && resultMessage.is_error
          ? "result is_error:true"
          : "errors" in resultMessage && resultMessage.errors
            ? resultMessage.errors.join(", ")
            : "unknown error"
      }`,
    );
  }

  return result;
}
