#!/usr/bin/env bun

// The action's script runs this to find out whether Bun gets the pipe that the script
// opens, which a wrapper in path_to_bun_executable may close. It writes what the pipe
// held to the file it is given.
import { writeFileSync } from "fs";
import { readPrivateEnv } from "./private-env";

if (readPrivateEnv()) {
  writeFileSync(process.argv[2]!, process.env.ACTION_PRIVATE_ENV_CHECK ?? "");
}
