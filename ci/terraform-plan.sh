#!/usr/bin/env bash
# Plan the Terraform change in a directory and export the plan as JSON (plan.json). The check evaluates that plan.
# Usage: bash terraform-plan.sh [directory]   The directory is relative to the repository root; the default is
# infra/terraform. An absolute path, or a path that walks up out of the repository, is refused.
# The plan runs with placeholder credentials and no provider API calls. Real cloud credentials are removed from this
# process first, so Terraform never sees one, also when the fix step calls this script after the OIDC step.
# The override file name must end in _override.tf: Terraform merges such a file over main.tf. Any other name is a
# duplicate provider. The override file and the binary plan are removed again; plan.json is git-ignored.
# The override holds one block per provider "aws" block of the directory (tf-providers.mjs writes it), so a
# configuration with several providers, one per cloud account, plans the same way.
set -euo pipefail
SCRIPTS="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
TARGET="${1:-infra/terraform}"
case "$TARGET" in
  /* | ?:[\\/]*) echo "the path must be relative to the repository root, not absolute"; exit 2 ;;
esac
case "/${TARGET}/" in
  */../*) echo "the path must not contain .."; exit 2 ;;
esac
cd "${GITHUB_WORKSPACE:-.}/${TARGET}"
unset AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY AWS_SESSION_TOKEN AWS_PROFILE AWS_WEB_IDENTITY_TOKEN_FILE AWS_ROLE_ARN
trap 'rm -f ci_local_override.tf tfplan' EXIT
node "${SCRIPTS}/tf-providers.mjs" . > ci_local_override.tf
# A provider that sets no Region falls back to this one. A Region the code sets wins.
export AWS_DEFAULT_REGION="${AWS_DEFAULT_REGION:-us-east-1}"
terraform init -input=false -no-color >/dev/null
terraform plan -input=false -no-color -out=tfplan >/dev/null
terraform show -json tfplan > plan.json
echo "plan written: ${TARGET}/plan.json"
