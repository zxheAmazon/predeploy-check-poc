// Unit tests for the pure parts of the check client. Run: node --test ci/test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { summarize, resultMarkdown, applyOps, applyEdits, check, marker, fixPlan, controlSetPhrase } from "./lib.mjs";
import { FLAVORS, buildRequest, githubContext, readTfSource, requestOptions, resolveTargetPath } from "./flavors.mjs";

const TEMPLATE = { Resources: { Bucket: { Type: "AWS::S3::Bucket", Properties: {
  PublicAccessBlockConfiguration: { BlockPublicAcls: false, BlockPublicPolicy: false, IgnorePublicAcls: false, RestrictPublicBuckets: false } } } } };

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "predeploy-test-"));

test("summarize: DENY is blocked with one row per problem; ALLOW is not blocked", () => {
  const deny = summarize({ evaluatedAction: "DENY", decisionId: "abcdef0123456789", reasons: [
    { kind: "CONTROL_FAILED", controlId: "S3.8", severity: "HIGH", resource: "Bucket", detail: "public access block is off" }] });
  assert.equal(deny.blocked, true);
  assert.deepEqual(deny.problems.map((p) => [p.control, p.severity, p.resource]), [["S3.8", "HIGH", "Bucket"]]);
  assert.equal(deny.checkId, "abcdef012345");
  const allow = summarize({ evaluatedAction: "ALLOW", decisionId: "x", reasons: [] });
  assert.equal(allow.blocked, false);
  assert.deepEqual(allow.problems, []);
});

test("summarize: only a link to the public AWS documentation is kept as guidance", () => {
  const d = (url) => ({ evaluatedAction: "DENY", decisionId: "x", reasons: [{ kind: "CONTROL_FAILED", controlId: "S3.8", severity: "HIGH", resource: "B", detail: "d" }],
    controls: { results: [{ controlId: "S3.8", resource: "B", remediationUrl: url }] } });
  assert.equal(summarize(d("https://docs.aws.amazon.com/AmazonS3/latest/userguide/x.html")).problems[0].help, "https://docs.aws.amazon.com/AmazonS3/latest/userguide/x.html");
  for (const bad of ["http://docs.aws.amazon.com/x", "https://evil.example/docs.aws.amazon.com/", "javascript:alert(1)", "https://docs.aws.amazon.com/x) [click](https://evil.example", null]) {
    assert.equal(summarize(d(bad)).problems[0].help, null, String(bad));
  }
});

test("resultMarkdown: names the control, the flavor and the marker; says the PR cannot merge; escapes table cells", () => {
  const F = FLAVORS.cdk;
  const md = resultMarkdown(F, { blocked: true, checkId: "abc", problems: [
    { kind: "CONTROL_FAILED", control: "S3.8", severity: "HIGH", resource: "Bucket", detail: "a | b\nc", help: "https://docs.aws.amazon.com/x" }] });
  assert.ok(md.startsWith(marker("cdk")), "the first line is the flavor's marker");
  assert.match(md, /\(CDK\)/);
  assert.match(md, /BLOCKED/);
  assert.match(md, /\| S3\.8 \| HIGH \| `Bucket` \| a \\\| b c \| \[Guidance\]\(https:\/\/docs\.aws\.amazon\.com\/x\) \|/);
  assert.match(md, /cannot merge/);
  assert.doesNotMatch(md, /automatic fix is not available/);
  assert.match(resultMarkdown(F, { blocked: false, checkId: "abc", problems: [] }), /PASSED/);
});

test("resultMarkdown: a flavor without an automatic fix says so; every flavor here has one", () => {
  assert.deepEqual(Object.values(FLAVORS).map((f) => f.autoFix), [true, true, true]);
  const md = resultMarkdown({ ...FLAVORS.terraform, autoFix: false }, { blocked: true, checkId: "abc", problems: [{ kind: "CONTROL_FAILED", control: "S3.8", severity: "HIGH", resource: "r", detail: "d", help: null }] });
  assert.match(md, /automatic fix is not available for Terraform/);
  assert.match(md, /\| - \|$/m, "no guidance link, so a dash");
});

test("each flavor owns a different marker, so one comment never overwrites another", () => {
  assert.equal(new Set(Object.keys(FLAVORS).map(marker)).size, 3);
});

