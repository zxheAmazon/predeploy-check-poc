#!/usr/bin/env node
// Pre-deployment security check for one infrastructure flavor (cloudformation, cdk or terraform).
// Sends the change to the check service, writes the result for the pull request (check-result.md) and the decision
// (decision.json, used by the fix step), and exits:
//   0  PASSED
//   1  BLOCKED (a security control is violated)
//   2  the check could not run. This also fails the job: an unchecked change must not merge (fail closed).
import fs from "node:fs";
import { check, summarize, resultMarkdown, marker, setOutput } from "./lib.mjs";
import { FLAVORS, buildRequest } from "./flavors.mjs";

const key = process.argv[2];
const F = FLAVORS[key];
if (!F) { console.error(`usage: node ci/predeploy-check.mjs <${Object.keys(FLAVORS).join("|")}>`); process.exit(2); }

let decision;
try {
  decision = check(buildRequest(key).body);
} catch (e) {
  const msg = String(e.message).slice(0, 200);
  const body = `${marker(key)}\n### Pre-deployment security check (${F.name}) — ⚠️ NOT CHECKED\n\nThe check could not run: ${msg}\n\nThis pull request cannot merge until the check runs and passes.\n`;
  fs.writeFileSync("check-result.md", body);
  console.log(body);
  console.log(`::error title=Pre-deployment check could not run::${msg}`);
  setOutput("verdict", "NOT_CHECKED");
  process.exit(2);
}

const summary = summarize(decision);
const body = resultMarkdown(F, summary);
fs.writeFileSync("check-result.md", body);
fs.writeFileSync("decision.json", JSON.stringify(decision));
if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, body);
console.log(body);
for (const p of summary.problems) console.log(`::error title=${p.control ?? p.kind} on ${p.resource}::${p.detail}`);
setOutput("verdict", summary.blocked ? "BLOCKED" : "PASSED");
process.exit(summary.blocked ? 1 : 0);
