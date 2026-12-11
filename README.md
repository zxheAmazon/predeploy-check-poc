# Pre-deployment check — GitHub proof of concept

A proof of concept: a security check that runs in a GitHub workflow **before** an infrastructure change can deploy.
It supports three infrastructure-as-code flavors, each with its own folder and its own required check.

| Flavor | Folder | What the check evaluates | Automatic fix |
|---|---|---|---|
| CloudFormation | `infra/cloudformation` | the template file | yes |
| CDK | `infra/cdk` | the synthesized template, plus the TypeScript source for fix suggestions | yes (edits the source) |
| Terraform | `infra/terraform` | the JSON of `terraform plan`, plus the `.tf` source for fix suggestions | yes (edits the source) |

## What happens on a pull request

1. The `predeploy-check` workflow runs one job per flavor. All three always run, so a pull request that touches only
   one flavor still reports every required check.
2. Each job sends its change to a check service. The service reads the security controls the target account has enabled
   in Security Hub and uses them as the policy. The `controls` input can ask for the service's fixed default set
   instead. The result on the pull request and the job summary say which control set decided.
3. **PASSED**: the check is green.
4. **WOULD BE BLOCKED**: in audit mode (`mode: audit`) a change the controls deny does not fail the job. The comment
   and the job summary list the failed controls and say the change would be blocked in enforce mode, and the bot still
   proposes a fix. Use audit mode to warn first and block later.
5. **BLOCKED**: the check fails, the reason and a guidance link are posted on the pull request (one comment per flavor,
   updated in place on a rerun), and a bot opens a second pull request with a fix into the same branch. The bot applies
   the fix, builds the change again (a synth or a plan), and checks it again. It opens the pull request only when that
   second check passes. When the service has no fix for the code as written, the comment and its guidance link remain.
6. Merge the fix pull request. The check on the first pull request runs again and passes.

## How it is wired

- **No stored cloud key.** The workflow gets short-lived credentials through GitHub OIDC. The cloud role can call the
  check service and nothing else, and it trusts only this repository.
- **The Terraform plan and the CDK synth run before any credential exists.** Terraform plans with placeholder
  credentials and makes no provider API call. The fix step plans again after the credential step; `ci/terraform-plan.sh`
  removes the cloud credentials from its own process first.
- **Each check says where it ran.** The workflow sends the repository, the commit, the branch, the pull request number
  and the workflow run with the request. The service stores them with the result, so a console can list the check with
  a link to the pull request.
- **The check fails closed.** If the check cannot run, the job fails and the pull request cannot merge. This holds in
  audit mode too: audit mode softens a denial, never a check that did not run.
- **The fix bot is a GitHub App** with two permissions on this repository: contents (write) and pull requests (write).
  It opens pull requests. It does not merge them.
- **Branch protection** on `main` requires all three checks, and applies to administrators.

## Files

| File | Job |
|---|---|
| `.github/workflows/predeploy-check.yml` | The workflow (one job per flavor) |
| `ci/flavors.mjs` | The flavors and how each becomes a check request |
| `ci/predeploy-check.mjs` | Calls the check, writes the result, sets the exit code |
| `ci/propose-fix.mjs` | Gets a fix, applies it, checks the patched change again |
| `ci/terraform-plan.sh` | Plans the Terraform change with placeholder credentials and writes `plan.json` |
| `ci/post-comment.sh` | Posts or updates the flavor's comment on the pull request |
| `ci/open-fix-pr.sh` | Opens the fix pull request as the bot |
| `ci/lib.mjs` | Signed API call, result summary, fix appliers |
| `ci/test.mjs` | Unit tests (`node --test ci/test.mjs`) |

## Try it

Open a pull request that turns Block Public Access off in one of the three folders:

- CloudFormation: set the four `PublicAccessBlockConfiguration` values in `infra/cloudformation/bucket.json` to `false`.
- CDK: in `infra/cdk/lib/storage-stack.ts`, replace `BLOCK_ALL` with a `BlockPublicAccess` that sets the four values to `false`.
- Terraform: in `infra/terraform/main.tf`, set the four `aws_s3_bucket_public_access_block` values to `false`.