test("check: returns a decision; fails closed on a service error, a missing field, or an unknown verdict", () => {
  const ok = { status: 200, body: { evaluatedAction: "ALLOW", reasons: [] } };
  assert.equal(check({ template: "{}" }, () => ok).evaluatedAction, "ALLOW");
  assert.throws(() => check({}, () => ({ status: 500, body: null })), /no decision \(HTTP 500\)/);
  assert.throws(() => check({}, () => ({ status: 200, body: { evaluatedAction: "ALLOW" } })), /no decision/);
  assert.throws(() => check({}, () => ({ status: 200, body: { evaluatedAction: "MAYBE", reasons: [] } })), /no decision/);
  assert.throws(() => check({}, () => ({ status: 200, body: null })), /no decision/);
});

test("applyOps: a set replaces the values and keeps the file's key order; the input is not changed", () => {
  const ops = [{ op: "set", resource: "Bucket", path: ["PublicAccessBlockConfiguration"],
    value: { RestrictPublicBuckets: true, IgnorePublicAcls: true, BlockPublicPolicy: true, BlockPublicAcls: true } }];
  const out = applyOps(TEMPLATE, ops);
  const pab = out.Resources.Bucket.Properties.PublicAccessBlockConfiguration;
  assert.deepEqual(pab, { BlockPublicAcls: true, BlockPublicPolicy: true, IgnorePublicAcls: true, RestrictPublicBuckets: true });
  assert.deepEqual(Object.keys(pab), ["BlockPublicAcls", "BlockPublicPolicy", "IgnorePublicAcls", "RestrictPublicBuckets"], "the file's own key order");
  assert.equal(TEMPLATE.Resources.Bucket.Properties.PublicAccessBlockConfiguration.BlockPublicAcls, false, "the input is untouched");
});

test("applyOps: set creates missing parents; delete removes a key; removeResource removes the resource", () => {
  const made = applyOps(TEMPLATE, [{ op: "set", resource: "Bucket", path: ["VersioningConfiguration", "Status"], value: "Enabled" }]);
  assert.equal(made.Resources.Bucket.Properties.VersioningConfiguration.Status, "Enabled");
  const gone = applyOps(TEMPLATE, [{ op: "delete", resource: "Bucket", path: ["PublicAccessBlockConfiguration", "BlockPublicAcls"] }]);
  assert.equal("BlockPublicAcls" in gone.Resources.Bucket.Properties.PublicAccessBlockConfiguration, false);
  assert.deepEqual(applyOps(TEMPLATE, [{ op: "removeResource", resource: "Bucket" }]).Resources, {});
});

test("applyOps: refuses an unknown resource, an unknown operation and a prototype key", () => {
  assert.throws(() => applyOps(TEMPLATE, [{ op: "set", resource: "Ghost", path: ["X"], value: 1 }]), /does not have/);
  assert.throws(() => applyOps(TEMPLATE, [{ op: "exec", resource: "Bucket", path: ["X"], value: 1 }]), /unsupported operation/);
  assert.throws(() => applyOps(TEMPLATE, [{ op: "set", resource: "Bucket", path: ["__proto__", "polluted"], value: 1 }]), /not allowed/);
  assert.equal({}.polluted, undefined);
});

test("applyEdits: applies several edits last-first, writes the file, and returns the originals so they can be put back", () => {
  const dir = tmp(); fs.mkdirSync(path.join(dir, "lib"));
  const src = "const a = 1;\nconst b = 2;\n";
  fs.writeFileSync(path.join(dir, "lib/x.ts"), src);
  const edits = [
    { file: "lib/x.ts", start: 10, end: 11, oldText: "1", newText: "100" },
    { file: "lib/x.ts", start: 23, end: 24, oldText: "2", newText: "200" },
  ];
  assert.equal(src.slice(10, 11), "1"); assert.equal(src.slice(23, 24), "2");
  const originals = applyEdits(dir, edits);
  assert.equal(fs.readFileSync(path.join(dir, "lib/x.ts"), "utf8"), "const a = 100;\nconst b = 200;\n");
  assert.equal([...originals.values()][0], src);
});

