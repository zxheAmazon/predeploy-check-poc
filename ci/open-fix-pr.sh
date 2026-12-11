#!/usr/bin/env bash
# Open (or update) the fix pull request as the fix bot (a GitHub App installation token in GH_TOKEN).
# The fix is one commit on the branch predeploy-fix/pr-<number>-<flavor>, proposed into the blocked pull request's branch.
# Inputs (environment): GH_TOKEN, APP_SLUG, REPO, HEAD_REF, PR_NUMBER, FLAVOR, CHECK_PATH. Reads fix-title.txt and
# fix-summary.md. CHECK_PATH is what the check read, so only that file or directory is staged.
set -euo pipefail

[[ "$PR_NUMBER" =~ ^[0-9]+$ ]] || { echo "bad pull request number"; exit 2; }
[[ "$FLAVOR" =~ ^[a-z]+$ ]] || { echo "bad flavor"; exit 2; }
TARGET="${CHECK_PATH:-infra}"
case "$TARGET" in
  /* | ?:[\\/]*) echo "the path must be relative to the repository root, not absolute"; exit 2 ;;
esac
case "/${TARGET}/" in
  */../*) echo "the path must not contain .."; exit 2 ;;
esac
BRANCH="predeploy-fix/pr-${PR_NUMBER}-${FLAVOR}"
TITLE="$(head -n 1 fix-title.txt)"

BOT_ID="$(gh api "/users/${APP_SLUG}%5Bbot%5D" --jq .id)"
git config user.name "${APP_SLUG}[bot]"
git config user.email "${BOT_ID}+${APP_SLUG}[bot]@users.noreply.github.com"

git checkout -q -B "$BRANCH"
git add -- "$TARGET"
git commit -q -m "$TITLE" -m "Proposed by the pre-deployment check for pull request #${PR_NUMBER}. The patched change passed the check."
git push -q --force "https://x-access-token:${GH_TOKEN}@github.com/${REPO}.git" "HEAD:refs/heads/${BRANCH}"

EXISTING="$(gh pr list --repo "$REPO" --head "$BRANCH" --base "$HEAD_REF" --state open --json number --jq '.[0].number // empty')"
if [ -n "$EXISTING" ]; then
  gh pr edit "$EXISTING" --repo "$REPO" --title "$TITLE" --body-file fix-summary.md >/dev/null
  FIX_PR="$EXISTING"
else
  URL="$(gh pr create --repo "$REPO" --base "$HEAD_REF" --head "$BRANCH" --title "$TITLE" --body-file fix-summary.md)"
  FIX_PR="${URL##*/}"
  gh pr comment "$PR_NUMBER" --repo "$REPO" --body "A ${FLAVOR} fix is proposed in #${FIX_PR}. Merge it into this branch and the check runs again." >/dev/null
fi
echo "fix pull request: #${FIX_PR}"
