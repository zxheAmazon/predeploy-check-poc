#!/usr/bin/env node
// The pre-deployment check on a developer's machine, before a pull request exists.
//
//   node ci/local-check.mjs <cloudformation|cdk|terraform> [path] [--profile NAME]... [--region REGION]
//                           [--default-account ID] [--fail-on-deny] [--json]
//
// It sends the change to the same check service the pull request uses, signed with the developer's own AWS
// credentials. The service decides with the live controls of the account, so the answer is what the pull request
// will get. The answer is advice: the service never blocks a local check, and nothing here changes a pull request.
//
// Credentials: each --profile is an AWS CLI profile (AWS CLI 2.10 or later). With none, the credentials of the
// environment are used, then the CLI's default profile. One profile reaches one account. For a change that deploys to
// several accounts, give one profile per account; an account with no profile is reported as not checked.
// The developer's role needs two permissions: call POST /v1/local-checks of the check API, and read the parameter that
// holds the API URL. The service's stack has a managed policy with exactly these two.
//
// Terraform: the plan runs here first (ci/terraform-plan.sh), with placeholder credentials and no provider API call.
// The plan file it writes is removed again. CDK: run `npx cdk synth` in the directory first.
//
// Exit code: 0 by default, whatever the result. With --fail-on-deny: 1 when an account denies the change, 2 when a
// part of the change was not checked. A usage error is 64.
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { signedCall } from "./lib.mjs";
import { FLAVORS, buildRequest, resolveTargetPath } from "./flavors.mjs";
import { awsProviders } from "./tf-providers.mjs";
import { targetsOf, runTargets, overallOf, targetsMarkdown } from "./targets.mjs";
import { apiUrlParameter, callerAccount, envCredentials, isCheckApiUrl, profileCredentials } from "./aws.mjs";

const USAGE = `usage: node local-check.mjs <${Object.keys(FLAVORS).join("|")}> [path] [--profile NAME]... [--region REGION] [--default-account ID] [--fail-on-deny] [--json]`;

/** The arguments as { flavor, path, profiles, region, defaultAccount, failOnDeny, json }. Throws on a bad one. */
export function parseArgs(argv) {
  const out = { flavor: undefined, path: undefined, profiles: [], region: "us-east-1", defaultAccount: null, failOnDeny: false, json: false };
  const rest = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const value = () => { if (i + 1 >= argv.length || argv[i + 1].startsWith("--")) throw new Error(`${a} needs a value`); return argv[++i]; };
    if (a === "--profile") out.profiles.push(value());
    else if (a === "--region") out.region = value();
    else if (a === "--default-account") out.defaultAccount = value();
    else if (a === "--fail-on-deny") out.failOnDeny = true;
    else if (a === "--json") out.json = true;
    else if (a.startsWith("--")) throw new Error(`unknown option ${a}`);
    else rest.push(a);
  }
  if (rest.length < 1 || rest.length > 2) throw new Error("give the flavor, and at most one path");
  [out.flavor, out.path] = rest;
  if (!FLAVORS[out.flavor]) throw new Error(`unknown flavor ${out.flavor}`);
  if (!/^[a-z]{2}(-[a-z]+)+-\d$/.test(out.region)) throw new Error("the Region is not a Region name");
  if (out.defaultAccount !== null && !/^\d{12}$/.test(out.defaultAccount)) throw new Error("the default account must be 12 digits");
  if (new Set(out.profiles).size !== out.profiles.length) throw new Error("a profile is named twice");
  return out;
}

/**
 * Run the check. `deps` are the outside calls, so a test replaces them:
 *   plan(target)             write <target>/plan.json (Terraform only)
 *   credentialSets(profiles) -> [{ name, creds }]
 *   accountOf(creds, region), apiUrl(creds, region), call (lib.mjs signedCall)
 * Returns { text, result, overall, target }.
 */
