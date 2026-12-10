# Pre-deployment check — GitHub proof of concept

A proof of concept: a security check that runs in a GitHub workflow **before** an infrastructure change can deploy.

1. A pull request changes the infrastructure code (`infra/bucket.json`, a CloudFormation template).
2. The `predeploy-check` workflow sends the template to a check service. The service evaluates the security controls
   that are enabled for the target account.
3. **PASSED**: the pull request can merge.
4. **BLOCKED**: the required check fails, the reason is posted on the pull request, and a bot opens a second pull
   request with a fix into the same branch. The fix was checked again before the bot proposed it.
5. Merge the fix pull request. The check on the first pull request runs again and passes.

## How it is wired

- **No stored cloud key.** The workflow gets short-lived credentials through GitHub OIDC. The cloud role can call the
  check service and nothing else, and it trusts only this repository.
- **The check fails closed.** If the check cannot run, the job fails and the pull request cannot merge.
- **The fix bot is a GitHub App** with two permissions on this repository: contents (write) and pull requests (write).
  It opens pull requests. It does not merge them.
- **Branch protection** on `main` requires the `predeploy-check` status.

## Files

| File | Job |
|---|---|
| `infra/bucket.json` | Sample infrastructure (compliant baseline) |
| `.github/workflows/predeploy-check.yml` | The workflow |
| `ci/predeploy-check.mjs` | Calls the check, writes the result, sets the exit code |
| `ci/propose-fix.mjs` | Gets a fix plan, applies it, checks the patched template again |
| `ci/open-fix-pr.sh` | Opens the fix pull request as the bot |
| `ci/lib.mjs` | Signed API call, result summary, fix-plan applier |
| `ci/test.mjs` | Unit tests for the summary and the applier (`node --test ci/test.mjs`) |

## Try it

Open a pull request that sets the four `PublicAccessBlockConfiguration` values in `infra/bucket.json` to `false`.
