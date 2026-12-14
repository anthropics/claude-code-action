#!/usr/bin/env bun

/**
 * Configure git authentication for non-signing mode
 * Sets up git user and authentication to work with GitHub App tokens
 */

import { $ } from "bun";
import { mkdir, writeFile, rm } from "fs/promises";
import { join } from "path";
import { homedir } from "os";
import * as core from "@actions/core";
import type { GitHubContext } from "../context";
import { GITHUB_SERVER_URL } from "../api/config";

const SSH_SIGNING_KEY_PATH = join(homedir(), ".ssh", "claude_signing_key");

// Action state key under which replaceCheckoutCredentials saves the origin
// URL actions/checkout set up, so the post step can restore it verbatim.
const ORIGINAL_ORIGIN_URL_STATE_KEY = "original-origin-url";

async function getCurrentOriginUrl(): Promise<string> {
  try {
    const url = await $`git config --local --get remote.origin.url`.text();
    return url.trim();
  } catch {
    // No origin remote (or no URL on it) in this working tree.
    return "";
  }
}

/**
 * Restore the origin URL that actions/checkout set up before this action
 * rewrote it to carry its token. Runs in a post step
 * (src/entrypoints/cleanup-git-origin.ts).
 *
 * The next job on a persistent self-hosted runner reuses the workspace
 * only when remote.origin.url is exactly the URL actions/checkout would
 * set itself — no credentials, no .git suffix. Leaving the rewritten URL
 * behind therefore makes that checkout delete the whole workspace and
 * clone from scratch. The saved value is restored verbatim, never parsed
 * or rebuilt, so SSH remotes and GHES hosts round-trip exactly.
 */
export async function restoreOriginalOriginUrl(): Promise<void> {
  const originalOriginUrl = core.getState(ORIGINAL_ORIGIN_URL_STATE_KEY);
  if (!originalOriginUrl) {
    console.log("No original origin URL was saved; nothing to restore");
    return;
  }

  const currentOriginUrl = await getCurrentOriginUrl();
  if (currentOriginUrl === originalOriginUrl) {
    console.log("✓ Origin URL is already the one actions/checkout set up");
    return;
  }

  if (currentOriginUrl) {
    await $`git remote set-url origin ${originalOriginUrl}`;
  } else {
    await $`git remote add origin ${originalOriginUrl}`;
  }
  console.log("✓ Restored the original origin URL");
}

type GitUser = {
  login: string;
  id: number;
};

export async function configureGitAuth(
  githubToken: string,
  context: GitHubContext,
  user: GitUser,
) {
  console.log("Configuring git authentication for non-signing mode");

  // Determine the noreply email domain based on GITHUB_SERVER_URL
  const serverUrl = new URL(GITHUB_SERVER_URL);
  const noreplyDomain =
    serverUrl.hostname === "github.com"
      ? "users.noreply.github.com"
      : `users.noreply.${serverUrl.hostname}`;

  // Configure git user
  console.log("Configuring git user...");
  const botName = user.login;
  const botId = user.id;
  console.log(`Setting git user as ${botName}...`);
  await $`git config user.name "${botName}"`;
  await $`git config user.email "${botId}+${botName}@${noreplyDomain}"`;
  console.log(`✓ Set git user as ${botName}`);

  await replaceCheckoutCredentials(githubToken, context);

  console.log("Git authentication configured successfully");
}

/**
 * Replace the credential that actions/checkout persisted in the working tree.
 *
 * actions/checkout stores its token as an `http.<server>/.extraheader` entry
 * in .git/config for the duration of the job. Claude and the tools it invokes
 * run inside this working tree, so remove that entry and back git with the
 * action's own token instead (a credential helper when non-write users or bots
 * are allowed, otherwise the origin URL). This applies to every mode, including API
 * commit signing where no other git configuration is needed.
 *
 * actions/checkout < v6 stored the header directly in the repo-local config,
 * where `git config --unset-all` removes it. Since v6.0.0 (backported to
 * v5.0.1 and v4.3.1) the header is written to a separate file under
 * RUNNER_TEMP that the repo config pulls in via `include.path`; `--unset-all`
 * on the local config cannot touch an include-provided value, so the removal
 * was a silent no-op and the checkout credential (typically the workflow
 * GITHUB_TOKEN) stayed usable by git for the rest of the job. Clear the
 * header from the local config AND from every included file so it can no
 * longer authenticate while Claude runs.
 */
