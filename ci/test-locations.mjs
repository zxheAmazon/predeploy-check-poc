// ci/locations.mjs: the code index this job builds and sends, and the diff it reads.
// Run: node --test ci/test-locations.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildLocations, changedRanges, parseChanged } from "./locations.mjs";
import { buildRequest } from "./flavors.mjs";

const REPO = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
// A real plan and the configuration it came from, committed under ci/fixtures/tf (see its README). infra/terraform
// holds no plan.json: the check writes one and removes it again, so a test may not depend on it.
const TF = "ci/fixtures/tf";
const plan = () => JSON.parse(fs.readFileSync(path.join(REPO, TF, "plan.json"), "utf8"));
const hasPlan = { skip: false };
// A git stub, so no test runs git and no test depends on this clone's history.
const fakeGit = (out) => (cmd, args) => { assert.equal(cmd, "git"); return out(args); };

test("a unified=0 diff becomes the changed line ranges, per file", () => {
  const d = ["diff --git a/infra/terraform/main.tf b/infra/terraform/main.tf",
    "--- a/infra/terraform/main.tf", "+++ b/infra/terraform/main.tf",
    "@@ -12,0 +13,4 @@", "+a", "+b", "+c", "+d",
    "@@ -40,2 +44,0 @@", // a pure deletion sits between new lines 44 and 45, so it claims both
    "--- a/README.md", "+++ b/README.md", "@@ -1 +1 @@", "-x", "+y",
    "--- a/top.yaml", "+++ b/top.yaml", "@@ -1,2 +0,0 @@", "-a", "-b"].join("\n"); // a deletion at the top claims line 1
  assert.deepEqual(parseChanged(d), { "infra/terraform/main.tf": [[13, 16], [44, 45]], "README.md": [[1, 1]], "top.yaml": [[1, 1]] });
  assert.deepEqual(parseChanged(""), {});
});

test("a commit that only removes lines from a resource marks that resource changed", () => {
  // The demo commit of deploy/platform/template.yaml: it removes the deletion protection of the load balancer
  // (resource lines 32-45) and the tags of the asset model (lines 48-59), and replaces the port of the security group.
  const d = ["--- a/t.yaml", "+++ b/t.yaml", "@@ -24,2 +24,2 @@", "-a", "-b", "+c", "+d",
    "@@ -41,4 +40,0 @@", "-e", "-f", "-g", "-h", "@@ -64,3 +59,0 @@", "-i", "-j", "-k"].join("\n");
  const changed = parseChanged(d)["t.yaml"];
  const hit = (s, e) => changed.some(([a, b]) => a <= e && s <= b);
  assert.ok(hit(16, 29), "the security group");
  assert.ok(hit(32, 45), "the load balancer");
  assert.ok(hit(48, 59), "the asset model");
});

test("a workflow run reads the pull request's own range; a machine reads the merge base", () => {
  const base = "a".repeat(40), head = "b".repeat(40);
  const inCi = changedRanges({ root: REPO, env: { CHECK_BASE: base, CHECK_HEAD: head }, run: fakeGit((a) => {
    assert.deepEqual(a, ["diff", "--unified=0", `${base}...${head}`]);
    return "+++ b/infra/terraform/main.tf\n@@ -1,0 +5,2 @@\n";
  }) });
  assert.deepEqual(inCi.changed, { "infra/terraform/main.tf": [[5, 6]] });
  assert.match(inCi.how, /^git diff --unified=0 aaaaaaa\.\.\.bbbbbbb$/);

  const local = changedRanges({ root: REPO, env: { CHECK_UPSTREAM: "origin/main" }, run: fakeGit((a) => {
    if (a[0] === "merge-base") { assert.deepEqual(a, ["merge-base", "HEAD", "origin/main"]); return `${"c".repeat(40)}\n`; }
    assert.deepEqual(a, ["diff", "--unified=0", "c".repeat(40)], "no range, so uncommitted edits count");
    return "+++ b/infra/terraform/main.tf\n@@ -1,0 +9,1 @@\n";
  }) });
  assert.deepEqual(local.changed, { "infra/terraform/main.tf": [[9, 9]] });
  assert.match(local.how, /the working tree/);
});

