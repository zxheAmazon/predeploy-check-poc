// Unit tests for the pure parts of the check client. Run: node --test ci/test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { summarize, resultMarkdown, applyOps, applyEdits, check, marker, fixPlan } from "./lib.mjs";
import { FLAVORS, buildRequest } from "./flavors.mjs";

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

test("resultMarkdown: a flavor without an automatic fix says so", () => {
  const md = resultMarkdown(FLAVORS.terraform, { blocked: true, checkId: "abc", problems: [{ kind: "CONTROL_FAILED", control: "S3.8", severity: "HIGH", resource: "r", detail: "d", help: null }] });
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

test("applyEdits: a symlink that points outside the root is refused", () => {
  const dir = tmp(); const out = tmp();
  fs.mkdirSync(path.join(dir, "lib"));
  fs.writeFileSync(path.join(out, "secret.ts"), "const a = 1;\n");
  fs.symlinkSync(path.join(out, "secret.ts"), path.join(dir, "lib/link.ts"));
  assert.throws(() => applyEdits(dir, [{ file: "lib/link.ts", start: 10, end: 11, oldText: "1", newText: "2" }]), /not allowed/);
  assert.equal(fs.readFileSync(path.join(out, "secret.ts"), "utf8"), "const a = 1;\n");
});

test("buildRequest: CloudFormation sends the template, CDK the synth plus the source, Terraform the plan", () => {
  const root = tmp();
  const w = (p, t) => { fs.mkdirSync(path.dirname(path.join(root, p)), { recursive: true }); fs.writeFileSync(path.join(root, p), t); };
  w("infra/cloudformation/bucket.json", '{"Resources":{}}');
  w("infra/cdk/cdk.out/Stack.template.json", '{"Resources":{"B":{}}}');
  w("infra/cdk/lib/stack.ts", "export {};"); w("infra/cdk/bin/app.ts", "export {};"); w("infra/cdk/lib/types.d.ts", "x"); w("infra/cdk/node_modules/m/i.ts", "x");
  w("infra/terraform/plan.json", '{"format_version":"1.2"}');
  assert.deepEqual(Object.keys(buildRequest("cloudformation", root).body), ["template"]);
  const cdk = buildRequest("cdk", root).body;
  assert.deepEqual(Object.keys(cdk).sort(), ["source", "template"]);
  assert.deepEqual(Object.keys(cdk.source).sort(), ["bin/app.ts", "lib/stack.ts"], "only lib and bin .ts files, not .d.ts or node_modules");
  assert.deepEqual(buildRequest("terraform", root).body, { plan: { format_version: "1.2" } });
  assert.throws(() => buildRequest("pulumi", root), /unknown flavor/);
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
