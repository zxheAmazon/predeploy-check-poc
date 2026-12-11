#!/usr/bin/env node
// Propose a verified fix for a change the pre-deployment check blocked.
//   cloudformation  ask the service for a fix plan, apply it to the template file.
//   cdk             apply the service's source edits to the TypeScript, synthesize again.
//   terraform       apply the service's source edits to the .tf files, plan again.
// In every flavor the patched change is checked again, and only a patched change the controls ALLOW is kept. That
// second check reads the controls' own verdict, not the enforced one, so audit mode never keeps a patch that the
// controls still deny.
// Writes the changed files in place, fix-summary.md (the pull request body) and fix-title.txt, and sets the step output
// `changed=true`. On any doubt it puts everything back, changes nothing, and exits non-zero: no pull request is better
// than a wrong one.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import { fixPlan, applyOps, applyEdits, check, summarize, setOutput } from "./lib.mjs";
import { FLAVORS, buildRequest, githubContext, requestOptions, resolveTargetPath } from "./flavors.mjs";

// The scripts call each other by their own location, so they are found when the action runs from another repository.
const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));

const key = process.argv[2];
const F = FLAVORS[key];
if (!F) { console.error("usage: node propose-fix.mjs <cloudformation|cdk|terraform>"); process.exit(2); }
if (!F.autoFix) { console.log(`No automatic fix is available for ${F.name} yet.`); process.exit(3); }

const target = resolveTargetPath(key, process.env.CHECK_PATH);

const give = (msg) => { console.log(msg); process.exit(3); };
const oneLine = (s) => String(s ?? "").replace(/\s+/g, " ").trim();
const pr = process.env.PR_NUMBER ? `#${process.env.PR_NUMBER}` : "the pull request";

let changedFiles = [];
let what = [];
let risks = [];
let cleared = [];
let recheckId = "";

if (key === "cloudformation") {
  const original = fs.readFileSync(target, "utf8");
  const plan = await fixPlan(original);
  const steps = Array.isArray(plan.steps) ? plan.steps : [];
  if (!steps.length || plan.after?.action !== "ALLOW" || (plan.residual ?? []).length) give("The service has no complete fix for this change. No pull request is opened.");
  const patchedText = JSON.stringify(applyOps(JSON.parse(original), steps.flatMap((s) => s.ops ?? [])), null, 2) + "\n";
  if (patchedText === original) give("The plan changes nothing in this file.");
  const github = githubContext();
  const recheck = summarize(check({ template: patchedText, ...requestOptions(), ...(github ? { github } : {}) }));
  if (recheck.denied) give("The patched template still fails the check. No pull request is opened.");
  fs.writeFileSync(target, patchedText);
  changedFiles = [target];
  what = steps.map((s) => oneLine(s.summary || "A property change"));
  risks = steps.map((s) => oneLine(s.riskNote)).filter(Boolean);
  cleared = steps.flatMap((s) => s.controlsCleared ?? []).map((k) => String(k).split("|")[0]);
  recheckId = recheck.checkId;
}

// CDK and Terraform: the service's edits are on the source. Build the change again from the patched source (a synth, or
// a plan) and check that. The edits are for .ts files in CDK and for .tf files in Terraform, nothing else.
const SOURCE_FLAVOR = {
  cdk: { ext: "ts", build: (root) => execFileSync("npx", ["cdk", "synth", "--quiet"], { cwd: root, stdio: "pipe", timeout: 180000 }) },
  terraform: { ext: "tf", build: (root) => execFileSync("bash", [path.join(SCRIPT_DIR, "terraform-plan.sh"), root], { stdio: "pipe", timeout: 180000 }) },
};
if (SOURCE_FLAVOR[key]) {
  const root = target;
  const decision = JSON.parse(fs.readFileSync("decision.json", "utf8"));
  const failed = decision.reasons.filter((r) => r.kind === "CONTROL_FAILED");
  const recs = (decision.recommendations ?? []).filter((r) => r.kind === "edit" && Array.isArray(r.edits) && r.edits.length);
  const covered = new Set(recs.map((r) => `${r.controlId}|${r.resource}`));
  if (!failed.length || failed.some((r) => !covered.has(`${r.controlId}|${r.resource}`))) give("The service has no source edit for every failed control. No pull request is opened.");

  // Apply the edits to the source, build again, check again. Put the source back unless the result passes.
  const originals = applyEdits(root, recs.flatMap((r) => r.edits), SOURCE_FLAVOR[key].ext);
  const restore = () => { for (const [file, text] of originals) fs.writeFileSync(file, text); };
  try {
    SOURCE_FLAVOR[key].build(root);
    const recheck = summarize(check(buildRequest(key).body));
    if (recheck.denied) { restore(); give("The patched source still fails the check. No pull request is opened."); }
    recheckId = recheck.checkId;
  } catch (e) {
    restore();
    give(`The patched source could not be checked (${oneLine(e.message).slice(0, 160)}). No pull request is opened.`);
  }
  changedFiles = [...originals.keys()].map((f) => path.relative(process.cwd(), f));
  what = recs.map((r) => oneLine(r.summary || "A source change"));
  risks = recs.flatMap((r) => r.risk?.notes ?? []).map(oneLine).filter(Boolean);
  cleared = recs.map((r) => r.controlId);
}

cleared = [...new Set(cleared)];
const lines = [
  `### Fix for the blocked pre-deployment check (${F.name}) on ${pr}`, "",
  "**What changes**", "",
  ...what.map((w) => `- ${w}`), "",
  `**Files:** ${changedFiles.map((f) => `\`${f}\``).join(", ")}`, "",
  cleared.length ? `**Controls cleared:** ${cleared.join(", ")}` : "", "",
  `**Verified before this pull request was opened:** the patched change was checked again and PASSED (check ID ${recheckId}).`, "",
  ...risks.slice(0, 3).map((r) => `**Risk:** ${r}`), "",
  `Merge this pull request into the branch of ${pr}. The check on ${pr} then runs again.`,
].filter((l, i, a) => !(l === "" && a[i - 1] === ""));
fs.writeFileSync("fix-summary.md", lines.join("\n") + "\n");
fs.writeFileSync("fix-title.txt", `Fix ${cleared.join(", ") || "the blocked check"} (${F.name}): ${what[0] ?? "apply the suggested change"}`.slice(0, 160) + "\n");
console.log(lines.join("\n"));
setOutput("changed", "true");
