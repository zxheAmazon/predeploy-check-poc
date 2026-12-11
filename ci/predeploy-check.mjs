#!/usr/bin/env node
// Pre-deployment security check for one infrastructure flavor (cloudformation, cdk or terraform).
// Sends the change to the check service, writes the result for the pull request (check-result.md) and the decision
// (decision.json, used by the fix step), and exits:
//   0  PASSED, or a change the controls deny while the mode is audit (the comment says it would be blocked in enforce)
//   1  BLOCKED (a security control is violated and the mode enforces)
//   2  the check could not run. This also fails the job in both modes: an unchecked change must not merge (fail closed).
// Two step outputs: `verdict` (BLOCKED, PASSED or NOT_CHECKED) is what is enforced, and `evaluated` (DENY or ALLOW) is
// what the controls say. The fix steps run on `evaluated`, so a denied change also gets a proposed fix in audit mode.
import fs from "node:fs";
import { check, summarize, resultMarkdown, marker, setOutput } from "./lib.mjs";
import { FLAVORS, buildRequest, resolveTargetPath } from "./flavors.mjs";

const key = process.argv[2];
const F = FLAVORS[key];
if (!F) { console.error(`usage: node predeploy-check.mjs <${Object.keys(FLAVORS).join("|")}>`); process.exit(2); }

// Anything that stops the check from reaching a decision ends here: the job fails in both modes, and the pull request
// says why. A refused path is one of these cases.
const notChecked = (reason) => {
  const msg = String(reason).slice(0, 200);
  const body = `${marker(key)}\n### Pre-deployment security check (${F.name}) — ⚠️ NOT CHECKED\n\nThe check could not run: ${msg}\n\nThis pull request cannot merge until the check runs and passes.\n`;
  fs.writeFileSync("check-result.md", body);
  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, body);
  console.log(body);
  console.log(`::error title=Pre-deployment check could not run::${msg}`);
  setOutput("verdict", "NOT_CHECKED");
  process.exit(2);
};

let target;
let decision;
try {
  target = resolveTargetPath(key, process.env.CHECK_PATH);
  decision = check(buildRequest(key).body);
} catch (e) {
  notChecked(e.message);
}

const summary = summarize(decision);
const body = resultMarkdown(F, summary, target);
fs.writeFileSync("check-result.md", body);
fs.writeFileSync("decision.json", JSON.stringify(decision));
if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, body);
console.log(body);
// Audit mode reports a denial as a warning, so a run that does not fail the job carries no error annotation.
const level = summary.blocked ? "error" : "warning";
for (const p of summary.problems) console.log(`::${level} title=${p.control ?? p.kind} on ${p.resource}::${p.detail}`);
setOutput("verdict", summary.blocked ? "BLOCKED" : "PASSED");
setOutput("evaluated", summary.denied ? "DENY" : "ALLOW");
process.exit(summary.blocked ? 1 : 0);