test("applyEdits: refuses a path outside the root, a non-ts file, a stale edit, an overlap and a malformed edit, and writes nothing", () => {
  const dir = tmp(); fs.mkdirSync(path.join(dir, "lib"));
  const file = path.join(dir, "lib/x.ts");
  fs.writeFileSync(file, "const a = 1;\n");
  fs.writeFileSync(path.join(dir, "notes.txt"), "x");
  const e = (o) => ({ file: "lib/x.ts", start: 10, end: 11, oldText: "1", newText: "2", ...o });
  assert.throws(() => applyEdits(dir, [e({ file: "../outside.ts" })]), /not allowed/);
  assert.throws(() => applyEdits(dir, [e({ file: "/etc/passwd" })]), /not allowed/);
  assert.throws(() => applyEdits(dir, [e({ file: "notes.txt" })]), /not allowed/);
  assert.throws(() => applyEdits(dir, [e({ oldText: "9" })]), /source changed/);
  assert.throws(() => applyEdits(dir, [e({ start: "10" })]), /malformed/);
  assert.throws(() => applyEdits(dir, [e({ start: 8, end: 12, oldText: " = 1" }), e({ start: 10, end: 11 })]), /overlapping/);
  assert.equal(fs.readFileSync(file, "utf8"), "const a = 1;\n", "no failed call wrote anything");
});

test("applyEdits: Terraform edits go to .tf files only, CDK edits to .ts files only", () => {
  const dir = tmp();
  const tf = 'resource "x" "y" {\n  a = false\n}\n';
  fs.writeFileSync(path.join(dir, "main.tf"), tf);
  fs.writeFileSync(path.join(dir, "main.ts"), "const a = false;\n");
  fs.writeFileSync(path.join(dir, "terraform.tfvars"), "a = false\n");
  const at = tf.indexOf("false");
  const e = (file, start) => ({ file, start, end: start + 5, oldText: "false", newText: "true" });
  assert.throws(() => applyEdits(dir, [e("main.tf", at)]), /not allowed/, "the default is .ts");
  assert.throws(() => applyEdits(dir, [e("main.ts", 10)], "tf"), /not allowed/);
  assert.throws(() => applyEdits(dir, [e("terraform.tfvars", 4)], "tf"), /not allowed/);
  assert.throws(() => applyEdits(dir, [e("../main.tf", at)], "tf"), /not allowed/);
  assert.throws(() => applyEdits(dir, [e("main.tf", at)], "sh"), /file type/);
  assert.throws(() => applyEdits(dir, [e("main.tf", at)], ".*"), /file type/);
  assert.equal(fs.readFileSync(path.join(dir, "main.tf"), "utf8"), tf, "no failed call wrote anything");
  const originals = applyEdits(dir, [e("main.tf", at)], "tf");
  assert.equal(fs.readFileSync(path.join(dir, "main.tf"), "utf8"), tf.replace("false", "true"));
  assert.equal([...originals.values()][0], tf);
});

test("applyEdits: a symlink that points outside the root is refused", () => {
  const dir = tmp(); const out = tmp();
  fs.mkdirSync(path.join(dir, "lib"));
  fs.writeFileSync(path.join(out, "secret.ts"), "const a = 1;\n");
  fs.symlinkSync(path.join(out, "secret.ts"), path.join(dir, "lib/link.ts"));
  assert.throws(() => applyEdits(dir, [{ file: "lib/link.ts", start: 10, end: 11, oldText: "1", newText: "2" }]), /not allowed/);
  assert.equal(fs.readFileSync(path.join(out, "secret.ts"), "utf8"), "const a = 1;\n");
});

