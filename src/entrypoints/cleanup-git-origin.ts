#!/usr/bin/env bun

/**
 * Restore the origin URL actions/checkout set up, after the action
 * completes. This is run as a post step: replaceCheckoutCredentials
 * rewrote origin to carry the action's token, and leaving that URL
 * behind makes the next job's actions/checkout treat a persistent
 * self-hosted workspace as foreign and delete it.
 */

import { restoreOriginalOriginUrl } from "../github/operations/git-config";

async function run() {
  try {
    await restoreOriginalOriginUrl();
  } catch (error) {
    // Don't fail the action if the restore fails, just log it
    console.error("Failed to restore the original origin URL:", error);
  }
}

if (import.meta.main) {
  run();
}
