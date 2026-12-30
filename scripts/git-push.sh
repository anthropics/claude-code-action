#!/usr/bin/env bash
set -euo pipefail

# Wrapper around `git push` that only allows `origin <ref>` with no flags, and only
# updates the branch this session was set up on. That stops a prompt-injected session
# from updating main or anyone else's branch. Tag mode records the branch in a file
# beside this script. Elsewhere, set CLAUDE_PUSH_BRANCH.
# Defends against --receive-pack / --exec RCE and arbitrary-remote exfiltration
# (H1 #3556799). `git push:*` in allowedTools permits `git push --receive-pack='sh -c ...' ext::sh`
# which runs arbitrary shell on the Actions runner. This wrapper closes that.
#
# Usage:
#   git-push.sh origin HEAD
#   git-push.sh origin claude/issue-123-20260304

if [[ $# -ne 2 ]]; then
  echo "Error: exactly two arguments required: origin <ref>" >&2
  exit 1
fi

for arg in "$@"; do
  if [[ "$arg" == -* ]]; then
    echo "Error: flags are not allowed (got: $arg)" >&2
    exit 1
  fi
done

if [[ "$1" != "origin" ]]; then
  echo "Error: remote must be 'origin' (got: $1)" >&2
  exit 1
fi

BRANCH="${CLAUDE_PUSH_BRANCH:-}"
source "$(dirname "${BASH_SOURCE[0]}")/git-env.sh"
if [[ -e "$script_dir/.push-branch" ]]; then
  BRANCH="$(<"$script_dir/.push-branch")"
fi
if [[ -z "$BRANCH" ]]; then
  echo "Error: CLAUDE_PUSH_BRANCH is not set, so there is no branch to push to" >&2
  exit 1
fi

# True when the commits the caller's HEAD adds on its own line of development are
# only this session's. A worktree checked out of another branch that sits on top of
# this session's branch, such as a stacked pull request, would otherwise carry that
# branch's commits onto this session's branch, which pushing the session's own HEAD
# never did. Commits merged in from elsewhere are off the first-parent chain, so a
# worktree that merged the base branch still counts as the session's own work, and
# the session's own remote branch is left out because work pushed there is its own.
# Where the checkout has no remote-tracking branches there is nothing to tell apart.
carries_only_own_work() {
  local session_head="$1" caller_head="$2" ref total unique
  local -a others=()
  [[ -z "$session_head" ]] && return 0
  while IFS= read -r ref; do
    [[ "$ref" == "refs/remotes/origin/$BRANCH" ]] && continue
    others+=("$ref")
  done < <(git "${git_args[@]}" for-each-ref --format='%(refname)' refs/remotes 2>/dev/null || true)
  ((${#others[@]} == 0)) && return 0
  total="$(git "${git_args[@]}" rev-list --count --first-parent "$session_head..$caller_head" 2>/dev/null || true)"
  unique="$(git "${git_args[@]}" rev-list --count --first-parent "$session_head..$caller_head" --not "${others[@]}" 2>/dev/null || true)"
  [[ -n "$total" && "$total" == "$unique" ]]
}

case "$2" in
  # HEAD means the session's repository, which the pinned --git-dir resolves. In a
  # linked worktree of that same repository the session's own checkout is behind,
  # so git would find nothing to send, print "Everything up-to-date" and exit 0
  # while the commit stayed on the runner. Push the worktree's commit instead, but
  # only where it is the session's work carried forward: the caller has to be in
  # the same repository, its HEAD has to hold everything the session's does, and
  # the commits that adds must be the session's own rather than another branch's.
  # A submodule, a second clone or a checkout that has moved apart keeps HEAD, so
  # the wrappers still work on the repository the action checked out.
  HEAD)
    SOURCE="HEAD"
    caller_git="$(git -c core.fsmonitor=false rev-parse --path-format=absolute --git-common-dir 2>/dev/null || true)"
    session_git="$(git "${git_args[@]}" rev-parse --path-format=absolute --git-common-dir 2>/dev/null || true)"
    if [[ -n "$caller_git" && "$caller_git" == "$session_git" ]]; then
      caller_head="$(git -c core.fsmonitor=false rev-parse --verify --quiet HEAD 2>/dev/null || true)"
      session_head="$(git "${git_args[@]}" rev-parse --verify --quiet HEAD 2>/dev/null || true)"
      if [[ -n "$caller_head" ]] &&
        { [[ -z "$session_head" ]] ||
          git "${git_args[@]}" merge-base --is-ancestor "$session_head" "$caller_head"; } &&
        carries_only_own_work "$session_head" "$caller_head"; then
        SOURCE="$caller_head"
      fi
    fi
    ;;
  "$BRANCH") SOURCE="refs/heads/$BRANCH" ;;
  *)
    echo "Error: this session can only push to $BRANCH (got: $2)" >&2
    exit 1
    ;;
esac

# Prints the digest of the .lfsconfig that Git LFS reads, as lfs-config.ts does.
lfs_config_digest() {
  local file="${work_tree:-.}/.lfsconfig" object
  if [[ -L "$file" || ( -e "$file" && ! -f "$file" ) ]]; then
    echo other
  elif [[ -e "$file" ]]; then
    git "${git_args[@]}" hash-object --stdin <"$file"
  else
    for object in :.lfsconfig HEAD:.lfsconfig; do
      if git "${git_args[@]}" cat-file -e "$object" 2>/dev/null; then
        git "${git_args[@]}" cat-file blob "$object" | git "${git_args[@]}" hash-object --stdin
        return
      fi
    done
    echo none
  fi
}

# Git LFS's hook uploads to the server that .lfsconfig names, so skip the upload unless
# that is as the action recorded it before the session.
if [[ -e "$script_dir/.lfs-config" ]]; then
  now="$(lfs_config_digest)" || now=other
  if [[ "$now" == other || "$now" != "$(<"$script_dir/.lfs-config")" ]]; then
    export GIT_LFS_SKIP_PUSH=1
    echo "Note: .lfsconfig changed in this session, so Git LFS files are not uploaded" >&2
  fi
fi

# The full refspec fixes the target, whatever HEAD points at, and can't be forced.
exec git "${git_args[@]}" push origin "$SOURCE:refs/heads/$BRANCH"
