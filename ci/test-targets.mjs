// Unit tests for the check of several accounts and for the check on a developer's machine.
// Run: node --test ci/test-targets.mjs   (no cloud call: curl, the AWS CLI and Terraform are replaced)
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { FLAVORS } from "./flavors.mjs";
import { awsProviders, overrideText, providerAccounts, topLevel } from "./tf-providers.mjs";
import { overallOf, runTargets, targetsMarkdown, targetsOf, usedProviderKeys } from "./targets.mjs";
import { API_URL_PARAMETER, apiUrlParameter, assumeRole, callerAccount, envCredentials, isCheckApiUrl, profileCredentials } from "./aws.mjs";
import { localCheck, parseArgs } from "./local-check.mjs";
import { TOOL, checkArgs, handle } from "../mcp/server.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "predeploy-targets-"));
const DEV = "111122223333";
const PROD = "444455556666";

const TF = `terraform {
  required_providers {
    aws = { source = "hashicorp/aws" }
  }
}

# Development account. A brace in a comment } does not end anything.
provider "aws" {
  region              = "us-east-1" # the "home" Region
  allowed_account_ids = ["${DEV}"]
  default_tags {
    tags = { team = "reports", note = "a } in a string" }
  }
}

provider "aws" {
  alias  = "prod"
  region = "us-east-1"

  assume_role {
    role_arn     = "arn:aws:iam::${PROD}:role/deploy/deployer"
    session_name = "tf-\${terraform.workspace}"
  }
}

/* A provider that names no account. */
provider "aws" {
  alias = "audit"
}

provider "random" {}

resource "aws_s3_bucket" "dev" {
  bucket_prefix = "dev-"
}
`;

// ---------------------------------------------------------------- the provider blocks
test("providers: the account of each provider block, from allowed_account_ids or a literal role ARN", () => {
  const p = awsProviders({ "main.tf": TF });
  assert.deepEqual(p.map((x) => [x.key, x.alias, x.account, x.how, x.assumeRole]), [
    ["aws", null, DEV, "allowed_account_ids", false],
    ["aws.prod", "prod", PROD, "assume_role", true],
    ["aws.audit", "audit", null, "the provider names no account", false],
  ]);
  assert.deepEqual(providerAccounts(p), { aws: DEV, "aws.prod": PROD, "aws.audit": null });
  assert.deepEqual(providerAccounts(p, "999999999999"), { aws: DEV, "aws.prod": PROD, "aws.audit": "999999999999" });
  assert.throws(() => providerAccounts(p, "12345"), /12 digits/);
});

test("providers: a value that is not literal names no account, and the reason says why", () => {
  const one = (body) => awsProviders({ "p.tf": `provider "aws" {\n${body}\n}\n` })[0];
  assert.deepEqual([one('  assume_role {\n    role_arn = "arn:aws:iam::${var.account}:role/x"\n  }').account, one('  assume_role {\n    role_arn = "arn:aws:iam::${var.account}:role/x"\n  }').how], [null, "the role ARN of assume_role is not a literal value"]);
  assert.equal(one("  assume_role {\n    role_arn = var.role_arn\n  }").account, null);
  assert.equal(one("  allowed_account_ids = [var.account]").how, "allowed_account_ids is not one literal account");
  assert.equal(one(`  allowed_account_ids = ["${DEV}", "${PROD}"]`).account, null, "two accounts are not one target");
  assert.equal(one(`  allowed_account_ids = ["${DEV}"]\n  assume_role {\n    role_arn = "arn:aws:iam::${PROD}:role/x"\n  }`).how, "assume_role and allowed_account_ids name different accounts");
  assert.equal(one(`  allowed_account_ids = ["${DEV}"]\n  assume_role {\n    role_arn = "arn:aws:iam::${DEV}:role/x"\n  }`).account, DEV);
  // The account inside a comment, a string of another argument or a nested block is not the provider's account.
  assert.equal(one(`  # allowed_account_ids = ["${DEV}"]\n  region = "us-east-1"`).account, null);
  assert.equal(one(`  default_tags {\n    tags = { allowed_account_ids = "${DEV}" }\n  }`).account, null);
  assert.equal(one(`  endpoints {\n    assume_role = "arn:aws:iam::${DEV}:role/x"\n  }`).account, null);
  // A role ARN that is not a plain literal (an interpolation in the role path) names no account: it is not read as one.
  assert.equal(one('  assume_role {\n    role_arn = "arn:aws:iam::' + DEV + ':role/team-${var.env}"\n  }').account, null);
});

test("providers: no provider block gives the implicit default, and a provider configured twice is refused", () => {
  assert.deepEqual(awsProviders({ "main.tf": 'resource "aws_s3_bucket" "b" {}\n' }).map((p) => [p.key, p.account, p.implicit]), [["aws", null, true]]);
  // An aliased provider only: the default still exists, and it comes first.
  assert.deepEqual(awsProviders({ "a.tf": 'provider "aws" {\n  alias = "x"\n}\n' }).map((p) => p.key), ["aws", "aws.x"]);
  assert.throws(() => awsProviders({ "a.tf": 'provider "aws" {}\n', "b.tf": 'provider "aws" {}\n' }), /configured twice/);
  assert.throws(() => awsProviders({ "a.tf": 'provider "aws" {\n  alias = var.x\n}\n' }), /alias is not a plain name/);
  // Blocks of several files are read, in file name order.
  assert.deepEqual(awsProviders({ "z.tf": 'provider "aws" {\n  alias = "z"\n}\n', "a.tf": `provider "aws" {\n  allowed_account_ids = ["${DEV}"]\n}\n` }).map((p) => [p.key, p.account]), [["aws", DEV], ["aws.z", null]]);
});