test("buildRequest: CloudFormation sends the template, CDK the synth plus the source, Terraform the plan plus the .tf source", () => {
  const root = tmp();
  const w = (p, t) => { fs.mkdirSync(path.dirname(path.join(root, p)), { recursive: true }); fs.writeFileSync(path.join(root, p), t); };
  w("infra/cloudformation/bucket.json", '{"Resources":{}}');
  w("infra/cdk/cdk.out/Stack.template.json", '{"Resources":{"B":{}}}');
  w("infra/cdk/lib/stack.ts", "export {};"); w("infra/cdk/bin/app.ts", "export {};"); w("infra/cdk/lib/types.d.ts", "x"); w("infra/cdk/node_modules/m/i.ts", "x");
  w("infra/terraform/plan.json", '{"format_version":"1.2"}');
  w("infra/terraform/main.tf", "# main"); w("infra/terraform/buckets.tf", "# buckets");
  w("infra/terraform/ci_local_override.tf", 'provider "aws" { secret_key = "placeholder" }'); w("infra/terraform/override.tf", "# o");
  w("infra/terraform/terraform.tfvars", "x = 1"); w("infra/terraform/terraform.tfstate", "{}"); w("infra/terraform/.terraform/modules/m/main.tf", "# m");
  // `controls: default` leaves the optional fields out, so each assertion below is the flavor's own payload.
  const plain = { CHECK_CONTROLS: "default" };
  assert.deepEqual(Object.keys(buildRequest("cloudformation", root, plain).body), ["template"]);
  const cdk = buildRequest("cdk", root, plain).body;
  assert.deepEqual(Object.keys(cdk).sort(), ["source", "template"]);
  assert.deepEqual(Object.keys(cdk.source).sort(), ["bin/app.ts", "lib/stack.ts"], "only lib and bin .ts files, not .d.ts or node_modules");
  assert.deepEqual(buildRequest("terraform", root, plain).body, { plan: { format_version: "1.2" }, source: { "buckets.tf": "# buckets", "main.tf": "# main" } });
  assert.deepEqual(Object.keys(readTfSource(root)), ["buckets.tf", "main.tf"], "no override file, no tfvars, no state, nothing under .terraform");
  assert.throws(() => buildRequest("pulumi", root, plain), /unknown flavor/);
  // In a workflow run every flavor also says where the check ran.
  const env = { GITHUB_REPOSITORY: "octo-org/infra", CHECK_COMMIT: SHA, CHECK_PR: "7" };
  for (const f of Object.keys(FLAVORS)) assert.deepEqual(buildRequest(f, root, env).body.github, { repository: "octo-org/infra", commit: SHA, pullRequest: 7 }, f);
});

const SHA = "0123456789abcdef0123456789abcdef01234567";
test("githubContext: the repository and the commit are needed; a part that is not a plain value is left out, never sent", () => {
  const env = { GITHUB_REPOSITORY: "octo-org/infra", CHECK_COMMIT: SHA, CHECK_REF: "feature/public-bucket", CHECK_PR: "12", GITHUB_RUN_ID: "9876543210", CHECK_JOB: "predeploy-check (terraform)" };
  assert.deepEqual(githubContext(env), { repository: "octo-org/infra", commit: SHA, ref: "feature/public-bucket", pullRequest: 12, runId: "9876543210", job: "predeploy-check (terraform)" });
  assert.deepEqual(githubContext({ GITHUB_REPOSITORY: "octo-org/infra", GITHUB_SHA: SHA }), { repository: "octo-org/infra", commit: SHA }, "the event commit when no head commit is given");
  // On a pull request GITHUB_SHA is the merge commit. The head commit is the one the pull request shows.
  assert.equal(githubContext({ ...env, GITHUB_SHA: "f".repeat(40) }).commit, SHA);
  assert.equal(githubContext({}), undefined, "not in a workflow");
  assert.equal(githubContext({ ...env, GITHUB_REPOSITORY: "https://evil.example/o/r" }), undefined);
  assert.equal(githubContext({ ...env, CHECK_COMMIT: "main" }), undefined);
  const odd = githubContext({ ...env, CHECK_REF: "feat#1 x", CHECK_PR: "12; rm", GITHUB_RUN_ID: "1/../2", CHECK_JOB: "<b>" });
  assert.deepEqual(odd, { repository: "octo-org/infra", commit: SHA }, "an odd branch name does not fail the check; it is not sent");
  assert.equal(githubContext({ ...env, CHECK_REF: "a/../b" }).ref, undefined);
});

test("resolveTargetPath: an empty path gives this repository's layout; a custom path is kept; an unknown flavor is refused", () => {
  assert.equal(resolveTargetPath("cloudformation", ""), "infra/cloudformation/bucket.json");
  assert.equal(resolveTargetPath("cdk", undefined), "infra/cdk");
  assert.equal(resolveTargetPath("terraform", null), "infra/terraform");
  assert.equal(resolveTargetPath("terraform", "  "), "infra/terraform", "whitespace is empty");
  assert.equal(resolveTargetPath("terraform", "stacks/network"), "stacks/network");
  assert.equal(resolveTargetPath("terraform", "stacks/network/"), "stacks/network", "a trailing slash is dropped");
  assert.equal(resolveTargetPath("cloudformation", "templates/db.yaml"), "templates/db.yaml");
  assert.equal(resolveTargetPath("terraform", "a..b"), "a..b", "two dots inside a name are not a walk up");
  assert.throws(() => resolveTargetPath("pulumi", "x"), /unknown flavor/);
});

