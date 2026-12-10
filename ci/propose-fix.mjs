#!/usr/bin/env node
// Propose a fix for a template the pre-deployment check blocked.
// 1. Ask the check service for a fix plan (the smallest change that clears the failed controls).
// 2. Apply the plan to the template file.
// 3. Check the patched template again. Only a patched template that PASSES is kept.
// Writes the patched file in place and fix-summary.md (the pull request body). Sets the step output `changed=true`.
// On any doubt it changes nothing and exits non-zero: no pull request is better than a wrong one.
import fs from "node:fs";
import { fixPlan, applyOps, checkTemplate, summarize, setOutput } from "./lib.mjs";

const file = process.argv[2];
if (!file) { console.error("usage: node ci/propose-fix.mjs <template.json>"); process.exit(2); }
const original = fs.readFileSync(file, "utf8");
const template = JSON.parse(original);

const plan = await fixPlan(original);
const steps = Array.isArray(plan.steps) ? plan.steps : [];
if (!steps.length || plan.after?.action !== "ALLOW" || (plan.residual ?? []).length) {
  console.log("The service has no complete fix for this change. No pull request is opened.");
  process.exit(3);
}

const patched = applyOps(template, steps.flatMap((s) => s.ops ?? []));
const patchedText = JSON.stringify(patched, null, 2) + "\n";
if (patchedText === original) { console.log("The plan changes nothing in this file."); process.exit(3); }

// The fix must pass the same check that blocked the change.
const recheck = summarize(checkTemplate(patchedText));
if (recheck.blocked) {
  console.log("The patched template still fails the check. No pull request is opened.");
  process.exit(3);
}

fs.writeFileSync(file, patchedText);
const pr = process.env.PR_NUMBER ? `#${process.env.PR_NUMBER}` : "the pull request";
const cleared = [...new Set(steps.flatMap((s) => s.controlsCleared ?? []).map((k) => String(k).split("|")[0]))];
const lines = [
  `### Fix for the blocked pre-deployment check on ${pr}`, "",
  "**What changes**", "",
  ...steps.map((s) => `- ${String(s.summary ?? "A property change").replace(/\s+/g, " ")}`), "",
  cleared.length ? `**Controls cleared:** ${cleared.join(", ")}` : "", "",
  `**Verified before this pull request was opened:** the patched \`${file}\` was checked again and PASSED (check ID ${recheck.checkId}).`, "",
  ...steps.filter((s) => s.riskNote).map((s) => `**Risk:** ${String(s.riskNote).replace(/\s+/g, " ")}`), "",
  `Merge this pull request into the branch of ${pr}. The check on ${pr} then runs again.`,
].filter((l, i, a) => !(l === "" && a[i - 1] === ""));
fs.writeFileSync("fix-summary.md", lines.join("\n") + "\n");
fs.writeFileSync("fix-title.txt", `Fix ${cleared.join(", ") || "the blocked check"}: ${String(steps[0].summary ?? "apply the suggested change").replace(/\s+/g, " ").slice(0, 120)}\n`);
console.log(lines.join("\n"));
setOutput("changed", "true");
