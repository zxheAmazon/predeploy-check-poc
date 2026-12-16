# ci/forward: the code index scanner (vendored)

These files are a copy. They are maintained in the Amazon-internal package `SecurityHubCodeToCloud` under
`forward/src/`, where they have their own tests and their own measurements. The header of each file names the source
commit.

**Do not edit anything in this directory.** Change the file in that package, run `node --test forward/test/*.test.mjs`
there, and copy it again:

```bash
W=/path/to/SecurityHubCodeToCloud
SHA=$(git -C "$W" rev-parse HEAD)
for f in model hcl terraform wire assembly frames cdk cloudformation; do
  {
    echo "// VENDORED from the Amazon-internal package SecurityHubCodeToCloud, forward/src/$f.mjs"
    echo "// Source commit: $SHA"
    echo "// Do not edit here. Change it there, run its tests, and copy the file again (ci/forward/README.md)."
    cat "$W/forward/src/$f.mjs"
  } > "ci/forward/$f.mjs"
done
```

## What each file does

| File | What |
|---|---|
| `model.mjs` | The record: one row per resource, with the rule that a row with no file always carries a reason |
| `hcl.mjs` | A position-keeping block scan of `.tf` files. `terraform show -json` holds no source position at all |
| `terraform.mjs` | Plan address -> HCL block, and the `module "x" {` call site of a child module |
| `assembly.mjs`, `frames.mjs`, `cdk.mjs` | A CDK cloud assembly -> the file and line the CDK CLI recorded in `aws:cdk:creationStack` |
| `cloudformation.mjs` | A text scan of a JSON or YAML template, which keeps positions where a parse does not |
| `wire.mjs` | The records as the check request's `locations` field, and the `changedInThisChange` answer |

## Why the CDK step sets `CDK_DEBUG=true`

`aws:cdk:creationStack` is the only exact, recorded position a CDK app produces, and the CDK CLI writes it **only**
when `CDK_DEBUG=true`. Without it a cloud assembly holds no position and the check can only name the resource.

Measured on this repository's CDK app (`infra/cdk`, `npx cdk synth --quiet`, Node 22.18, three runs each,
2026-12-16, one stack with 5 resources):

| | run 1 | run 2 | run 3 |
|---|---|---|---|
| `cdk synth` | 9159 ms | 8583 ms | 8597 ms |
| `CDK_DEBUG=true cdk synth` | 8751 ms | 8771 ms | 8716 ms |

The two are the same within the spread of the runs: on an app this size the stack capture costs nothing measurable
next to the TypeScript compile and the CDK startup. It is a capture per construct, so a large app will pay more; this
measurement does not say how much. Measure it on your own app before turning it on in a slow pipeline:

```bash
cd infra/cdk && time npx cdk synth --quiet && time CDK_DEBUG=true npx cdk synth --quiet
```