test("resolveTargetPath: refuses an absolute path and a path that walks out of the repository", () => {
  for (const bad of ["/etc", "/etc/passwd", "C:\\windows", "..", "../secrets", "a/../../b", "infra/..", "./../x"]) {
    assert.throws(() => resolveTargetPath("terraform", bad), /must be relative|must not contain/, bad);
  }
});

test("buildRequest: a custom path decides what each flavor reads and what the comment names", () => {
  const root = tmp();
  const w = (p, t) => { fs.mkdirSync(path.dirname(path.join(root, p)), { recursive: true }); fs.writeFileSync(path.join(root, p), t); };
  w("templates/db.json", '{"Resources":{"Db":{}}}');
  w("stacks/net/cdk.out/Net.template.json", '{"Resources":{"Vpc":{}}}');
  w("stacks/net/lib/net.ts", "export const a = 1;");
  w("stacks/net/bin/app.ts", "export const b = 2;");
  w("live/plan.json", '{"format_version":"1.3"}');
  w("live/main.tf", "# live");
  w("live/ci_local_override.tf", "# override");
  // The default layout is untouched and unused, so a wrong read would be visible.
  w("infra/cloudformation/bucket.json", '{"Resources":{"WRONG":{}}}');

  const cfn = buildRequest("cloudformation", root, { CHECK_PATH: "templates/db.json", CHECK_CONTROLS: "default" });
  assert.equal(cfn.file, "templates/db.json");
  assert.deepEqual(JSON.parse(cfn.body.template), { Resources: { Db: {} } });

  const cdk = buildRequest("cdk", root, { CHECK_PATH: "stacks/net", CHECK_CONTROLS: "default" });
  assert.equal(cdk.file, "stacks/net");
  assert.deepEqual(JSON.parse(cdk.body.template), { Resources: { Vpc: {} } });
  assert.deepEqual(Object.keys(cdk.body.source).sort(), ["bin/app.ts", "lib/net.ts"]);

  const tf = buildRequest("terraform", root, { CHECK_PATH: "live", CHECK_CONTROLS: "default" });
  assert.equal(tf.file, "live");
  assert.deepEqual(tf.body, { plan: { format_version: "1.3" }, source: { "main.tf": "# live" } }, "no override file");

  // The options and the path are independent.
  const both = buildRequest("terraform", root, { CHECK_PATH: "live", CHECK_MODE: "audit" });
  assert.equal(both.body.enabledControls, "live");
  assert.equal(both.body.mode, "AUDIT");
});

test("buildRequest: a refused path stops the request, so nothing unchecked is sent", () => {
  const root = tmp();
  for (const bad of ["/etc/passwd", "../outside", "a/../../b"]) {
    for (const f of Object.keys(FLAVORS)) {
      assert.throws(() => buildRequest(f, root, { CHECK_PATH: bad }), /must be relative|must not contain/, `${f} ${bad}`);
    }
  }
});

test("predeploy-check: a refused path fails the job closed in both modes and says why", () => {
  const script = path.join(path.dirname(fileURLToPath(import.meta.url)), "predeploy-check.mjs");
  for (const CHECK_MODE of ["enforce", "audit"]) {
    for (const CHECK_PATH of ["../outside", "/etc/passwd"]) {
      const dir = tmp();
      const r = spawnSync(process.execPath, [script, "terraform"], { cwd: dir, encoding: "utf8",
        env: { ...process.env, CHECK_PATH, CHECK_MODE, GITHUB_OUTPUT: "", GITHUB_STEP_SUMMARY: "" } });
      assert.equal(r.status, 2, `${CHECK_MODE} ${CHECK_PATH}: the job must fail closed`);
      assert.match(r.stdout, /NOT CHECKED/);
      assert.match(r.stdout, /must not contain \.\.|must be relative/);
      assert.match(fs.readFileSync(path.join(dir, "check-result.md"), "utf8"), /NOT CHECKED/, "the pull request is told");
    }
  }
});

