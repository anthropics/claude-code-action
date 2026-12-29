#!/usr/bin/env bun

// The action's script runs this to find out whether Bun gets the pipe that the script
// opens, which a wrapper in path_to_bun_executable may close. It answers on its output
// and on descriptor 4, which the script opens.
import { writeSync } from "fs";
import { readPrivateEnv } from "./private-env";

if (readPrivateEnv()) {
  for (const fd of [4, 1]) {
    try {
      writeSync(fd, "\npipe-works\n");
    } catch {
      // The wrapper closed it.
    }
  }
}
