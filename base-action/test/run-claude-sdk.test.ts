#!/usr/bin/env bun

import { afterEach, describe, expect, mock, spyOn, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";
import type {
  SDKAssistantMessage,
  SDKResultError,
  SDKResultSuccess,
  SDKSystemMessage,
  SDKUserMessage,
} from "@anthropic-ai/claude-agent-sdk";
import type { ClaudeRunResult } from "../src/run-claude-sdk";

type InitMessage = Pick<
  SDKSystemMessage,
  "type" | "subtype" | "session_id" | "model"
>;

type ToolUseBlock = {
  type: "tool_use";
  id: string;
  name: string;
  input: Record<string, string>;
};

type ToolResultBlock = {
  type: "tool_result";
  tool_use_id: string;
  content: string;
};

type TextBlock = { type: "text"; text: string };

type AssistantBlock = Pick<
  SDKAssistantMessage,
  "type" | "parent_tool_use_id" | "session_id"
> & {
  message: {
    id: string;
    role: "assistant";
    content: [ToolUseBlock | TextBlock];
  };
};

type UserBlock = Pick<
  SDKUserMessage,
  "type" | "parent_tool_use_id" | "session_id"
> & {
  message: { role: "user"; content: [ToolResultBlock | TextBlock] };
};

type ResultFields =
  | "type"
  | "subtype"
  | "is_error"
  | "num_turns"
  | "duration_ms"
  | "total_cost_usd"
  | "permission_denials";

type SuccessResult = Pick<SDKResultSuccess, ResultFields>;

type MaxTurnsResult = Pick<SDKResultError, ResultFields | "errors">;

type TranscriptMessage =
  | InitMessage
  | AssistantBlock
  | UserBlock
  | SuccessResult
  | MaxTurnsResult;

type RunOutcome =
  | { conclusion: ClaudeRunResult["conclusion"] }
  | { rejection: string };

const sessionId = "session-123";

const init: InitMessage = {
  type: "system",
  subtype: "init",
  session_id: sessionId,
  model: "claude-opus-4-7",
};

function assistantBlock(
  messageId: string,
  block: ToolUseBlock | TextBlock,
  parentToolUseId: string | null,
): AssistantBlock {
  return {
    type: "assistant",
    parent_tool_use_id: parentToolUseId,
    session_id: sessionId,
    message: { id: messageId, role: "assistant", content: [block] },
  };
}

function userBlock(
  block: ToolResultBlock | TextBlock,
  parentToolUseId: string | null,
): UserBlock {
  return {
    type: "user",
    parent_tool_use_id: parentToolUseId,
    session_id: sessionId,
    message: { role: "user", content: [block] },
  };
}

function toolUse(id: string, name: string, input: Record<string, string>) {
  return { type: "tool_use", id, name, input } satisfies ToolUseBlock;
}

function toolResult(toolUseId: string, content: string) {
  return {
    type: "tool_result",
    tool_use_id: toolUseId,
    content,
  } satisfies ToolResultBlock;
}

function readRounds(
  prefix: string,
  toolCallsPerRound: readonly number[],
  parentToolUseId: string | null,
): TranscriptMessage[] {
  return toolCallsPerRound.flatMap((toolCalls, round) =>
    Array.from({ length: toolCalls }, (_, call): TranscriptMessage[] => {
      const id = `toolu_${prefix}${round}_${call}`;
      return [
        assistantBlock(
          `msg_${prefix}${round}`,
          toolUse(id, "Read", {
            file_path: `notes/${prefix}${round}-${call}.txt`,
          }),
          parentToolUseId,
        ),
        userBlock(toolResult(id, "file contents"), parentToolUseId),
      ];
    }).flat(),
  );
}

function successResult(mainToolResults: number): SuccessResult {
  return {
    type: "result",
    subtype: "success",
    is_error: false,
    num_turns: mainToolResults + 1,
    duration_ms: 1000,
    total_cost_usd: 0,
    permission_denials: [],
  };
}

function finishedRun(
  toolCallsPerRound: readonly number[],
): TranscriptMessage[] {
  return [
    init,
    ...readRounds("", toolCallsPerRound, null),
    assistantBlock(
      `msg_${toolCallsPerRound.length}`,
      { type: "text", text: "Done." },
      null,
    ),
    successResult(toolCallsPerRound.reduce((sum, calls) => sum + calls, 0)),
  ];
}

function turnLimitError(maxTurns: number): string {
  return `Reached maximum number of turns (${maxTurns})`;
}

function guardRejection(turns: number, maxTurns: number): RegExp {
  return new RegExp(`\\b${turns} turns\\b.*\\b${maxTurns}\\b`);
}

function runStoppedAtMaxTurns(maxTurns: number): TranscriptMessage[] {
  return [
    init,
    ...readRounds(
      "",
      Array.from({ length: maxTurns }, () => 1),
      null,
    ),
    {
      type: "result",
      subtype: "error_max_turns",
      is_error: true,
      num_turns: maxTurns + 1,
      duration_ms: 1000,
      total_cost_usd: 0,
      permission_denials: [],
      errors: [turnLimitError(maxTurns)],
    },
  ];
}

function runWithSubagent(subagentRounds: number): TranscriptMessage[] {
  const agentCall = "toolu_agent";
  return [
    init,
    assistantBlock(
      "msg_0",
      toolUse(agentCall, "Agent", {
        description: "Follow the notes",
        prompt: "Follow the chain of notes and report the last one.",
        subagent_type: "note-reader",
      }),
      null,
    ),
    userBlock(
      {
        type: "text",
        text: "Follow the chain of notes and report the last one.",
      },
      agentCall,
    ),
    ...readRounds(
      "sub_",
      Array.from({ length: subagentRounds }, () => 1),
      agentCall,
    ),
    userBlock(toolResult(agentCall, "The last note says done."), null),
    assistantBlock("msg_1", { type: "text", text: "Done." }, null),
    successResult(1),
  ];
}

function roundsWithToolCalls(rounds: number, doubledRounds: number): number[] {
  return Array.from({ length: rounds }, (_, round) =>
    round < doubledRounds ? 2 : 1,
  );
}

function roundsIn(transcript: readonly TranscriptMessage[]): {
  main: number;
  subagent: number;
} {
  const main = new Set<string>();
  const subagent = new Set<string>();
  for (const message of transcript) {
    if (message.type === "assistant") {
      (message.parent_tool_use_id === null ? main : subagent).add(
        message.message.id,
      );
    }
  }
  return { main: main.size, subagent: subagent.size };
}

describe("runClaudeWithSdk", () => {
  const originalRunnerTemp = process.env.RUNNER_TEMP;
  let tempDir: string | undefined;

  afterEach(async () => {
    if (tempDir) {
      await rm(tempDir, { recursive: true, force: true });
      tempDir = undefined;
    }
    process.env.RUNNER_TEMP = originalRunnerTemp;
  });

  test("writes the execution file when the SDK throws after yielding messages", async () => {
    const consoleErrorSpy = spyOn(console, "error").mockImplementation(
      () => {},
    );
    const consoleLogSpy = spyOn(console, "log").mockImplementation(() => {});

    tempDir = await mkdtemp(join(tmpdir(), "claude-sdk-"));
    process.env.RUNNER_TEMP = tempDir;

    const promptPath = join(tempDir, "prompt.txt");
    await writeFile(promptPath, "test prompt");

    const initMessage = {
      type: "system",
      subtype: "init",
      session_id: "session-123",
      model: "claude-sonnet-4-6",
    };

    mock.module("@anthropic-ai/claude-agent-sdk", () => ({
      query: async function* () {
        yield initMessage;
        throw new Error("Claude Code returned error_max_turns");
      },
    }));

    try {
      const { runClaudeWithSdk } = await import("../src/run-claude-sdk");

      await expect(
        runClaudeWithSdk(promptPath, {
          sdkOptions: {},
          showFullOutput: false,
          hasJsonSchema: false,
        }),
      ).rejects.toThrow("SDK execution error");

      const executionFile = join(tempDir, "claude-execution-output.json");
      await expect(readFile(executionFile, "utf-8")).resolves.toBe(
        JSON.stringify([initMessage], null, 2),
      );
    } finally {
      consoleErrorSpy.mockRestore();
      consoleLogSpy.mockRestore();
    }
  });

  test("logs resolved model limits without exposing token usage", async () => {
    const consoleLogSpy = spyOn(console, "log").mockImplementation(() => {});

    tempDir = await mkdtemp(join(tmpdir(), "claude-sdk-"));
    process.env.RUNNER_TEMP = tempDir;

    const promptPath = join(tempDir, "prompt.txt");
    await writeFile(promptPath, "test prompt");

    const initMessage = {
      type: "system",
      subtype: "init",
      session_id: "session-123",
      model: "claude-opus-5",
    };

    const resultMessage = {
      type: "result",
      subtype: "success",
      is_error: false,
      duration_ms: 434,
      num_turns: 1,
      total_cost_usd: 1.23,
      permission_denials: [],
      modelUsage: {
        "claude-opus-5": {
          inputTokens: 96209,
          outputTokens: 55324,
          cacheReadInputTokens: 1135701,
          cacheCreationInputTokens: 149043,
          webSearchRequests: 0,
          costUSD: 1.23,
          contextWindow: 200000,
          maxOutputTokens: 64000,
        },
      },
    };

    mock.module("@anthropic-ai/claude-agent-sdk", () => ({
      query: async function* () {
        yield initMessage;
        yield resultMessage;
      },
    }));

    try {
      const { runClaudeWithSdk } = await import("../src/run-claude-sdk");

      await expect(
        runClaudeWithSdk(promptPath, {
          sdkOptions: {},
          showFullOutput: false,
          hasJsonSchema: false,
        }),
      ).resolves.toMatchObject({ conclusion: "success" });

      const sanitizedResult = consoleLogSpy.mock.calls
        .map(([message]) => message)
        .find(
          (message) =>
            typeof message === "string" && message.includes('"type": "result"'),
        );

      expect(sanitizedResult).toBeDefined();
      if (typeof sanitizedResult !== "string") {
        throw new Error("Sanitized result output was not logged");
      }
      expect(JSON.parse(sanitizedResult)).toEqual({
        type: "result",
        subtype: "success",
        is_error: false,
        duration_ms: 434,
        num_turns: 1,
        total_cost_usd: 1.23,
        permission_denials_count: 0,
        modelUsage: {
          "claude-opus-5": {
            contextWindow: 200000,
            maxOutputTokens: 64000,
          },
        },
      });
      expect(sanitizedResult).not.toContain("inputTokens");
      expect(sanitizedResult).not.toContain("costUSD");
    } finally {
      consoleLogSpy.mockRestore();
    }
  });

  test("fails when result subtype is success but is_error is true", async () => {
    const consoleErrorSpy = spyOn(console, "error").mockImplementation(
      () => {},
    );
    const consoleLogSpy = spyOn(console, "log").mockImplementation(() => {});
    const coreErrorSpy = spyOn(
      await import("@actions/core"),
      "error",
    ).mockImplementation(() => {});

    tempDir = await mkdtemp(join(tmpdir(), "claude-sdk-"));
    process.env.RUNNER_TEMP = tempDir;

    const promptPath = join(tempDir, "prompt.txt");
    await writeFile(promptPath, "test prompt");

    const initMessage = {
      type: "system",
      subtype: "init",
      session_id: "session-123",
      model: "claude-sonnet-5",
    };

    const errorResultMessage = {
      type: "result",
      subtype: "success",
      is_error: true,
      duration_ms: 434,
      num_turns: 1,
      total_cost_usd: 0,
      permission_denials: [],
    };

    mock.module("@anthropic-ai/claude-agent-sdk", () => ({
      query: async function* () {
        yield initMessage;
        yield errorResultMessage;
      },
    }));

    try {
      const { runClaudeWithSdk } = await import("../src/run-claude-sdk");

      await expect(
        runClaudeWithSdk(promptPath, {
          sdkOptions: {},
          showFullOutput: false,
          hasJsonSchema: false,
        }),
      ).rejects.toThrow("result is_error:true");

      const executionFile = join(tempDir, "claude-execution-output.json");
      await expect(readFile(executionFile, "utf-8")).resolves.toBe(
        JSON.stringify([initMessage, errorResultMessage], null, 2),
      );
      expect(coreErrorSpy).toHaveBeenCalledWith(
        "Claude result reported subtype success with is_error:true (run did not complete successfully)",
      );
    } finally {
      consoleErrorSpy.mockRestore();
      consoleLogSpy.mockRestore();
      coreErrorSpy.mockRestore();
    }
  });

  test("fails closed when a successful result exceeds maxTurns", async () => {
    const consoleErrorSpy = spyOn(console, "error").mockImplementation(
      () => {},
    );
    const consoleLogSpy = spyOn(console, "log").mockImplementation(() => {});
    const coreErrorSpy = spyOn(
      await import("@actions/core"),
      "error",
    ).mockImplementation(() => {});

    tempDir = await mkdtemp(join(tmpdir(), "claude-sdk-"));
    process.env.RUNNER_TEMP = tempDir;

    const promptPath = join(tempDir, "prompt.txt");
    await writeFile(promptPath, "test prompt");

    const initMessage = {
      type: "system",
      subtype: "init",
      session_id: "session-123",
      model: "claude-opus-4-7",
    };

    const successResultMessage = {
      type: "result",
      subtype: "success",
      is_error: false,
      duration_ms: 960000,
      num_turns: 73,
      total_cost_usd: 0,
      permission_denials: [],
    };

    mock.module("@anthropic-ai/claude-agent-sdk", () => ({
      query: async function* () {
        yield initMessage;
        yield successResultMessage;
      },
    }));

    try {
      const { runClaudeWithSdk } = await import("../src/run-claude-sdk");

      await expect(
        runClaudeWithSdk(promptPath, {
          sdkOptions: { maxTurns: 60 },
          showFullOutput: false,
          hasJsonSchema: false,
        }),
      ).rejects.toThrow(
        "Claude reported a successful result after 73 turns, exceeding the configured maximum of 60",
      );

      const executionFile = join(tempDir, "claude-execution-output.json");
      await expect(readFile(executionFile, "utf-8")).resolves.toBe(
        JSON.stringify([initMessage, successResultMessage], null, 2),
      );
      expect(coreErrorSpy).toHaveBeenCalledWith(
        "Claude reported a successful result after 73 turns, exceeding the configured maximum of 60",
      );
    } finally {
      consoleErrorSpy.mockRestore();
      consoleLogSpy.mockRestore();
      coreErrorSpy.mockRestore();
    }
  });

  describe("maxTurns limit", () => {
    async function runTranscript(
      transcript: readonly TranscriptMessage[],
      maxTurns: number,
    ): Promise<{
      outcome: RunOutcome;
      rounds: { main: number; subagent: number };
      coreErrors: string[];
    }> {
      const consoleErrorSpy = spyOn(console, "error").mockImplementation(
        () => {},
      );
      const consoleLogSpy = spyOn(console, "log").mockImplementation(() => {});
      const core = await import("@actions/core");
      const coreErrorSpy = spyOn(core, "error").mockImplementation(() => {});
      const coreInfoSpy = spyOn(core, "info").mockImplementation(() => {});

      try {
        tempDir = await mkdtemp(join(tmpdir(), "claude-sdk-"));
        process.env.RUNNER_TEMP = tempDir;

        const promptPath = join(tempDir, "prompt.txt");
        await writeFile(promptPath, "test prompt");

        mock.module("@anthropic-ai/claude-agent-sdk", () => ({
          query: async function* () {
            yield* transcript;
          },
        }));

        const { runClaudeWithSdk } = await import("../src/run-claude-sdk");

        const outcome: RunOutcome = await runClaudeWithSdk(promptPath, {
          sdkOptions: { maxTurns },
          showFullOutput: false,
          hasJsonSchema: false,
        }).then(
          ({ conclusion }) => ({ conclusion }),
          (error: unknown) => ({
            rejection: error instanceof Error ? error.message : String(error),
          }),
        );

        return {
          outcome,
          rounds: roundsIn(transcript),
          coreErrors: coreErrorSpy.mock.calls.map(([message]) =>
            String(message),
          ),
        };
      } finally {
        consoleErrorSpy.mockRestore();
        consoleLogSpy.mockRestore();
        coreErrorSpy.mockRestore();
        coreInfoSpy.mockRestore();
      }
    }

    describe("at a limit of 10 rounds, one reserved for the answer", () => {
      test("accepts 10 rounds: 9 tool-call rounds and the answer round", async () => {
        const { outcome, rounds } = await runTranscript(
          finishedRun(roundsWithToolCalls(9, 0)),
          10,
        );

        expect(rounds).toEqual({ main: 10, subagent: 0 });
        expect(outcome).toEqual({ conclusion: "success" });
      });

      test("fails with the CLI's turn-limit error when 10 tool-call rounds leave none for the answer", async () => {
        const { outcome, rounds, coreErrors } = await runTranscript(
          runStoppedAtMaxTurns(10),
          10,
        );

        expect(rounds).toEqual({ main: 10, subagent: 0 });
        expect(outcome).toEqual({
          rejection: expect.stringContaining(turnLimitError(10)),
        });
        expect(coreErrors).toContainEqual(
          expect.stringContaining(turnLimitError(10)),
        );
      });
    });

    describe("for 47 rounds under a limit of 50, one reserved for the answer", () => {
      test("accepts the run when each of the 46 tool-call rounds makes one call", async () => {
        const { outcome, rounds } = await runTranscript(
          finishedRun(roundsWithToolCalls(46, 0)),
          50,
        );

        expect(rounds).toEqual({ main: 47, subagent: 0 });
        expect(outcome).toEqual({ conclusion: "success" });
      });

      test("rejects the run when 16 of the 46 tool-call rounds batch a second call", async () => {
        const { outcome, rounds, coreErrors } = await runTranscript(
          finishedRun(roundsWithToolCalls(46, 16)),
          50,
        );

        // Likely bug (#1795, #1758): num_turns is 63 because it counts the 62 tool results, so a run that used 47 of its 50 model rounds is rejected.
        expect(rounds).toEqual({ main: 47, subagent: 0 });
        expect(outcome).toEqual({
          rejection: expect.stringMatching(guardRejection(63, 50)),
        });
        expect(coreErrors).toContainEqual(
          expect.stringMatching(guardRejection(63, 50)),
        );
      });
    });

    test("rejects 2 rounds under a limit of 3 when the one tool-call round makes six parallel calls", async () => {
      const { outcome, rounds } = await runTranscript(finishedRun([6]), 3);

      // Likely bug (#1795): six parallel tool calls in one round make num_turns 7, so a run far inside its rounds budget is rejected.
      expect(rounds).toEqual({ main: 2, subagent: 0 });
      expect(outcome).toEqual({
        rejection: expect.stringMatching(guardRejection(7, 3)),
      });
    });

    test("accepts 2 main rounds under a limit of 10 while a foreground subagent takes 14 rounds", async () => {
      const { outcome, rounds } = await runTranscript(runWithSubagent(14), 10);

      expect(rounds).toEqual({ main: 2, subagent: 14 });
      expect(outcome).toEqual({ conclusion: "success" });
    });
  });
});
