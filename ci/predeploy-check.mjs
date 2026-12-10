#!/usr/bin/env node
// Pre-deployment security check for one CloudFormation template.
// Sends the template to the check service, writes the result for the pull request (check-result.md), and exits:
//   0  PASSED
//   1  BLOCKED (a security control is violated)
//   2  the check could not run. This also fails the job: an unchecked change must not merge (fail closed).
import fs from "node:fs";
import { checkTemplate, summarize, resultMarkdown, setOutput } from "./lib.mjs";

const file = process.argv[2];
if (!file) { console.error("usage: node ci/predeploy-check.mjs <template.json>"); process.exit(2); }

let summary;
try {
  summary = summarize(checkTemplate(fs.readFileSync(file, "utf8")));
} catch (e) {
  const body = `### Pre-deployment security check — ⚠️ NOT CHECKED\n\nThe check could not run: ${String(e.message).slice(0, 200)}\n\nThis pull request cannot merge until the check runs and passes.\n`;
  fs.writeFileSync("check-result.md", body);
  console.log(body);
  console.log(`::error title=Pre-deployment check could not run::${String(e.message).slice(0, 200)}`);
  setOutput("verdict", "NOT_CHECKED");
  process.exit(2);
}

const body = resultMarkdown(file, summary);
fs.writeFileSync("check-result.md", body);
if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, body);
console.log(body);
for (const p of summary.problems) console.log(`::error title=${p.control ?? p.kind} on ${p.resource}::${p.detail}`);
setOutput("verdict", summary.blocked ? "BLOCKED" : "PASSED");
process.exit(summary.blocked ? 1 : 0);
