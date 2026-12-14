# Pre-deployment check — GitHub proof of concept

A proof of concept: a security check that runs in a GitHub workflow **before** an infrastructure change can deploy.
It supports three infrastructure-as-code flavors, each with its own folder and its own required check.

| Flavor | Default path here | What the check evaluates | Automatic fix |
|---|---|---|---|
| CloudFormation | `infra/cloudformation/bucket.json` | the template file | yes |
| CDK | `infra/cdk` | the synthesized template, plus the TypeScript source for fix suggestions | yes (edits the source) |
| Terraform | `infra/terraform` | the JSON of `terraform plan`, plus the `.tf` source for fix suggestions | yes (edits the source) |

The paths are the `path` input of the action, so another repository uses its own layout. See
[Use it in your repository](#use-it-in-your-repository).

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
- **The steps are a composite action.** `.github/actions/predeploy-check` holds them, with the paths, the mode and the
  controls as inputs. This repository's workflow is one caller of it; another repository is another caller. The
  scripts are read from the action, so a caller needs none of this repository's files.
- **The fix bot is a GitHub App** with two permissions on this repository: contents (write) and pull requests (write).
  It opens pull requests. It does not merge them. It is optional: with no app id and no private key the check still
  runs and still comments.
- **Branch protection** on `main` requires all three checks, and applies to administrators.

## Files

| File | Job |
|---|---|
| `.github/workflows/predeploy-check.yml` | The workflow of this repository (one job per flavor), which calls the action |
| `.github/actions/predeploy-check/action.yml` | The composite action: the steps of one check, with inputs |
| `ci/flavors.mjs` | The flavors, the path rules, and how each change becomes a check request |
| `ci/target-path.mjs` | Prints what the check reads, so the action and the scripts share one set of defaults |
| `ci/predeploy-check.mjs` | Calls the check, writes the result, sets the exit code |
| `ci/propose-fix.mjs` | Gets a fix, applies it, checks the patched change again |
| `ci/terraform-plan.sh` | Plans the Terraform change in a given directory with placeholder credentials, writes `plan.json` |
| `ci/post-comment.sh` | Posts or updates the flavor's comment on the pull request |
| `ci/open-fix-pr.sh` | Opens the fix pull request as the bot |
| `ci/lib.mjs` | Signed API call, result summary, fix appliers |
| `ci/tf-providers.mjs` | Reads the account of each Terraform provider block, and writes the override file of the plan |
| `ci/targets.mjs` | The check of several accounts: finds the accounts, runs one check per account, writes one result |
| `ci/aws.mjs` | Sign-in to a role with the OIDC token, and the read of an account's API URL, without an SDK |
| `ci/local-check.mjs` | The check on a developer's machine, before a pull request |
| `mcp/server.mjs` | An MCP server with one tool, `predeploy_check`, for a coding assistant |
| `ci/test.mjs`, `ci/test-targets.mjs` | Unit tests (`node --test ci/test.mjs ci/test-targets.mjs`) |

## Use it in your repository

The check is a composite action, so another repository calls it with its own paths. Nothing has to be copied.

```yaml
name: predeploy-check

on:
  pull_request:

permissions:
  id-token: write        # short-lived cloud credentials through OIDC
  contents: read
  pull-requests: write   # post the result on the pull request

jobs:
  predeploy-check:
    name: predeploy-check (terraform)
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
        with:
          ref: ${{ github.event.pull_request.head.sha }}
          persist-credentials: false

      - uses: OWNER/predeploy-check-poc/.github/actions/predeploy-check@main
        with:
          flavor: terraform
          path: live/network          # your directory, not this repository's
          mode: audit                 # warn first; switch to enforce when you are ready
          aws-role-arn: ${{ secrets.AWS_ROLE_ARN }}
          check-api-url: ${{ secrets.CHECK_API_URL }}
```

Replace `OWNER` with the owner of this repository, and pin `@main` to a tag or a commit you trust. Add one job per
flavor you use. The job name becomes the check name, so use the job name you want to require in branch protection.

### Inputs

| Input | Required | Default | What it means |
|---|---|---|---|
| `flavor` | yes | - | `cloudformation`, `cdk` or `terraform` |
| `path` | no | this repository's layout | What to check, relative to the repository root: the template **file** for `cloudformation`, the **directory** for `cdk` and `terraform`. An absolute path, or a path with `..`, is refused |
| `mode` | no | `enforce` | `enforce` fails the job on a denied change. `audit` only warns: the comment says the change would be blocked, and the fix bot still proposes a fix |
| `controls` | no | `live` | `live` uses the security controls the target account has enabled. `default` uses the service's own fixed default set |
| `aws-role-arn` | one account | - | The cloud role the job assumes through OIDC |
| `check-api-url` | one account | - | The base URL of the check service |
| `aws-role-name` | by target | - | The name of the role, with its path, that exists in every target account. See [Several target accounts](#several-target-accounts) |
| `default-account` | no | empty | By target: the account of a resource whose provider names no account, and of a CloudFormation or CDK change. 12 digits, in quotes |
| `aws-region` | no | `us-east-1` | The region the request to the check service is signed for |
| `fix-app-id` | no | empty | The GitHub App that opens the fix pull request. Empty opens no fix pull request; the comment stays |
| `fix-app-private-key` | no | empty | The private key of that GitHub App. Empty opens no fix pull request |

### The two secrets

A composite action cannot read repository secrets, so the caller passes them as inputs. Store them as repository
secrets and reference them in the workflow:

- `AWS_ROLE_ARN` — the cloud role the job assumes. Never write the role in the workflow file.
- `CHECK_API_URL` — the base URL of the check service. Never write the URL in the workflow file.

For the fix bot, add `FIX_APP_PRIVATE_KEY` as a secret and the app id as a repository variable. Leave both out to run
the check without a fix bot.

### Several target accounts

One change can deploy to several accounts: a Terraform configuration with one `provider "aws"` block per account.
Each account has its own check service and its own enabled controls, so the change is checked once per account, and
each account's service decides for its own resources only.

Give the action `aws-role-name` instead of `aws-role-arn` and `check-api-url`:

```yaml
      - uses: OWNER/predeploy-check-poc/.github/actions/predeploy-check@main
        with:
          flavor: terraform
          path: live/network
          aws-role-name: checks/predeploy-check-0123abcd   # the same name in every account
          default-account: "111122223333"                  # optional
```

What the job does then:

1. It reads the account of each provider block from the code: one literal account in `allowed_account_ids`, or a
   literal role ARN in `assume_role`. No account is written in the workflow file.
2. For each account it signs in to the role of that name with GitHub's OIDC token, reads that account's API URL from
   the parameter `/c2c/predeploy-check/api-url`, and sends the plan there.
3. It posts one comment with one row per account. The worst row decides the job.

Rules that hold in this mode:

- **A part that was not checked did not pass.** An account that refuses the sign-in, a provider that names no
  account, and a service that answers for another account each give a "Not checked" row, and the job fails.
- A provider whose account is built from a variable names no account here. Set `default-account`, or write the account
  as a literal value.
- The fix bot is not available in this mode yet.

### Permissions

The workflow needs the three permissions in the snippet above. `id-token: write` lets the job get short-lived cloud
credentials through OIDC, so no cloud key is stored. `contents: read` reads the change. `pull-requests: write` posts
the result comment.

### What the cloud role must allow

Keep the role as small as it can be:

- It may call the check service, and nothing else.
- Its trust policy trusts the GitHub OIDC provider, and only your repository. Match the full repository name, not a
  wildcard over the owner.
- With `controls: live` the service reads the enabled security controls of the **target** account itself. That read is
  the service's, not the role's, so the role needs no extra permission for it.
- The role needs no permission to deploy, to read your infrastructure, or to write anything.

## Check before the pull request

The same check runs on a developer's machine, before a commit. It calls the same service with the developer's own
AWS credentials, so the answer is what the pull request will get. The answer is advice: the service never blocks a
local check, and the check of the pull request stays the decision.

```bash
# from the root of your repository; one profile per target account
node /path/to/predeploy-check-poc/ci/local-check.mjs terraform live/network --profile dev --profile prod
```

- Needs Node 20, curl, the AWS CLI (2.10 or later) and, for Terraform, the `terraform` binary.
- The developer's role needs two permissions in each account: call `POST /v1/local-checks` of the check API, and
  read the parameter `/c2c/predeploy-check/api-url`. The service's stack has a managed policy with exactly these two.
- The Terraform plan runs on the machine with placeholder credentials. The plan file is removed after the check.
- An account with no profile is reported as "Not checked".
- Exit code 0 by default. With `--fail-on-deny` it is 1 on a denial and 2 when a part was not checked, so a git
  `pre-push` hook can use it.

### In a coding assistant (MCP)

`mcp/server.mjs` is an MCP server (stdio) with one tool, `predeploy_check`. The assistant calls it after it edits
infrastructure code and reads the failed controls back. Register it with the workspace as the working directory:

```json
{ "command": "node", "args": ["/path/to/predeploy-check-poc/mcp/server.mjs"], "env": { "PREDEPLOY_PROFILES": "dev,prod" } }
```

## Try it

Open a pull request that turns Block Public Access off in one of the three folders:

- CloudFormation: set the four `PublicAccessBlockConfiguration` values in `infra/cloudformation/bucket.json` to `false`.
- CDK: in `infra/cdk/lib/storage-stack.ts`, replace `BLOCK_ALL` with a `BlockPublicAccess` that sets the four values to `false`.
- Terraform: in `infra/terraform/main.tf`, set the four `aws_s3_bucket_public_access_block` values to `false`.