export async function replaceCheckoutCredentials(
  githubToken: string,
  context: GitHubContext,
) {
  const serverUrl = new URL(GITHUB_SERVER_URL);
  const tokenUrl = `https://x-access-token:${githubToken}@${serverUrl.host}/${context.repository.owner}/${context.repository.repo}.git`;
  const helperUrl = `https://x-access-token@${serverUrl.host}/${context.repository.owner}/${context.repository.repo}.git`;

  // Save the origin URL actions/checkout set up, before the rewrite below
  // replaces it, so the post step can put it back verbatim
  // (restoreOriginalOriginUrl). Without this, the rewritten URL persists
  // into the next job, whose actions/checkout deletes the workspace of a
  // persistent self-hosted runner instead of reusing it.
  //
  // Only the first call in a job saves: state saved with saveState is not
  // visible to this process, so a repeat call — which would now read back
  // one of the rewritten URLs above — must not overwrite the original.
  const currentOriginUrl = await getCurrentOriginUrl();
  if (
    !core.getState(ORIGINAL_ORIGIN_URL_STATE_KEY) &&
    currentOriginUrl !== tokenUrl &&
    currentOriginUrl !== helperUrl
  ) {
    core.saveState(ORIGINAL_ORIGIN_URL_STATE_KEY, currentOriginUrl);
  }

  // Remove the authorization header that actions/checkout sets
  console.log("Removing existing git authentication headers...");
  const extraheaderKey = `http.${GITHUB_SERVER_URL}/.extraheader`;
  let removedHeader = false;
  try {
    await $`git config --unset-all ${extraheaderKey}`;
    removedHeader = true;
  } catch {
    // No extraheader in the local config (expected on the v6+ include layout).
  }
  try {
    const includePaths =
      await $`git config --local --get-all include.path`.text();
    for (const includePath of includePaths.split("\n")) {
      const path = includePath.trim();
      if (!path) continue;
      try {
        await $`git config --file ${path} --unset-all ${extraheaderKey}`;
        removedHeader = true;
      } catch {
        // This include does not define the header; leave it untouched.
      }
    }
  } catch {
    // No include.path entries in the local config.
  }
  console.log(
    removedHeader
      ? "✓ Removed existing authentication headers"
      : "No existing authentication headers to remove",
  );

  if (process.env.ALLOWED_NON_WRITE_USERS || context.inputs.allowedBots) {
    // When processing content from non-write users, use a credential helper
    // instead of embedding the token in the remote URL. Allowed bots count too:
    // their access isn't checked, and they relay text that other people wrote.
    // The helper script reads
    // from GH_TOKEN at auth time, so .git/config stays token-free. Written as a
    // file to avoid shell-escaping the helper body; placed under
    // GITHUB_ACTION_PATH so it sits alongside the action source.
    console.log("Configuring git credential helper...");
    process.env.GH_TOKEN = githubToken;
    const helperPath = join(
      process.env.GITHUB_ACTION_PATH || homedir(),
      ".git-credential-gh-token",
    );
    // With no token it answers nothing, so that git goes on to a later step's own
    // credentials. An empty password would count as an answer.
    await writeFile(
      helperPath,
      '#!/bin/sh\n[ -n "$GH_TOKEN" ] || exit 0\necho username=x-access-token\necho password="$GH_TOKEN"\n',
      { mode: 0o700 },
    );
    // The username holds no secret. It keeps the URL out of rewrite rules on the
    // server's prefix, as the token URL above is, and they would bypass the helper.
    await $`git remote set-url origin ${helperUrl}`;
    // git runs the helper through sh, which would strip Windows backslashes and split
    // a path with a space.
    const shellSafePath = helperPath
      .replaceAll("\\", "/")
      .replaceAll("'", "'\\''");
    // Only for this server: git asks a helper about every host it contacts, and the
    // helper answers without looking at which one.
    const helperKey = `credential.https://${serverUrl.host}.helper`;
    await $`git config ${helperKey} ${`!'${shellSafePath}'`}`;
    console.log("✓ Configured credential helper");
    console.log(
      "Later steps that use the origin remote need their own credentials: GH_TOKEN, GIT_ASKPASS, a credential saved for the username x-access-token, or their own remote URL",
    );
  } else {
    // Update the remote URL to include the token for authentication
    console.log("Updating remote URL with authentication...");
    await $`git remote set-url origin ${tokenUrl}`;
    console.log("✓ Updated remote URL with authentication token");
  }
}

/**
 * Configure git to use SSH signing for commits
 * This is an alternative to GitHub API-based commit signing (use_commit_signing)
 */
export async function setupSshSigning(sshSigningKey: string): Promise<void> {
  console.log("Configuring SSH signing for commits...");

  // Validate SSH key format
  if (!sshSigningKey.trim()) {
    throw new Error("SSH signing key cannot be empty");
  }
  if (
    !sshSigningKey.includes("BEGIN") ||
    !sshSigningKey.includes("PRIVATE KEY")
  ) {
    throw new Error("Invalid SSH private key format");
  }

  // Create .ssh directory with secure permissions (700)
  const sshDir = join(homedir(), ".ssh");
  await mkdir(sshDir, { recursive: true, mode: 0o700 });

  // Ensure key ends with newline (required for ssh-keygen to parse it)
  const normalizedKey = sshSigningKey.endsWith("\n")
    ? sshSigningKey
    : sshSigningKey + "\n";

  // Write the signing key atomically with secure permissions (600)
  await writeFile(SSH_SIGNING_KEY_PATH, normalizedKey, { mode: 0o600 });
  console.log(`✓ SSH signing key written to ${SSH_SIGNING_KEY_PATH}`);

  // Configure git to use SSH signing
  await $`git config gpg.format ssh`;
  await $`git config user.signingkey ${SSH_SIGNING_KEY_PATH}`;
  await $`git config commit.gpgsign true`;

  console.log("✓ Git configured to use SSH signing for commits");
}

/**
 * Clean up the SSH signing key file
 * Should be called in the post step for security
 */
export async function cleanupSshSigning(): Promise<void> {
  try {
    await rm(SSH_SIGNING_KEY_PATH, { force: true });
    console.log("✓ SSH signing key cleaned up");
  } catch (error) {
    console.log("No SSH signing key to clean up");
  }
}