test("resultMarkdown: names the path that was checked, and this repository's default when none is given", () => {
  const s = { blocked: false, controlSet: null, checkId: "abc", problems: [] };
  assert.match(resultMarkdown(FLAVORS.terraform, s, "live/network"), /`live\/network` was checked before deploy/);
  assert.match(resultMarkdown(FLAVORS.terraform, s), /`infra\/terraform` was checked before deploy/);
  assert.match(resultMarkdown(FLAVORS.cloudformation, s), /`infra\/cloudformation\/bucket\.json` was checked before deploy/);
});

test("requestOptions: live is the default and asks for the account's enabled controls; default asks for nothing; an unknown value is refused", () => {
  assert.deepEqual(requestOptions({}), { enabledControls: "live" }, "the default");
  assert.deepEqual(requestOptions({ CHECK_CONTROLS: "" }), { enabledControls: "live" }, "an empty input is the default");
  assert.deepEqual(requestOptions({ CHECK_CONTROLS: " LIVE " }), { enabledControls: "live" });
  assert.deepEqual(requestOptions({ CHECK_CONTROLS: "default" }), {});
  assert.throws(() => requestOptions({ CHECK_CONTROLS: "all" }), /unknown controls all/);
});

test("buildRequest: every flavor asks for the account's enabled controls by default, and drops the field for controls=default", () => {
  const root = tmp();
  const w = (p, t) => { fs.mkdirSync(path.dirname(path.join(root, p)), { recursive: true }); fs.writeFileSync(path.join(root, p), t); };
  w("infra/cloudformation/bucket.json", '{"Resources":{}}');
  w("infra/cdk/cdk.out/Stack.template.json", '{"Resources":{}}');
  w("infra/terraform/plan.json", '{"format_version":"1.2"}');
  w("infra/terraform/main.tf", "# main");
  for (const f of Object.keys(FLAVORS)) {
    assert.equal(buildRequest(f, root, {}).body.enabledControls, "live", f);
    assert.equal("enabledControls" in buildRequest(f, root, { CHECK_CONTROLS: "default" }).body, false, f);
  }
});

test("controlSetPhrase: names the account's controls or the default set; an answer without the field reports nothing", () => {
  const d = (policySource) => ({ controls: { policySource } });
  assert.equal(controlSetPhrase(d("securityhub:BatchGetSecurityControls")), "the controls this account has enabled in Security Hub");
  assert.equal(controlSetPhrase(d("poc default controls")), "the default control set");
  for (const missing of [{}, { controls: {} }, d(""), d("  "), d(null), d(7), d("something else")]) {
    assert.equal(controlSetPhrase(missing), null, JSON.stringify(missing));
  }
});

test("resultMarkdown: the comment says which control set decided, and says 'not reported' when the answer has none", () => {
  const F = FLAVORS.terraform;
  const s = (controlSet) => ({ blocked: false, controlSet, checkId: "abc", problems: [] });
  assert.match(resultMarkdown(F, s("the controls this account has enabled in Security Hub")),
    /`infra\/terraform` was checked before deploy against the controls this account has enabled in Security Hub\./);
  assert.match(resultMarkdown(F, s("the default control set")), /was checked before deploy against the default control set\./);
  assert.match(resultMarkdown(F, s(null)), /was checked before deploy\. The control set is not reported\./);
  assert.doesNotMatch(resultMarkdown(F, s(null)), /enabled for the target account/, "the old claim is gone");
});

test("requestOptions: audit sends mode AUDIT; enforce is the default and sends no mode; an unknown mode is refused", () => {
  assert.equal("mode" in requestOptions({}), false, "enforce is the default");
  assert.equal("mode" in requestOptions({ CHECK_MODE: "enforce" }), false);
  assert.equal(requestOptions({ CHECK_MODE: "audit" }).mode, "AUDIT");
  assert.equal(requestOptions({ CHECK_MODE: " AUDIT " }).mode, "AUDIT");
  assert.deepEqual(requestOptions({ CHECK_MODE: "audit", CHECK_CONTROLS: "default" }), { mode: "AUDIT" });
  assert.throws(() => requestOptions({ CHECK_MODE: "warn" }), /unknown mode warn/);
});

