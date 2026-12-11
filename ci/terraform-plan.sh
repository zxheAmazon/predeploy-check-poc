#!/usr/bin/env bash
# Plan the Terraform change in a directory and export the plan as JSON (plan.json). The check evaluates that plan.
# Usage: bash terraform-plan.sh [directory]   The directory is relative to the repository root; the default is
# infra/terraform. An absolute path, or a path that walks up out of the repository, is refused.
# The plan runs with placeholder credentials and no provider API calls. Real cloud credentials are removed from this
# process first, so Terraform never sees one, also when the fix step calls this script after the OIDC step.
# The override file name must end in _override.tf: Terraform merges such a file over main.tf. Any other name is a
# duplicate provider. The override file and the binary plan are removed again; plan.json is git-ignored.
set -euo pipefail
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
cat > ci_local_override.tf <<'EOF'
provider "aws" {
  region                      = "us-east-1"
  access_key                  = "placeholder"
  secret_key                  = "placeholder"
  skip_credentials_validation = true
  skip_requesting_account_id  = true
  skip_metadata_api_check     = true
}
EOF
terraform init -input=false -no-color >/dev/null
terraform plan -input=false -no-color -out=tfplan >/dev/null
terraform show -json tfplan > plan.json
echo "plan written: ${TARGET}/plan.json"
