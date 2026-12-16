import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  findProgramsOnPathOnly,
  withoutProgramLookup,
} from "../src/program-lookup";

const NAME = "NoDefaultCurrentDirectoryInExePath";
let saved: string | undefined;

beforeEach(() => {
  saved = process.env[NAME];
  delete process.env[NAME];
});

afterEach(() => {
  if (saved === undefined) delete process.env[NAME];
  else process.env[NAME] = saved;
});

// The order matters, because the module remembers that the action set it.
test("keeps the workflow's own setting for the session", () => {
  process.env[NAME] = "1";
  findProgramsOnPathOnly("win32");
  expect(withoutProgramLookup({ ...process.env })[NAME]).toBe("1");
});

test("does nothing elsewhere", () => {
  findProgramsOnPathOnly("linux");
  expect(process.env[NAME]).toBeUndefined();
});

test("sets it for the action and not for the session", () => {
  findProgramsOnPathOnly("win32");
  expect(process.env[NAME]).toBe("1");
  const env = withoutProgramLookup({ ...process.env, OTHER: "x" });
  expect(NAME in env).toBe(false);
  expect(env.OTHER).toBe("x");
});
