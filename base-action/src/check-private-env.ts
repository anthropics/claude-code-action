#!/usr/bin/env bun

// The action's script runs this to find out whether Bun gets the pipe that the script
// opens, which a wrapper in path_to_bun_executable may close. It prints what the pipe
// held, as a wrapper may return any exit code.
import { readPrivateEnv } from "./private-env";

if (readPrivateEnv()) console.log(process.env.ACTION_PRIVATE_ENV_CHECK);
