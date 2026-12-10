// Unit tests for the pure parts of the check client. Run: node --test ci/test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { summarize, resultMarkdown, applyOps } from "./lib.mjs";

const TEMPLATE = { Resources: { Bucket: { Type: "AWS::S3::Bucket", Properties: {
  PublicAccessBlockConfiguration: { BlockPublicAcls: false, BlockPublicPolicy: false, IgnorePublicAcls: false, RestrictPublicBuckets: false } } } } };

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

test("resultMarkdown: a blocked result names the control and says the pull request cannot merge; table cells are escaped", () => {
  const md = resultMarkdown("infra/bucket.json", { blocked: true, checkId: "abc", problems: [
    { kind: "CONTROL_FAILED", control: "S3.8", severity: "HIGH", resource: "Bucket", detail: "a | b\nc" }] });
  assert.match(md, /BLOCKED/);
  assert.match(md, /\| S3\.8 \| HIGH \| `Bucket` \| a \\\| b c \|/);
  assert.match(md, /cannot merge/);
  assert.match(resultMarkdown("f", { blocked: false, checkId: "abc", problems: [] }), /PASSED/);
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
