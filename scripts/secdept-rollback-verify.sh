#!/usr/bin/env bash
# Secure AI Engineering Department — rollback applicability drill.
#
# Proves that reverting the current changeset is MECHANICALLY possible before
# anyone relies on it during an incident: creates a throwaway worktree, applies
# `git revert --no-commit` for the target commit(s) there, verifies the reverse
# patch applies cleanly, then discards everything. Touches neither the working
# tree nor the current branch, and never pushes anything.
#
# Usage:
#   scripts/secdept-rollback-verify.sh [commit-ish]     # default HEAD
#   scripts/secdept-rollback-verify.sh HEAD~1..HEAD      # a range
#
# Exit 0 = rollback applies cleanly; 1 = revert CONFLICTS (rollback needs a human
# plan); 2 = usage/environment error.
set -euo pipefail

TARGET="${1:-HEAD}"
REPO_ROOT="$(git rev-parse --show-toplevel)"
TMP_DIR="$(mktemp -d "${TMPDIR:-/tmp}/secdept-rollback.XXXXXX")"
WORKTREE="$TMP_DIR/worktree"
trap 'git -C "$REPO_ROOT" worktree remove --force "$WORKTREE" >/dev/null 2>&1 || true; rm -rf "$TMP_DIR"' EXIT

echo "== secdept rollback drill ==" >&2
echo "repo:   $REPO_ROOT" >&2
echo "target: $TARGET" >&2

cd "$REPO_ROOT"

if ! git rev-parse --git-dir >/dev/null 2>&1; then
  echo '{"tool":"secdept-rollback-verify","ok":false,"error":"not a git repository"}'
  exit 2
fi

# Determine the commits to revert (newest first, as git revert expects).
# Revert newest-first (git default order) so dependent commits unwind correctly.
case "$TARGET" in
  *..*) mapfile -t COMMITS < <(git rev-list "$TARGET") ;;
  *)    mapfile -t COMMITS < <(git rev-list -n 1 "$TARGET") ;;
esac
if [ "${#COMMITS[@]}" -eq 0 ]; then
  echo '{"tool":"secdept-rollback-verify","ok":false,"error":"no commits resolved for target"}'
  exit 2
fi

git worktree add --detach --quiet "$WORKTREE" HEAD
echo "worktree: $WORKTREE (detached at $(git -C "$WORKTREE" rev-parse --short HEAD))" >&2

cd "$WORKTREE"
set +e
for sha in "${COMMITS[@]}"; do
  git revert --no-commit "$sha" >/dev/null 2>"$TMP_DIR/err-$sha.log"
  rc=$?
  if [ $rc -ne 0 ]; then
    echo "revert of $sha FAILED (rc=$rc):" >&2
    cat "$TMP_DIR/err-$sha.log" >&2
    echo "{\"tool\":\"secdept-rollback-verify\",\"ok\":false,\"conflictingCommit\":\"$sha\",\"error\":\"revert_conflict\"}"
    exit 1
  fi
done
set -e

CHANGED_FILES=$(git diff --cached --name-only | wc -l | tr -d ' ')
STAT_LINE=$(git diff --cached --stat | tail -1 | tr -s ' ' | sed 's/^ *//')

cd "$REPO_ROOT" >/dev/null
# Worktree is disposable; trap removes it. Report machine-readable result.
printf '{"tool":"secdept-rollback-verify","ok":true,"target":"%s","commitsReverted":%d,"filesTouchedByRevert":%s,"stat":"%s","note":"reverse patch applies cleanly in a detached worktree; working tree and branch untouched; nothing pushed"}\n' \
  "$TARGET" "${#COMMITS[@]}" "${CHANGED_FILES:-0}" "$(echo "$STAT_LINE" | sed 's/"/\\"/g')"
exit 0
