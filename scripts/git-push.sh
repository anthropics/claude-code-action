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

case "$2" in
  HEAD) SOURCE="HEAD" ;;
  "$BRANCH") SOURCE="refs/heads/$BRANCH" ;;
  *)
    echo "Error: this session can only push to $BRANCH (got: $2)" >&2
    exit 1
    ;;
esac

# Git LFS's hook uploads to the server that .lfsconfig names. It reads the file on disk,
# or the one in the index or HEAD if there is none. Skip the upload unless each version
# there is was there before the session, when the action recorded their digests.
if [[ -e "$script_dir/.lfs-config" ]]; then
  before="$(<"$script_dir/.lfs-config")"
  is_from_before() {
    local digest
    digest="$(tr -d '\r' | git "${git_args[@]}" hash-object --stdin)" || return 1
    [[ $'\n'"$before"$'\n' == *$'\n'"$digest"$'\n'* ]]
  }
  lfs_config="${work_tree:-.}/.lfsconfig"
  changed=false
  if [[ -L "$lfs_config" || ( -e "$lfs_config" && ! -f "$lfs_config" ) ]]; then
    changed=true
  elif [[ -e "$lfs_config" ]]; then
    is_from_before <"$lfs_config" || changed=true
  fi
  for revision in :.lfsconfig HEAD:.lfsconfig; do
    if git "${git_args[@]}" cat-file -e "$revision" 2>/dev/null; then
      git "${git_args[@]}" cat-file blob "$revision" | is_from_before || changed=true
    fi
  done
  if [[ "$changed" == true ]]; then
    export GIT_LFS_SKIP_PUSH=1
    echo "Note: .lfsconfig changed in this session, so Git LFS files are not uploaded" >&2
  fi
fi

# The full refspec fixes the target, whatever HEAD points at, and can't be forced.
exec git "${git_args[@]}" push origin "$SOURCE:refs/heads/$BRANCH"
