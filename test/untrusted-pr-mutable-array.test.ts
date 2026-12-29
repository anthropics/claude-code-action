import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import * as core from "@actions/core";
import {
  getUntrustedPrDisallowedTools,
  UNTRUSTED_PR_DISALLOWED_TOOLS,
} from "../src/github/validation/untrusted-pr";
import { mockPullRequestOpenedContext } from "./mockContext";

function untrustedOctokit() {
  return {
    repos: {
      getCollaboratorPermissionLevel: async () => ({
        data: { permission: "read" },
      }),
    },
  } as any;
}

describe("getUntrustedPrDisallowedTools defensive copy", () => {
  let warningSpy: any;
  const savedSetting = process.env.RESTRICT_UNTRUSTED_PRS;
  const savedArgs = process.env.CLAUDE_ARGS;
  const originalTools = [...UNTRUSTED_PR_DISALLOWED_TOOLS];

  beforeEach(() => {
    warningSpy = spyOn(core, "warning").mockImplementation(() => {});
    delete process.env.RESTRICT_UNTRUSTED_PRS;
    delete process.env.CLAUDE_ARGS;
  });

  afterEach(() => {
    warningSpy.mockRestore();
    if (savedSetting === undefined) delete process.env.RESTRICT_UNTRUSTED_PRS;
    else process.env.RESTRICT_UNTRUSTED_PRS = savedSetting;
    if (savedArgs === undefined) delete process.env.CLAUDE_ARGS;
    else process.env.CLAUDE_ARGS = savedArgs;
    // Restore module-level array if a failing baseline run mutated it
    UNTRUSTED_PR_DISALLOWED_TOOLS.splice(
      0,
      UNTRUSTED_PR_DISALLOWED_TOOLS.length,
      ...originalTools,
    );
  });

  test("returns a defensive copy so caller mutations (.pop() / .push()) cannot corrupt UNTRUSTED_PR_DISALLOWED_TOOLS", async () => {
    const octokit = untrustedOctokit();

    const first = await getUntrustedPrDisallowedTools(
      octokit,
      mockPullRequestOpenedContext,
    );
    const snapshot = [...first];
    expect(snapshot.length).toBeGreaterThan(0);

    // Caller mutates the returned array in place
    const popped = first.pop();
    first.push("Bash(custom-injected:*)");
    expect(popped).toBeDefined();

    // Subsequent call must still receive the intact, unmodified deny list
    const second = await getUntrustedPrDisallowedTools(
      octokit,
      mockPullRequestOpenedContext,
    );

    expect(second).not.toBe(first);
    expect(second).toEqual(snapshot);
    expect(second).toContain(popped!);
    expect(second).not.toContain("Bash(custom-injected:*)");
    expect(UNTRUSTED_PR_DISALLOWED_TOOLS).toEqual(snapshot);
  });
});
