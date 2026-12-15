#!/usr/bin/env bun

// The action's script runs this to find out whether Bun gets the pipe that the script
// opens, which a wrapper in path_to_bun_executable may close. It writes what the pipe
// held to descriptor 4, a file that the script opens.
import { writeSync } from "fs";
import { readPrivateEnv } from "./private-env";

if (readPrivateEnv()) {
  writeSync(4, process.env.ACTION_PRIVATE_ENV_CHECK ?? "");
}