export function localCheck(args, deps, root = ".") {
  const F = FLAVORS[args.flavor];
  const target = resolveTargetPath(args.flavor, args.path);
  const planFile = path.join(root, target, "plan.json");
  const lockFile = path.join(root, target, ".terraform.lock.hcl");
  const hadLock = fs.existsSync(lockFile);
  let request;
  let locationNote = null;
  try {
    if (args.flavor === "terraform") deps.plan(target);
    // No workflow run exists, and the service sets the controls and the mode of a local check itself.
    const built = buildRequest(args.flavor, root, { CHECK_PATH: target });
    locationNote = built.locationNote;
    request = built.body;
  } finally {
    // The plan can hold values of the configuration. It is not left in the working tree. Nor is a lock file that
    // `terraform init` made for this check: a lock file that was there before stays as it was.
    if (args.flavor === "terraform") {
      fs.rmSync(planFile, { force: true });
      if (!hadLock) fs.rmSync(lockFile, { force: true });
    }
  }
  const body = Object.fromEntries(["template", "plan", "source", "locations"].filter((k) => request[k] !== undefined).map((k) => [k, request[k]]));

  // One account per credential set. Two profiles of one account are one target: the first one is used.
  const byAccount = new Map();
  for (const set of deps.credentialSets(args.profiles)) {
    const account = deps.accountOf(set.creds, args.region);
    if (!byAccount.has(account)) byAccount.set(account, set);
  }
  // A provider that names no account is checked in the account of the credentials, when there is exactly one.
  const defaultAccount = args.defaultAccount ?? (byAccount.size === 1 ? [...byAccount.keys()][0] : null);
  const t = targetsOf({ flavor: args.flavor, providers: args.flavor === "terraform" ? awsProviders(body.source ?? {}) : [], plan: body.plan ?? null, defaultAccount });
  const signIn = (account) => {
    const set = byAccount.get(account);
    if (!set) throw new Error("no credentials for this account on this machine; add --profile with a profile of this account");
    return { creds: set.creds, region: args.region, base: deps.apiUrl(set.creds, args.region) };
  };
  const run = runTargets({ accounts: t.accounts, body: t.providerAccounts ? { ...body, providerAccounts: t.providerAccounts } : body, signIn, call: deps.call, route: "/v1/local-checks" });
  const result = { rows: run.rows, unassigned: t.unassigned, unassignedResources: run.unassignedResources };
  return { text: targetsMarkdown(F, result, target, { local: true }), result, overall: overallOf(result), target, locationNote };
}

const realDeps = (scripts) => ({
  plan: (target) => {
    try {
      execFileSync("bash", [path.join(scripts, "terraform-plan.sh"), target], { stdio: ["ignore", "pipe", "pipe"], encoding: "utf8", env: { ...process.env, GITHUB_WORKSPACE: "" } });
    } catch (e) {
      throw new Error(`the Terraform plan failed: ${String(e.stderr || e.stdout || e.message).trim().split("\n").filter((l) => l.trim()).slice(-3).join(" ").slice(0, 300)}`);
    }
  },
  credentialSets: (profiles) => {
    if (profiles.length) return profiles.map((name) => ({ name, creds: profileCredentials(name) }));
    const env = envCredentials();
    return [{ name: env ? "environment" : "default", creds: env ?? profileCredentials(undefined) }];
  },
  accountOf: callerAccount,
  // CHECK_API_URL names the service directly, for an account that has no parameter yet. It must still be an API URL.
  apiUrl: (creds, region) => {
    const fixed = process.env.CHECK_API_URL;
    if (fixed) { if (!isCheckApiUrl(fixed, region)) throw new Error("CHECK_API_URL is not the URL of an API in this Region"); return fixed; }
    return apiUrlParameter(creds, region);
  },
  call: signedCall,
});

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  let args;
  try { args = parseArgs(process.argv.slice(2)); } catch (e) { console.error(`${e.message}\n${USAGE}`); process.exit(64); }
  try {
    const r = localCheck(args, realDeps(path.dirname(fileURLToPath(import.meta.url))));
    if (args.json) {
      console.log(JSON.stringify({ verdict: r.overall.verdict, denied: r.overall.denied, target: r.target,
        targets: r.result.rows.map((x) => ({ account: x.account, status: x.status, reason: x.reason ?? null, ms: x.ms ?? null, evaluatedAction: x.decision?.evaluatedAction ?? null, checkId: x.decision?.decisionId ?? null, problems: x.summary?.problems ?? [] })),
        unassigned: r.result.unassigned, unassignedResources: r.result.unassignedResources, locationNote: r.locationNote, text: r.text }));
    } else {
      console.log(r.text);
      if (r.locationNote) console.log(`\nCode locations: ${r.locationNote}`);
    }
    process.exit(!args.failOnDeny ? 0 : r.overall.verdict === "NOT_CHECKED" ? 2 : r.overall.denied ? 1 : 0);
  } catch (e) {
    console.error(`The check could not run: ${String(e.message).slice(0, 300)}`);
    process.exit(args.failOnDeny ? 2 : 0);
  }
}
