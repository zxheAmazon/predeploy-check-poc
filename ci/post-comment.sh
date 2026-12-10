#!/usr/bin/env bash
# Post check-result.md on the pull request. Each flavor owns one comment, found by the hidden marker on its first line,
# so a rerun updates that comment instead of adding a new one.
# Inputs (environment): GH_TOKEN, REPO, PR_NUMBER, FLAVOR.
set -euo pipefail

[[ "$PR_NUMBER" =~ ^[0-9]+$ ]] || { echo "bad pull request number"; exit 2; }
[[ "$FLAVOR" =~ ^[a-z]+$ ]] || { echo "bad flavor"; exit 2; }

ID="$(gh api "repos/${REPO}/issues/${PR_NUMBER}/comments" --paginate \
  --jq ".[] | select(.user.login == \"github-actions[bot]\" and (.body | startswith(\"<!-- predeploy-check:${FLAVOR} -->\"))) | .id" | head -n 1)"

if [ -n "$ID" ]; then
  gh api -X PATCH "repos/${REPO}/issues/comments/${ID}" -F body=@check-result.md >/dev/null
  echo "updated comment ${ID}"
else
  gh pr comment "$PR_NUMBER" --repo "$REPO" --body-file check-result.md >/dev/null
  echo "posted a new comment"
fi