test("topLevel: comments, strings, templates and heredocs do not open or close a block", () => {
  const { attrs, blocks } = topLevel('a = "x # not a comment" # a comment\nb = "https://example.com/p" // tail\nc = <<EOT\n}\n  provider "aws" {\nEOT\nd = "${lookup(m, "k")}}"\nblk "l1" "l2" {\n  inner = "}"\n}\n');
  assert.deepEqual([...attrs.keys()], ["a", "b", "c", "d"]);
  assert.equal(attrs.get("a"), '"x # not a comment"');
  assert.equal(attrs.get("b"), '"https://example.com/p"');
  assert.deepEqual(blocks.map((b) => [b.type, b.labels]), [["blk", ["l1", "l2"]]]);
  assert.equal(topLevel(blocks[0].body).attrs.get("inner"), '"}"');
});

test("override: one block per provider, with what makes the plan run without a credential", () => {
  const text = overrideText(awsProviders({ "main.tf": TF }));
  assert.equal(text.split('provider "aws" {').length - 1, 3);
  assert.equal(text.split("allowed_account_ids         = null").length - 1, 3, "every block unsets the account guard");
  assert.equal(text.split("skip_requesting_account_id  = true").length - 1, 3);
  assert.equal(text.split("assume_role {\n    role_arn = null\n  }").length - 1, 1, "only the provider that assumes a role");
  assert.match(text, /^provider "aws" \{\n {2}region {22}= "us-east-1"\n/, "the default provider gets a Region, as before");
  assert.match(text, /alias {23}= "prod"\n/);
  assert.equal(text.includes(DEV) || text.includes(PROD), false, "no account in the override");
  // A named profile is unset: with it the provider looks for a credential file.
  assert.match(overrideText(awsProviders({ "p.tf": 'provider "aws" {\n  profile = "team"\n}\n' })), /profile {21}= null\n/);
});

// ---------------------------------------------------------------- the targets
const cfgPlan = (resources, calls = {}) => ({ configuration: { root_module: { resources, module_calls: calls } } });
const res = (address, key, mode = "managed") => ({ address, mode, provider_config_key: key });

test("targets: only a provider that a resource uses counts, and a provider with no account is reported", () => {
  const providers = awsProviders({ "main.tf": TF });
  const plan = cfgPlan([res("aws_s3_bucket.dev", "aws"), res("aws_s3_bucket.prod", "aws.prod"), res("random_id.x", "random"), res("data.aws_region.r", "aws.audit", "data")],
    { logs: { module: { resources: [res("aws_s3_bucket.logs", "aws.prod")] } } });
  assert.deepEqual([...usedProviderKeys(plan)].sort(), ["aws", "aws.prod", "random"]);
  assert.deepEqual(targetsOf({ flavor: "terraform", providers, plan }), { accounts: [DEV, PROD], providerAccounts: { aws: DEV, "aws.prod": PROD, "aws.audit": null }, unassigned: [] });
  // A resource uses the provider with no account: it is unassigned, unless a default account is given.
  const withAudit = cfgPlan([res("aws_s3_bucket.dev", "aws"), res("aws_s3_bucket.audit", "aws.audit")]);
  assert.deepEqual(targetsOf({ flavor: "terraform", providers, plan: withAudit }).unassigned, [{ what: "provider aws.audit", why: "the provider names no account" }]);
  const d = targetsOf({ flavor: "terraform", providers, plan: withAudit, defaultAccount: PROD });
  assert.deepEqual([d.accounts, d.unassigned, d.providerAccounts["aws.audit"]], [[DEV, PROD], [], PROD]);
  // A provider a module configures itself is not in the source this client reads.
  assert.deepEqual(targetsOf({ flavor: "terraform", providers, plan: cfgPlan([res("aws_s3_bucket.m", "module.x:aws")]) }).unassigned, [{ what: "provider module.x:aws", why: "the provider is configured inside a module" }]);
  // A plan with no configuration names no provider: no account, so the caller reports that nothing was checked.
  assert.deepEqual(targetsOf({ flavor: "terraform", providers, plan: {} }).accounts, []);
});

test("targets: a CloudFormation or CDK change goes to the default account, and is unassigned without one", () => {
  assert.deepEqual(targetsOf({ flavor: "cdk", defaultAccount: DEV }), { accounts: [DEV], providerAccounts: null, unassigned: [] });
  const none = targetsOf({ flavor: "cloudformation" });
  assert.deepEqual([none.accounts, none.unassigned.length], [[], 1]);
  assert.throws(() => targetsOf({ flavor: "cdk", defaultAccount: "1" }), /12 digits/);
});

const decisionOf = (account, { deny = false, mode = "ENFORCE", resources = 2, unassigned = [] } = {}) => ({
  decisionId: `id${account}`, evaluatedAction: deny ? "DENY" : "ALLOW", enforcementAction: deny && mode === "ENFORCE" ? "DENY" : "ALLOW", enforcementMode: mode,
  reasons: deny ? [{ kind: "CONTROL_FAILED", controlId: "S3.8", severity: "HIGH", resource: `aws_s3_bucket.b${account.slice(0, 2)}`, detail: "the public access block is off" }] : [],
  controls: { policySource: "securityhub:BatchGetSecurityControls", results: [] },
  target: { accountId: account, resources, otherAccounts: {}, unassigned, unassignedCount: unassigned.length },
});

test("run: one check per account with that account's sign-in, and a failure is a row, never a pass", () => {
  const seen = [];
  const call = (method, route, body, to) => { seen.push([method, route, to.base, Object.keys(body).sort().join(",")]); return { status: 200, body: decisionOf(to.account, { deny: to.account === PROD }) }; };
  const signIn = (account) => { if (account === "999999999999") throw new Error("signing in to the role failed (HTTP 403, AccessDenied)"); return { account, base: `https://x/${account}`, creds: {}, region: "us-east-1" }; };
  const { rows, unassignedResources } = runTargets({ accounts: [DEV, PROD, "999999999999"], body: { plan: {}, providerAccounts: {} }, signIn, call, now: (() => { let t = 0; return () => (t += 500); })() });
  assert.deepEqual(rows.map((r) => [r.account, r.status, r.summary?.denied ?? null, r.ms ?? null]), [[DEV, "CHECKED", false, 500], [PROD, "CHECKED", true, 500], ["999999999999", "NOT_CHECKED", null, null]]);
  assert.match(rows[2].reason, /signing in to the role failed/);
  assert.deepEqual(seen, [["POST", "/v1/checks", `https://x/${DEV}`, "plan,providerAccounts"], ["POST", "/v1/checks", `https://x/${PROD}`, "plan,providerAccounts"]]);
  assert.equal(unassignedResources, null);
});

test("run: an answer for another account, an answer with no account, and no decision are not a check", () => {
  const signIn = (account) => ({ account });
  const other = runTargets({ accounts: [DEV], body: {}, signIn, call: () => ({ status: 200, body: decisionOf(PROD) }) });
  assert.deepEqual([other.rows[0].status, other.rows[0].reason], ["NOT_CHECKED", "the check service did not answer for this account"]);
  const old = runTargets({ accounts: [DEV], body: {}, signIn, call: () => ({ status: 200, body: { ...decisionOf(DEV), target: undefined } }) });
  assert.equal(old.rows[0].status, "NOT_CHECKED", "a service that does not say its account cannot be matched to a target");
  const refused = runTargets({ accounts: [DEV], body: {}, signIn, call: () => ({ status: 403, body: { message: "no" } }) });
  assert.deepEqual([refused.rows[0].status, refused.rows[0].reason], ["NOT_CHECKED", "the check service returned no decision (HTTP 403)"]);
  // The route of a local check is passed through.
  const routes = [];
  runTargets({ accounts: [DEV], body: {}, signIn, route: "/v1/local-checks", call: (m, r) => { routes.push(r); return { status: 200, body: decisionOf(DEV) }; } });
  assert.deepEqual(routes, ["/v1/local-checks"]);
  // What the service could not assign is carried out of the rows.
  const u = runTargets({ accounts: [DEV], body: {}, signIn, call: () => ({ status: 200, body: decisionOf(DEV, { unassigned: ["aws_s3_bucket.m"] }) }) });
  assert.deepEqual(u.unassignedResources, { count: 1, addresses: ["aws_s3_bucket.m"] });
});

const row = (account, o) => { const decision = decisionOf(account, o); const denied = decision.evaluatedAction === "DENY"; const blocked = decision.enforcementAction === "DENY";
  return { account, status: "CHECKED", decision, ms: 1900, summary: { denied, blocked, audit: denied && !blocked, checkId: decision.decisionId.slice(0, 12), problems: decision.reasons.map((r) => ({ kind: r.kind, control: r.controlId, severity: r.severity, resource: r.resource, detail: r.detail, help: null })) } }; };
const bad = (account, reason = "signing in to the role failed (HTTP 403, AccessDenied)") => ({ account, status: "NOT_CHECKED", reason });

test("overall: the worst row decides, and a part that was not checked is never a pass", () => {
  const o = (rows, extra = {}) => { const r = overallOf({ rows, ...extra }); return [r.verdict, r.exit, r.denied, r.audit]; };
  assert.deepEqual(o([row(DEV), row(PROD)]), ["PASSED", 0, false, false]);
  assert.deepEqual(o([row(DEV, { deny: true, mode: "AUDIT" }), row(PROD)]), ["PASSED", 0, true, true]);
  assert.deepEqual(o([row(DEV, { deny: true, mode: "AUDIT" }), row(PROD, { deny: true })]), ["BLOCKED", 1, true, false]);
  assert.deepEqual(o([row(DEV), row(PROD, { deny: true })]), ["BLOCKED", 1, true, false]);
  // Not checked wins over blocked and over passed.
  assert.deepEqual(o([row(DEV, { deny: true }), bad(PROD)]), ["NOT_CHECKED", 2, true, false]);
  assert.deepEqual(o([row(DEV), bad(PROD)]), ["NOT_CHECKED", 2, false, false]);
  assert.deepEqual(o([row(DEV)], { unassigned: [{ what: "provider aws.audit", why: "x" }] }), ["NOT_CHECKED", 2, false, false]);
  assert.deepEqual(o([row(DEV)], { unassignedResources: { count: 1, addresses: ["a.b"] } }), ["NOT_CHECKED", 2, false, false]);
  // No target at all is not a pass.
  assert.deepEqual(o([]), ["NOT_CHECKED", 2, false, false]);
});

test("markdown: one row per account, the failed controls per account, and the marker of the flavor", () => {
  const F = FLAVORS.terraform;
  const md = targetsMarkdown(F, { rows: [row(DEV, { deny: true, mode: "AUDIT" }), row(PROD, { deny: true, resources: 4 })], unassigned: [] }, "deploy/storage");
  assert.equal(md.split("\n")[0], "<!-- predeploy-check:terraform -->");
  assert.match(md, /### Pre-deployment security check \(Terraform\) — ❌ BLOCKED/);
  assert.match(md, /`deploy\/storage` deploys to 2 accounts\./);
  assert.ok(md.includes(`| ${DEV} | ⚠ Would be blocked (audit mode) | 2 | S3.8 |`), md);
  assert.ok(md.includes(`| ${PROD} | ❌ Blocked | 4 | S3.8 |`), md);
  assert.ok(md.includes(`**Account ${DEV}**`) && md.includes(`**Account ${PROD}**`));
  assert.match(md, /cannot merge until the check passes for every account/);
  assert.ok(md.includes(`<sub>Check IDs ${DEV}: id${DEV.slice(0, 10)}, ${PROD}: id${PROD.slice(0, 10)}</sub>`), md);

  const pass = targetsMarkdown(F, { rows: [row(DEV), row(PROD)] }, "deploy/storage");
  assert.match(pass, /— ✅ PASSED/);
  assert.match(pass, /No enabled control of any target account is violated/);
  const audit = targetsMarkdown(F, { rows: [row(DEV, { deny: true, mode: "AUDIT" })] }, "x");
  assert.match(audit, /— ⚠ WOULD BE BLOCKED \(audit mode\)/);
  assert.match(audit, /deploys to 1 account\./);
});

test("markdown: a part that was not checked says so, and a value cannot break the table", () => {
  const F = FLAVORS.terraform;
  const md = targetsMarkdown(F, { rows: [row(DEV), bad(PROD, "a | b\nc")], unassigned: [{ what: "provider aws.audit", why: "the provider names no account" }], unassignedResources: { count: 2, addresses: ["aws_s3_bucket.m", "aws_s3_bucket.n"] } }, "deploy");
  assert.match(md, /— ⚠ NOT CHECKED/);
  assert.ok(md.includes(`| ${PROD} | ⚠ Not checked: a \\| b c | - | - |`), md);
  assert.ok(md.includes("| (no account) | ⚠ Not checked: provider aws.audit: the provider names no account | - | - |"), md);
  assert.ok(md.includes("| (no account) | ⚠ Not checked: 2 resources have a provider with no account (`aws_s3_bucket.m`, `aws_s3_bucket.n`) | - | - |"), md);
  assert.match(md, /A part that was not checked did not pass\./);
  assert.match(md, /allowed_account_ids/);
  assert.equal(/✅ PASSED/.test(md), false);
});

test("markdown: the text of a local check says it is advice and shows the time", () => {
  const md = targetsMarkdown(FLAVORS.terraform, { rows: [row(DEV, { deny: true, mode: "AUDIT" }), bad(PROD, "no credentials for this account on this machine; add --profile with a profile of this account")] }, "deploy", { local: true });
  assert.equal(md.startsWith("### Pre-deployment security check on this machine (Terraform) — ⚠ NOT CHECKED"), true, "no hidden marker in a terminal");
  assert.ok(md.includes(`| ${DEV} | ⚠ Would be blocked | 2 | S3.8 | 1.9 s |`), md);
  assert.ok(md.includes(`| ${PROD} | ⚠ Not checked: no credentials for this account on this machine; add --profile with a profile of this account | - | - | - |`), md);
  assert.match(md, /This result is advice\./);
  assert.match(md, /The check of the pull request decides\./);
  assert.equal(md.includes("audit mode"), false);
});

// ---------------------------------------------------------------- the AWS calls
const TOKEN = "aaaa.bbbb.cccc";
const fakeRun = (answer, log = []) => (cmd, args, opts) => { log.push({ cmd, args, input: opts.input }); return typeof answer === "function" ? answer(opts.input) : answer; };
const http = (status, body) => `${typeof body === "string" ? body : JSON.stringify(body)}\n${status}`;

test("assumeRole: the role ARN is built from the account and the name, and the token goes on stdin only", () => {
  const log = [];
  const run = fakeRun(http(200, { AssumeRoleWithWebIdentityResponse: { AssumeRoleWithWebIdentityResult: { Credentials: { AccessKeyId: "ID", SecretAccessKey: "SECRET", SessionToken: "SESSION" } } } }), log);
  assert.deepEqual(assumeRole({ account: PROD, roleName: "c2c-gh/c2c-gh-0123abcd", token: TOKEN, region: "us-east-1" }, { run }), { id: "ID", secret: "SECRET", token: "SESSION" });
  const [c] = log;
  assert.equal(c.cmd, "curl");
  assert.equal(c.args.join(" ").includes(TOKEN), false, "the token is not on the command line");
  assert.match(c.input, /^url = "https:\/\/sts\.us-east-1\.amazonaws\.com\/"$/m);
  const data = new URLSearchParams(/^data = "(.*)"$/m.exec(c.input)[1]);
  assert.deepEqual([data.get("Action"), data.get("RoleArn"), data.get("WebIdentityToken"), data.get("DurationSeconds")], ["AssumeRoleWithWebIdentity", `arn:aws:iam::${PROD}:role/c2c-gh/c2c-gh-0123abcd`, TOKEN, "900"]);
  assert.equal(c.input.includes("aws-sigv4"), false, "the call is not signed: the token is the proof");
  // An XML answer is read too.
  const xml = fakeRun(http(200, "<R><Credentials><AccessKeyId>ID2</AccessKeyId><SecretAccessKey>S2</SecretAccessKey><SessionToken>T2</SessionToken></Credentials></R>"));
  assert.deepEqual(assumeRole({ account: DEV, roleName: "r", token: TOKEN, region: "us-east-1" }, { run: xml }), { id: "ID2", secret: "S2", token: "T2" });
});

test("assumeRole: a refusal names the status and the code, never the answer's text; bad input never reaches curl", () => {
  const denied = fakeRun(http(403, { Error: { Code: "AccessDenied", Message: `Not authorized to perform sts:AssumeRoleWithWebIdentity with ${TOKEN}` } }));
  assert.throws(() => assumeRole({ account: DEV, roleName: "r", token: TOKEN, region: "us-east-1" }, { run: denied }), (e) => e.message === "signing in to the role failed (HTTP 403, AccessDenied)");
  const xml = fakeRun(http(400, "<ErrorResponse><Error><Code>InvalidIdentityToken</Code><Message>secret words</Message></Error></ErrorResponse>"));
  assert.throws(() => assumeRole({ account: DEV, roleName: "r", token: TOKEN, region: "us-east-1" }, { run: xml }), /\(HTTP 400, InvalidIdentityToken\)$/);
  // A 200 with a part missing is not a sign-in.
  assert.throws(() => assumeRole({ account: DEV, roleName: "r", token: TOKEN, region: "us-east-1" }, { run: fakeRun(http(200, { Credentials: { AccessKeyId: "ID" } })) }), /signing in to the role failed/);
  const never = () => { throw new Error("curl must not run"); };
  for (const over of [{ account: "1234" }, { account: `${DEV}\n` }, { roleName: "a b" }, { roleName: "../x" }, { roleName: 'x"\nurl = "https://evil.example' }, { token: "not a token" }, { token: `${TOKEN}"\nurl = "x` }, { region: "us-east-1.evil.example" }, { partition: "aws:x" }]) {
    assert.throws(() => assumeRole({ account: DEV, roleName: "r", token: TOKEN, region: "us-east-1", ...over }, { run: never }), (e) => !/curl must not run/.test(e.message), JSON.stringify(over));
  }
});

test("callerAccount and apiUrlParameter: signed with the given credentials; only the URL of an API in the Region is accepted", () => {
  const creds = { id: "ID", secret: "SECRET", token: "SESSION" };
  const log = [];
  assert.equal(callerAccount(creds, "us-east-1", { run: fakeRun(http(200, { GetCallerIdentityResponse: { GetCallerIdentityResult: { Account: DEV } } }), log) }), DEV);
  assert.match(log[0].input, /^aws-sigv4 = "aws:amz:us-east-1:sts"$/m);
  assert.match(log[0].input, /^user = "ID:SECRET"$/m);
  assert.match(log[0].input, /^header = "x-amz-security-token: SESSION"$/m);
  assert.equal(log[0].args.join(" ").includes("SECRET"), false);
  assert.throws(() => callerAccount(creds, "us-east-1", { run: fakeRun(http(403, { Error: { Code: "ExpiredToken" } })) }), /\(HTTP 403, ExpiredToken\)$/);
  assert.throws(() => callerAccount(null, "us-east-1", { run: () => "" }), /no AWS credentials/);

  const url = "https://abc123def4.execute-api.us-east-1.amazonaws.com/poc";
  const ssm = [];
  assert.equal(apiUrlParameter(creds, "us-east-1", { run: fakeRun(http(200, { Parameter: { Name: API_URL_PARAMETER, Value: url } }), ssm) }), url);
  assert.match(ssm[0].input, /^url = "https:\/\/ssm\.us-east-1\.amazonaws\.com\/"$/m);
  assert.match(ssm[0].input, /^header = "x-amz-target: AmazonSSM\.GetParameter"$/m);
  assert.ok(ssm[0].input.includes('data = "{\\"Name\\":\\"/c2c/predeploy-check/api-url\\"}"'), ssm[0].input);
  assert.throws(() => apiUrlParameter(creds, "us-east-1", { run: fakeRun(http(400, { __type: "ParameterNotFound" })) }), /\(HTTP 400, ParameterNotFound\)$/);
  // The parameter decides where a signed request with the plan goes, so anything but an API of this Region is refused.
  for (const bad of ["https://evil.example/poc", "http://abc123def4.execute-api.us-east-1.amazonaws.com/poc", "https://abc123def4.execute-api.eu-west-1.amazonaws.com/poc",
    "https://abc123def4.execute-api.us-east-1.amazonaws.com.evil.example/poc", "https://abc123def4.execute-api.us-east-1.amazonaws.com/poc/../x", "https://abc123def4.execute-api.us-east-1.amazonaws.com", "", null, 7]) {
    assert.equal(isCheckApiUrl(bad, "us-east-1"), false, String(bad));
    assert.throws(() => apiUrlParameter(creds, "us-east-1", { run: fakeRun(http(200, { Parameter: { Value: bad } })) }), /does not hold the URL of an API/, String(bad));
  }
  assert.equal(isCheckApiUrl(url, "us-east-1"), true);
});

test("credentials: from the environment, or from a named profile of the AWS CLI", () => {
  assert.deepEqual(envCredentials({ AWS_ACCESS_KEY_ID: "ID", AWS_SECRET_ACCESS_KEY: "S", AWS_SESSION_TOKEN: "T" }), { id: "ID", secret: "S", token: "T" });
  assert.equal(envCredentials({ AWS_ACCESS_KEY_ID: "ID" }), null);
  const log = [];
  const run = (cmd, args) => { log.push([cmd, ...args]); return JSON.stringify({ Version: 1, AccessKeyId: "ID", SecretAccessKey: "S", SessionToken: "T" }); };
  assert.deepEqual(profileCredentials("team-dev", { run }), { id: "ID", secret: "S", token: "T" });
  assert.deepEqual(log[0], ["aws", "configure", "export-credentials", "--profile", "team-dev", "--format", "process"]);
  profileCredentials(undefined, { run });
  assert.deepEqual(log[1], ["aws", "configure", "export-credentials", "--format", "process"]);
  assert.throws(() => profileCredentials("x; rm -rf /", { run }), /characters that are not allowed/);
  assert.throws(() => profileCredentials("--debug", { run }), /characters that are not allowed/);
  assert.throws(() => profileCredentials("gone", { run: () => { throw new Error("The config profile (gone) could not be found"); } }), /no credentials for the profile gone/);
  assert.throws(() => profileCredentials("empty", { run: () => "{}" }), /no credentials for the profile empty/);
});

// ---------------------------------------------------------------- the check on a developer's machine
test("local check: the arguments", () => {
  assert.deepEqual(parseArgs(["terraform", "deploy/storage", "--profile", "dev", "--profile", "prod", "--fail-on-deny"]),
    { flavor: "terraform", path: "deploy/storage", profiles: ["dev", "prod"], region: "us-east-1", defaultAccount: null, failOnDeny: true, json: false });
  assert.deepEqual([parseArgs(["cdk"]).path, parseArgs(["cdk", "--json"]).json, parseArgs(["cdk", "--region", "eu-west-1"]).region, parseArgs(["cdk", "--default-account", DEV]).defaultAccount], [undefined, true, "eu-west-1", DEV]);
  for (const bad of [[], ["pulumi"], ["terraform", "a", "b"], ["terraform", "--profile"], ["terraform", "--profile", "--json"], ["terraform", "--nope"], ["terraform", "--region", "moon"], ["terraform", "--default-account", "12"], ["terraform", "--profile", "a", "--profile", "a"]]) {
    assert.throws(() => parseArgs(bad), Error, bad.join(" "));
  }
});

// A Terraform directory with two providers, and the plan the fake plan step writes for it.
function tfRepo() {
  const root = tmp();
  fs.mkdirSync(path.join(root, "deploy"));
  fs.writeFileSync(path.join(root, "deploy", "main.tf"), TF);
  const plan = { format_version: "1.2", resource_changes: [], ...cfgPlan([res("aws_s3_bucket.dev", "aws"), res("aws_s3_bucket.prod", "aws.prod")]) };
  return { root, plan, planFile: path.join(root, "deploy", "plan.json") };
}

test("local check: one profile per account, the local route, the body without a mode, and the plan file is removed", () => {
  const { root, plan, planFile } = tfRepo();
  const calls = [];
  const deps = {
    // The plan step writes the plan and, as `terraform init` does, a lock file.
    plan: (target) => { assert.equal(target, "deploy"); fs.writeFileSync(planFile, JSON.stringify(plan)); fs.writeFileSync(path.join(root, "deploy", ".terraform.lock.hcl"), "# made by init\n"); },
    credentialSets: (profiles) => profiles.map((name) => ({ name, creds: { id: name } })),
    accountOf: (creds) => ({ dev: DEV, prod: PROD })[creds.id],
    apiUrl: (creds) => `https://api-${creds.id}`,
    call: (method, route, body, to) => { calls.push({ route, base: to.base, keys: Object.keys(body).sort(), providerAccounts: body.providerAccounts }); return { status: 200, body: decisionOf(to.creds.id === "dev" ? DEV : PROD, { deny: to.creds.id === "dev", mode: "AUDIT" }) }; },
  };
  const r = localCheck(parseArgs(["terraform", "deploy", "--profile", "dev", "--profile", "prod"]), deps, root);
  assert.deepEqual(calls, [
    { route: "/v1/local-checks", base: "https://api-dev", keys: ["plan", "providerAccounts", "source"], providerAccounts: { aws: DEV, "aws.prod": PROD, "aws.audit": null } },
    { route: "/v1/local-checks", base: "https://api-prod", keys: ["plan", "providerAccounts", "source"], providerAccounts: { aws: DEV, "aws.prod": PROD, "aws.audit": null } },
  ]);
  assert.deepEqual([r.overall.verdict, r.overall.denied, r.target], ["PASSED", true, "deploy"]);
  assert.match(r.text, /on this machine \(Terraform\) — ⚠ WOULD BE BLOCKED/);
  assert.equal(fs.existsSync(planFile), false, "the plan is not left in the working tree");
  assert.equal(fs.existsSync(path.join(root, "deploy", ".terraform.lock.hcl")), false, "nor is a lock file this check made");
  // A lock file the repository already has stays, with its content.
  fs.writeFileSync(path.join(root, "deploy", ".terraform.lock.hcl"), "# committed\n");
  localCheck(parseArgs(["terraform", "deploy", "--profile", "dev", "--profile", "prod"]), { ...deps, plan: () => fs.writeFileSync(planFile, JSON.stringify(plan)) }, root);
  assert.equal(fs.readFileSync(path.join(root, "deploy", ".terraform.lock.hcl"), "utf8"), "# committed\n");
});

test("local check: an account with no profile is not checked, and one profile is the default account", () => {
  const { root, plan, planFile } = tfRepo();
  const deps = {
    plan: () => fs.writeFileSync(planFile, JSON.stringify(plan)),
    credentialSets: () => [{ name: "default", creds: { id: "dev" } }],
    accountOf: () => DEV,
    apiUrl: () => "https://api-dev",
    call: () => ({ status: 200, body: decisionOf(DEV) }),
  };
  const r = localCheck(parseArgs(["terraform", "deploy"]), deps, root);
  assert.deepEqual(r.result.rows.map((x) => [x.account, x.status]), [[DEV, "CHECKED"], [PROD, "NOT_CHECKED"]]);
  assert.match(r.result.rows[1].reason, /no credentials for this account on this machine/);
  assert.equal(r.overall.verdict, "NOT_CHECKED");
  // A plan step that fails leaves no plan file and the error reaches the caller.
  assert.throws(() => localCheck(parseArgs(["terraform", "deploy"]), { ...deps, plan: () => { fs.writeFileSync(planFile, "{}"); throw new Error("the Terraform plan failed: x"); } }, root), /the Terraform plan failed/);
  assert.equal(fs.existsSync(planFile), false);

  // CloudFormation names no account in the code: the account of the one credential set is the target.
  fs.writeFileSync(path.join(root, "t.json"), JSON.stringify({ Resources: {} }));
  const bodies = [];
  const cfn = localCheck(parseArgs(["cloudformation", "t.json"]), { ...deps, plan: () => { throw new Error("no plan for a template"); }, call: (m, route, body) => { bodies.push(Object.keys(body)); return { status: 200, body: { ...decisionOf(DEV), target: { accountId: DEV } } }; } }, root);
  assert.deepEqual([cfn.result.rows.map((x) => [x.account, x.status]), bodies], [[[DEV, "CHECKED"]], [["template"]]]);
});

test("local check: two profiles of one account are one target, and the first profile signs the check", () => {
  const { root, plan, planFile } = tfRepo();
  const used = [];
  const deps = {
    plan: () => fs.writeFileSync(planFile, JSON.stringify(plan)),
    credentialSets: (profiles) => profiles.map((name) => ({ name, creds: { id: name } })),
    accountOf: () => DEV,
    apiUrl: (creds) => `https://api-${creds.id}`,
    call: (m, route, body, to) => { used.push(to.creds.id); return { status: 200, body: decisionOf(DEV) }; },
  };
  localCheck(parseArgs(["terraform", "deploy", "--profile", "first", "--profile", "second", "--default-account", DEV]), deps, root);
  assert.deepEqual(used, ["first"], "one account is checked once, with the first profile");
});

// ---------------------------------------------------------------- the MCP server
test("mcp: initialize, the one tool, and a notification gets no answer", () => {
  const init = handle({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {} } });
  assert.deepEqual([init.id, init.result.protocolVersion, init.result.capabilities, init.result.serverInfo.name], [1, "2025-03-26", { tools: {} }, "predeploy-check"]);
  assert.equal(handle({ jsonrpc: "2.0", method: "notifications/initialized" }), null);
  const list = handle({ jsonrpc: "2.0", id: 2, method: "tools/list" });
  assert.deepEqual(list.result.tools.map((t) => t.name), ["predeploy_check"]);
  assert.deepEqual(TOOL.inputSchema.required, ["flavor", "path"]);
  assert.equal(handle({ jsonrpc: "2.0", id: 3, method: "resources/list" }).error.code, -32601);
  assert.equal(handle({ id: 4, method: "tools/list" }).error.code, -32600);
});

test("mcp: the tool runs the local check with checked arguments, and an argument cannot become an option", () => {
  const runs = [];
  const run = (args) => { runs.push(args); return { status: 0, stdout: "### result\n", stderr: "" }; };
  const call = (args) => handle({ jsonrpc: "2.0", id: 9, method: "tools/call", params: { name: "predeploy_check", arguments: args } }, run);
  const ok = call({ flavor: "terraform", path: "deploy/storage", profiles: ["dev", "prod"] });
  assert.deepEqual([ok.result.isError, ok.result.content], [false, [{ type: "text", text: "### result" }]]);
  assert.deepEqual(runs[0], ["terraform", "deploy/storage", "--profile", "dev", "--profile", "prod"]);
  for (const bad of [{ flavor: "pulumi", path: "x" }, { flavor: "terraform" }, { flavor: "terraform", path: "/etc" }, { flavor: "terraform", path: "../x" }, { flavor: "terraform", path: "--json" },
    { flavor: "terraform", path: "x", profiles: ["--region"] }, { flavor: "terraform", path: "x", profiles: "dev" }, null]) {
    const r = call(bad);
    assert.equal(r.result.isError, true, JSON.stringify(bad));
  }
  assert.equal(runs.length, 1, "a refused argument never runs the check");
  assert.equal(handle({ jsonrpc: "2.0", id: 9, method: "tools/call", params: { name: "other", arguments: {} } }, run).error.code, -32602);
  // The profiles and the Region can come from the server's environment.
  assert.deepEqual(checkArgs({ flavor: "cdk", path: "app" }, { PREDEPLOY_PROFILES: "dev, prod", PREDEPLOY_REGION: "eu-west-1" }), ["cdk", "app", "--profile", "dev", "--profile", "prod", "--region", "eu-west-1"]);
  // A check that fails to run is an error result, with its text.
  const failed = handle({ jsonrpc: "2.0", id: 9, method: "tools/call", params: { name: "predeploy_check", arguments: { flavor: "cdk", path: "app" } } }, () => ({ status: 64, stdout: "", stderr: "usage" }));
  assert.deepEqual([failed.result.isError, failed.result.content[0].text], [true, "usage"]);
});

test("mcp: the server speaks one JSON message per line on stdio", () => {
  const input = [{ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }, { jsonrpc: "2.0", method: "notifications/initialized" }, { jsonrpc: "2.0", id: 2, method: "tools/list" }].map((m) => JSON.stringify(m)).join("\n") + "\nnot json\n";
  const r = spawnSync(process.execPath, [path.join(HERE, "..", "mcp", "server.mjs")], { input, encoding: "utf8", timeout: 20000 });
  const out = r.stdout.trim().split("\n").map((l) => JSON.parse(l));
  assert.deepEqual(out.map((m) => [m.id, m.error?.code ?? null]), [[1, null], [2, null], [null, -32700]]);
});

// ---------------------------------------------------------------- the check script, by target, end to end
// A stand-in for curl: it reads the request (the config on stdin, and the arguments of the signed check call) and
// answers as STS, SSM and the check service of each account do. It writes what it saw to a log file.
const FAKE_CURL = `#!/usr/bin/env node
const fs = require("fs");
const args = process.argv.slice(2);
const stdin = fs.readFileSync(0, "utf8");
const cfg = (k) => (new RegExp("^" + k + ' = "(.*)"$', "m").exec(stdin) || [])[1];
const url = cfg("url") || args[args.length - 1];
const user = (cfg("user") || "").split(":")[0];
fs.appendFileSync(process.env.FAKE_CURL_LOG, JSON.stringify({ url, user, args }) + "\\n");
const out = (status, body) => { process.stdout.write(JSON.stringify(body) + "\\n" + status); process.exit(0); };
if (url.startsWith("https://sts.")) {
  const account = /iam%3A%3A(\\d{12})%3Arole/.exec(cfg("data"))[1];
  if (account === process.env.FAKE_DENY_ACCOUNT) out(403, { Error: { Code: "AccessDenied" } });
  out(200, { Credentials: { AccessKeyId: "ID" + account, SecretAccessKey: "S", SessionToken: "T" } });
}
if (url.startsWith("https://ssm.")) out(200, { Parameter: { Value: "https://acct" + user.slice(2) + ".execute-api.us-east-1.amazonaws.com/poc" } });
const account = /acct(\\d{12})\\./.exec(url)[1];
const body = JSON.parse(fs.readFileSync(args[args.indexOf("--data-binary") + 1].slice(1), "utf8"));
const deny = account === "${PROD}";
out(200, { decisionId: "d" + account, evaluatedAction: deny ? "DENY" : "ALLOW", enforcementAction: deny ? "DENY" : "ALLOW", enforcementMode: "ENFORCE",
  reasons: deny ? [{ kind: "CONTROL_FAILED", controlId: "S3.8", severity: "HIGH", resource: "aws_s3_bucket.prod", detail: "off" }] : [],
  controls: { policySource: "securityhub:BatchGetSecurityControls", results: [] },
  target: { accountId: account, resources: 1, otherAccounts: {}, unassigned: [], unassignedCount: 0 }, sent: Object.keys(body) });
`;

function byTarget(extraEnv = {}) {
  const { root, plan, planFile } = tfRepo();
  fs.writeFileSync(planFile, JSON.stringify(plan));
  const bin = path.join(root, "bin");
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, "curl"), FAKE_CURL, { mode: 0o755 });
  const log = path.join(root, "curl.log");
  const out = path.join(root, "out.txt");
  const env = { PATH: `${bin}:${process.env.PATH}`, HOME: root, FAKE_CURL_LOG: log, GITHUB_OUTPUT: out, CHECK_PATH: "deploy", CHECK_ROLE_NAME: "c2c-gh/c2c-gh-0123abcd", CHECK_OIDC_TOKEN: TOKEN, CHECK_REGION: "us-east-1", ...extraEnv };
  const r = spawnSync(process.execPath, [path.join(HERE, "predeploy-check.mjs"), "terraform"], { cwd: root, env, encoding: "utf8", timeout: 30000 });
  const calls = fs.existsSync(log) ? fs.readFileSync(log, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : [];
  return { r, calls, root, outputs: fs.existsSync(out) ? fs.readFileSync(out, "utf8") : "", md: fs.existsSync(path.join(root, "check-result.md")) ? fs.readFileSync(path.join(root, "check-result.md"), "utf8") : "" };
}