test("summarize: enforce mode is unchanged; audit mode denies and still passes the job", () => {
  const deny = { evaluatedAction: "DENY", decisionId: "x", reasons: [{ kind: "CONTROL_FAILED", controlId: "S3.8", severity: "HIGH", resource: "B", detail: "d" }] };
  // Enforce: the service enforces its own verdict, or reports no enforcement at all. Both fail the job.
  for (const d of [deny, { ...deny, enforcementAction: "DENY", enforcementMode: "ENFORCE" }]) {
    const s = summarize(d);
    assert.deepEqual([s.blocked, s.denied, s.audit], [true, true, false]);
  }
  // Audit: the controls deny, the service allows. The job passes and the problems are still listed.
  const audit = summarize({ ...deny, enforcementAction: "ALLOW", enforcementMode: "AUDIT" });
  assert.deepEqual([audit.blocked, audit.denied, audit.audit], [false, true, true]);
  assert.equal(audit.problems.length, 1, "the failed controls are still listed");
  // An allowed change is never an audit case, in either mode.
  for (const enforcementAction of ["ALLOW", undefined]) {
    const s = summarize({ evaluatedAction: "ALLOW", decisionId: "x", reasons: [], enforcementAction });
    assert.deepEqual([s.blocked, s.denied, s.audit], [false, false, false]);
  }
});

test("resultMarkdown: audit mode says the change would be blocked and lists the controls; enforce still says cannot merge", () => {
  const F = FLAVORS.terraform;
  const problems = [{ kind: "CONTROL_FAILED", control: "S3.8", severity: "HIGH", resource: "B", detail: "d", help: null }];
  const audit = resultMarkdown(F, { blocked: false, denied: true, audit: true, controlSet: null, checkId: "abc", problems });
  assert.match(audit, /WOULD BE BLOCKED \(audit mode\)/);
  assert.match(audit, /would be blocked/);
  assert.match(audit, /does not fail the job/);
  assert.match(audit, /\| S3\.8 \| HIGH \| `B` \|/, "the failed controls are listed as in enforce mode");
  assert.doesNotMatch(audit, /❌/);
  const enforce = resultMarkdown(F, { blocked: true, denied: true, audit: false, controlSet: null, checkId: "abc", problems });
  assert.match(enforce, /❌ BLOCKED/);
  assert.match(enforce, /cannot merge/);
  assert.doesNotMatch(enforce, /audit mode/);
  const pass = resultMarkdown(F, { blocked: false, denied: false, audit: false, controlSet: null, checkId: "abc", problems: [] });
  assert.match(pass, /✅ PASSED/);
  assert.doesNotMatch(pass, /would be blocked/);
});

test("summarize: carries the control set the decision reports", () => {
  const base = { evaluatedAction: "ALLOW", decisionId: "x", reasons: [] };
  assert.equal(summarize({ ...base, controls: { policySource: "securityhub:BatchGetSecurityControls" } }).controlSet,
    "the controls this account has enabled in Security Hub");
  assert.equal(summarize(base).controlSet, null);
});

test("buildRequest: CDK fails closed when there is not exactly one synthesized template", () => {
  const root = tmp(); fs.mkdirSync(path.join(root, "infra/cdk/cdk.out"), { recursive: true });
  assert.throws(() => buildRequest("cdk", root), /found 0/);
  fs.writeFileSync(path.join(root, "infra/cdk/cdk.out/A.template.json"), "{}");
  fs.writeFileSync(path.join(root, "infra/cdk/cdk.out/B.template.json"), "{}");
  assert.throws(() => buildRequest("cdk", root), /found 2/);
});

test("fixPlan: returns the plan result; refuses a job id that is not a plain id; fails when the job ends without a result", async () => {
  const calls = [];
  const call = (m, r) => { calls.push(`${m} ${r}`); return r === "/v1/fix-plans" ? { status: 202, body: { jobId: "job-12345678" } } : { status: 200, body: { status: "DONE", result: { steps: [1] } } }; };
  assert.deepEqual(await fixPlan("{}", { call, pollMs: 1 }), { steps: [1] });
  assert.deepEqual(calls, ["POST /v1/fix-plans", "GET /v1/fix-plans/job-12345678"]);
  await assert.rejects(fixPlan("{}", { call: () => ({ status: 202, body: { jobId: "../../x" } }), pollMs: 1 }), /not accepted/);
  const failed = (m) => (m === "POST" ? { status: 202, body: { jobId: "job-12345678" } } : { status: 200, body: { status: "FAILED" } });
  await assert.rejects(fixPlan("{}", { call: failed, pollMs: 1 }), /without a result/);
});