test("a diff that cannot be read gives null, never an empty set of changed lines", () => {
  const failed = changedRanges({ root: REPO, env: {}, run: () => { throw new Error("fatal: not a git repository"); } });
  assert.deepEqual([failed.changed, failed.how], [null, null]);
  assert.match(failed.why, /not a git repository/);
  const badRef = changedRanges({ root: REPO, env: { CHECK_UPSTREAM: "origin/../evil" }, run: () => { throw new Error("git must not run"); } });
  assert.deepEqual(badRef.changed, null);
  assert.match(badRef.why, /not a branch name/);
});

test("the Terraform index places every resource by a path from the repository root", hasPlan, () => {
  const r = buildLocations("terraform", { root: REPO, target: TF, plan: plan(), env: {}, run: fakeGit(() => { throw new Error("no git in this test"); }) });
  assert.ok(r.locations.length > 0, r.note);
  for (const l of r.locations) {
    assert.ok(l.address, "every record carries a join key");
    if (l.file) {
      assert.ok(l.file.startsWith(`${TF}/`), `${l.address} -> ${l.file} must be relative to the repository root`);
      assert.ok(fs.existsSync(path.join(REPO, l.file)), `${l.file} must be a file of this repository`);
      const lines = fs.readFileSync(path.join(REPO, l.file), "utf8").split("\n");
      assert.match(lines[l.startLine - 1], new RegExp(`^resource\\s+"${l.resourceType}"`), `${l.file}:${l.startLine} must be the block of ${l.address}`);
    } else {
      assert.ok(l.code, `${l.address} has no file, so it must say why`);
    }
  }
  // With no readable diff, nothing is claimed either way.
  assert.ok(r.locations.every((l) => l.changedInThisChange === null));
  assert.match(r.note, /could not be read/);
});

test("a diff inside one block marks that resource and leaves the others as not touched", hasPlan, () => {
  const first = buildLocations("terraform", { root: REPO, target: TF, plan: plan(), env: {}, run: fakeGit(() => { throw new Error("x"); }) }).locations.find((l) => l.file);
  const base = "a".repeat(40), head = "b".repeat(40);
  const r = buildLocations("terraform", { root: REPO, target: TF, plan: plan(), env: { CHECK_BASE: base, CHECK_HEAD: head }, run: fakeGit((a) => {
    assert.equal(a[0], "diff");
    return `+++ b/${first.file}\n@@ -1,0 +${first.startLine},1 @@\n`;
  }) });
  const hit = r.locations.filter((l) => l.changedInThisChange === true);
  assert.ok(hit.some((l) => l.address === first.address), `${first.address} must be marked: ${JSON.stringify(hit.map((l) => l.address))}`);
  assert.ok(r.locations.some((l) => l.changedInThisChange === false), "a resource the change did not touch is reported as such");
  assert.match(r.note, /changed lines read with git diff/);
});

test("a missing artifact is a note, never a thrown check", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "c2c-loc-"));
  const none = buildLocations("cdk", { root: dir, target: "infra/cdk", env: {}, run: () => "" });
  assert.deepEqual(none.locations, []);
  assert.match(none.note, /no cloud assembly/);
  assert.deepEqual(buildLocations("terraform", { root: dir, target: TF, plan: null, env: {} }).locations, []);
  assert.match(buildLocations("pulumi", { root: dir, target: "x", env: {} }).note, /no code index for pulumi/);
  // A template that is not there is reported, not thrown.
  const broken = buildLocations("cloudformation", { root: dir, target: "infra/cloudformation/bucket.json", env: {}, run: () => "" });
  assert.deepEqual(broken.locations, []);
  assert.match(broken.note, /could not be built/);
  fs.rmdirSync(dir);
});

test("the request carries the records and never the note, which no check route accepts", hasPlan, () => {
  const r = buildRequest("terraform", REPO, { CHECK_PATH: TF, CHECK_CONTROLS: "default", CHECK_MODE: "enforce", CHECK_UPSTREAM: "this-branch-does-not-exist" });
  assert.ok(Array.isArray(r.body.locations) && r.body.locations.length > 0);
  assert.equal(r.body.locationNote, undefined, "the note travels beside the body");
  assert.ok(typeof r.locationNote === "string" && r.locationNote.length > 0);
  // Off: the body is the body this repository sent before the index existed.
  const off = buildRequest("terraform", REPO, { CHECK_PATH: TF, CHECK_CONTROLS: "default", CHECK_MODE: "enforce", CHECK_LOCATIONS: "off" });
  assert.equal(off.body.locations, undefined);
  assert.deepEqual(Object.keys(off.body).sort(), ["plan", "source"]);
  assert.match(off.locationNote, /CHECK_LOCATIONS=off/);
});