test("check script by target: signs in to the role of each account, reads each API URL, and writes one comment", () => {
  const { r, calls, outputs, md, root } = byTarget();
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.deepEqual(calls.map((c) => [new URL(c.url).host, c.user]), [
    ["sts.us-east-1.amazonaws.com", ""], ["ssm.us-east-1.amazonaws.com", `ID${DEV}`], [`acct${DEV}.execute-api.us-east-1.amazonaws.com`, `ID${DEV}`],
    ["sts.us-east-1.amazonaws.com", ""], ["ssm.us-east-1.amazonaws.com", `ID${PROD}`], [`acct${PROD}.execute-api.us-east-1.amazonaws.com`, `ID${PROD}`],
  ]);
  // Each account's service is called with that account's credentials, never with another account's.
  assert.equal(calls.some((c) => c.args.join(" ").includes(TOKEN)), false, "the OIDC token is never on a command line");
  assert.equal((r.stdout + r.stderr).includes(TOKEN), false, "and never in the log");
  assert.ok(md.includes(`| ${DEV} | ✅ Passed | 1 | - |`) && md.includes(`| ${PROD} | ❌ Blocked | 1 | S3.8 |`), md);
  assert.deepEqual(outputs.trim().split("\n"), ["verdict=BLOCKED", "evaluated=DENY"]);
  const stored = JSON.parse(fs.readFileSync(path.join(root, "decisions.json"), "utf8"));
  assert.deepEqual(stored.map((d) => [d.account, d.status, d.decision.sent.sort().join(",")]), [[DEV, "CHECKED", "enabledControls,plan,providerAccounts,source"], [PROD, "CHECKED", "enabledControls,plan,providerAccounts,source"]]);
});

test("check script by target: an account that refuses the sign-in fails the job closed, and no token means no check", () => {
  const refused = byTarget({ FAKE_DENY_ACCOUNT: PROD });
  assert.equal(refused.r.status, 2, refused.r.stdout + refused.r.stderr);
  assert.ok(refused.md.includes(`| ${PROD} | ⚠ Not checked: signing in to the role failed (HTTP 403, AccessDenied) | - | - |`), refused.md);
  assert.match(refused.md, /— ⚠ NOT CHECKED/);
  assert.deepEqual(refused.outputs.trim().split("\n"), ["verdict=NOT_CHECKED"], "no `evaluated`, so no fix is proposed");
  const noToken = byTarget({ CHECK_OIDC_TOKEN: "" });
  assert.equal(noToken.r.status, 2);
  assert.deepEqual([noToken.calls.length, /id-token: write/.test(noToken.md)], [0, true]);
});
