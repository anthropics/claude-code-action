#!/usr/bin/env bun

// The action's script runs this to find out whether Bun gets the pipe that the script
// opens, which a wrapper in path_to_bun_executable may close.
import { readPrivateEnv } from "./private-env";

if (!readPrivateEnv()) process.exit(1);
