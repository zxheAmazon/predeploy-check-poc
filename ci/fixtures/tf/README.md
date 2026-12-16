# A real Terraform configuration and plan, for the tests

`ci/test-locations.mjs` needs a plan that is always there. `infra/terraform` has none: the check writes `plan.json`
and removes it again, so a test may not depend on it.

Produced with Terraform 1.17.3 and AWS provider 6.75.0, with placeholder credentials and no provider API call:

```
terraform init -input=false
terraform plan -refresh=false -input=false -lock=false -out=plan.bin
terraform show -json plan.bin > plan.json
```

Nothing was applied. `plan.json` holds `"errored": false` and `"complete": true`.

What it exercises, so the index is tested on real shapes: a root module resource, a `dynamic` block, `for_each`,
`count`, a local child module, a module nested inside that module, a `.tf.json` resource, and the real
`.terraform/modules/modules.json` that `terraform init` wrote.

The `.tf.json` resource (`aws_sns_topic.alerts`) is there on purpose: the scanner reads `.tf` only, so that resource
gets a record with `code: BLOCK_NOT_FOUND` and no line. A test asserts that, because a resource with no record must
never read as a resource with no problem.
