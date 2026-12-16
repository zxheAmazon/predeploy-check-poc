#!/usr/bin/env node
// Pre-deployment security check for one infrastructure flavor (cloudformation, cdk or terraform).
// Sends the change to the check service, writes the result for the pull request (check-result.md) and the decision
// (decision.json, used by the fix step), and exits:
//   0  PASSED, or a change the controls deny while the mode is audit (the comment says it would be blocked in enforce)
//   1  BLOCKED (a security control is violated and the mode enforces)
//   2  the check could not run. This also fails the job in both modes: an unchecked change must not merge (fail closed).
// Two step outputs: `verdict` (BLOCKED, PASSED or NOT_CHECKED) is what is enforced, and `evaluated` (DENY or ALLOW) is
// what the controls say. The fix steps run on `evaluated`, so a denied change also gets a proposed fix in audit mode.
//
// Two ways to say where the check runs:
//   one account     the workflow's OIDC step signed in to one role, and CHECK_API_URL names that account's service.
//   by target       CHECK_ROLE_NAME names a role that exists in every target account. The accounts are read from the
//                   code. For each one this script signs in to that role with GitHub's OIDC token (CHECK_OIDC_TOKEN),
//                   reads the account's API URL from a parameter, and runs the check there. One comment, one row per
//                   account. The workflow file holds no role ARN and no URL.
import fs from "node:fs";
import { check, summarize, resultMarkdown, marker, setOutput, signedCall } from "./lib.mjs";
import { FLAVORS, buildRequest, resolveTargetPath } from "./flavors.mjs";
import { awsProviders } from "./tf-providers.mjs";
import { targetsOf, runTargets, overallOf, targetsMarkdown } from "./targets.mjs";
import { assumeRole, apiUrlParameter } from "./aws.mjs";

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

// By target: one check per account the change deploys to.
function byTarget() {
  const target = resolveTargetPath(key, process.env.CHECK_PATH);
  const { body, locationNote } = buildRequest(key);
  console.log(`Code locations: ${locationNote}`);
  const region = process.env.CHECK_REGION || "us-east-1";
  const roleName = process.env.CHECK_ROLE_NAME;
  const token = process.env.CHECK_OIDC_TOKEN;
  if (!token) throw new Error("the job has no OIDC token; the workflow needs the permission id-token: write");
  const t = targetsOf({ flavor: key, providers: key === "terraform" ? awsProviders(body.source ?? {}) : [], plan: body.plan ?? null, defaultAccount: process.env.CHECK_DEFAULT_ACCOUNT || null });
  const signIn = (account) => {
    const creds = assumeRole({ account, roleName, token, region });
    return { creds, region, base: apiUrlParameter(creds, region) };
  };
  const run = runTargets({ accounts: t.accounts, body: t.providerAccounts ? { ...body, providerAccounts: t.providerAccounts } : body, signIn, call: signedCall });
  const result = { rows: run.rows, unassigned: t.unassigned, unassignedResources: run.unassignedResources };
  const o = overallOf(result);
  const text = targetsMarkdown(F, result, target);
  fs.writeFileSync("check-result.md", text);
  fs.writeFileSync("decisions.json", JSON.stringify(run.rows.map((r) => ({ account: r.account, status: r.status, reason: r.reason ?? null, decision: r.decision ?? null }))));
  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, text);
  console.log(text);
  for (const r of run.rows) {
    if (r.status !== "CHECKED") { console.log(`::error title=Pre-deployment check could not run for account ${r.account}::${r.reason}`); continue; }
    const level = r.summary.blocked ? "error" : "warning";
    for (const p of r.summary.problems) console.log(`::${level} title=${p.control ?? p.kind} on ${p.resource} (account ${r.account})::${p.detail}`);
  }
  for (const u of t.unassigned) console.log(`::error title=Pre-deployment check has no account for ${u.what}::${u.why}`);
  setOutput("verdict", o.verdict);
  // `evaluated` is set only when every part was checked, as in the one-account path: a job that failed closed proposes nothing.
  if (o.verdict !== "NOT_CHECKED") setOutput("evaluated", o.denied ? "DENY" : "ALLOW");
  process.exit(o.exit);
}

if (process.env.CHECK_ROLE_NAME) {
  try { byTarget(); } catch (e) { notChecked(e.message); }
}

let target;
let decision;
try {
  target = resolveTargetPath(key, process.env.CHECK_PATH);
  const request = buildRequest(key);
  console.log(`Code locations: ${request.locationNote}`);
  decision = check(request.body);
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
