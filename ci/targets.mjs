// A check of a change that deploys to several cloud accounts ("targets").
//
// One check service runs in one account and decides with that account's controls. So a change for two accounts is
// checked twice: once by each account's service, each for its own resources. This file finds the accounts, runs one
// check per account, and writes one result with one row per account.
//
//   targetsOf     which accounts the change goes to, and which resources have no account
//   runTargets    one check per account; a check that cannot run is a row, never a pass
//   overallOf     the result of the whole change: the worst row decides
//   targetsMarkdown  the comment for the pull request, or the text for a terminal
//
// Rule for every function here: a resource that was not checked is reported as not checked. It never counts as passed.
import { check, summarize, marker, cell } from "./lib.mjs";
import { providerAccounts } from "./tf-providers.mjs";

const ACCOUNT = /^\d{12}$/;

// The provider configuration keys the resources of a plan use, root module and child modules.
export function usedProviderKeys(plan) {
  const keys = new Set();
  const walk = (mod, depth) => {
    if (!mod || typeof mod !== "object" || depth > 20) return;
    for (const r of Array.isArray(mod.resources) ? mod.resources : []) if (r?.mode !== "data" && typeof r?.provider_config_key === "string") keys.add(r.provider_config_key);
    for (const call of Object.values(mod.module_calls ?? {})) walk(call?.module, depth + 1);
  };
  walk(plan?.configuration?.root_module, 0);
  return keys;
}

/**
 * The targets of a change.
 *   Terraform: `providers` is the list from tf-providers.mjs awsProviders and `plan` the plan JSON. Only a provider
 *   that a resource of the plan uses counts. A provider that names no account uses `defaultAccount` when one is given.
 *   CloudFormation and CDK: the code names no account, so the one target is `defaultAccount`.
 * Returns { accounts: [account...], providerAccounts: object | null, unassigned: [{ what, why }] }.
 */
export function targetsOf({ flavor, providers = [], plan = null, defaultAccount = null }) {
  if (defaultAccount !== null && !ACCOUNT.test(defaultAccount)) throw new Error("the default account must be 12 digits");
  if (flavor !== "terraform") {
    return defaultAccount
      ? { accounts: [defaultAccount], providerAccounts: null, unassigned: [] }
      : { accounts: [], providerAccounts: null, unassigned: [{ what: "the whole change", why: "this flavor names no account in the code, and no default account is set" }] };
  }
  const used = usedProviderKeys(plan);
  const map = providerAccounts(providers, defaultAccount);
  const known = new Map(providers.map((p) => [p.key, p]));
  const accounts = [];
  const unassigned = [];
  for (const key of [...used].sort()) {
    // A provider of another vendor (random, null, time) has no cloud account.
    if (!/^(module\.[^:]+:)?aws(\.|$)/.test(key)) continue;
    const account = Object.hasOwn(map, key) ? map[key] : null;
    if (account) { if (!accounts.includes(account)) accounts.push(account); continue; }
    unassigned.push({ what: `provider ${key}`, why: known.has(key) ? known.get(key).how : "the provider is configured inside a module" });
  }
  // Only the providers the root module configures are sent: the service accepts no other key.
  return { accounts, providerAccounts: map, unassigned };
}

/**
 * One check per account. `signIn(account)` gives { base, creds, region } for that account's service, or throws.
 * `call(method, route, body, to)` is lib.mjs signedCall. Returns one row per account, in the order given:
 *   { account, status: "CHECKED", decision, summary, ms }  or  { account, status: "NOT_CHECKED", reason }
 * The service says which account it decided for. An answer for another account is not a check of this one.
 */
export function runTargets({ accounts, body, signIn, call, route = "/v1/checks", now = () => Date.now() }) {
  const rows = [];
  for (const account of accounts) {
    try {
      const to = signIn(account);
      const t0 = now();
      const decision = check(body, (method, r, b) => call(method, r, b, to), route);
      if (decision.target?.accountId !== account) throw new Error("the check service did not answer for this account");
      rows.push({ account, status: "CHECKED", decision, summary: summarize(decision), ms: now() - t0 });
    } catch (e) {
      rows.push({ account, status: "NOT_CHECKED", reason: String(e?.message ?? e).slice(0, 200) });
    }
  }
  // What the services could not assign: a resource whose provider was not in the statement. Every service sees the same
  // plan, so the first answer that reports any is enough.
  const fromService = rows.find((r) => r.status === "CHECKED" && r.decision.target?.unassignedCount > 0)?.decision.target;
  return { rows, unassignedResources: fromService ? { count: fromService.unassignedCount, addresses: (fromService.unassigned ?? []).slice(0, 10) } : null };
}

/**
 * The result of the whole change.
 *   NOT_CHECKED  a target could not be checked, a resource has no account, or there is no target at all (exit 2)
 *   BLOCKED      a target that enforces denies the change (exit 1)
 *   PASSED       every target was checked and none blocks; `audit` is true when one denies in audit mode (exit 0)
 * NOT_CHECKED comes first: an unchecked part must not hide behind a block somebody then fixes.
 */
export function overallOf({ rows, unassigned = [], unassignedResources = null }) {
  const checked = rows.filter((r) => r.status === "CHECKED");
  const denied = checked.some((r) => r.summary.denied);
  const blocked = checked.some((r) => r.summary.blocked);
  const notChecked = rows.length === 0 || checked.length !== rows.length || unassigned.length > 0 || unassignedResources !== null;
  const verdict = notChecked ? "NOT_CHECKED" : blocked ? "BLOCKED" : "PASSED";
  return { verdict, denied, blocked, audit: denied && !blocked, exit: notChecked ? 2 : blocked ? 1 : 0 };
}

const resultOf = (row, local) => {
  if (row.status !== "CHECKED") return `⚠ Not checked: ${cell(row.reason)}`;
  if (row.summary.blocked) return "❌ Blocked";
  if (row.summary.denied) return local ? "⚠ Would be blocked" : "⚠ Would be blocked (audit mode)";
  return "✅ Passed";
};
const failedControls = (row) => (row.status === "CHECKED" ? [...new Set(row.summary.problems.map((p) => p.control ?? p.kind))].join(", ") || "-" : "-");
const resourcesOf = (row) => (row.status === "CHECKED" && Number.isInteger(row.decision.target?.resources) ? String(row.decision.target.resources) : "-");

/**
 * The text of the result. `F` is the flavor entry and `target` the path that was checked. With `local` the text is for
 * a check on a developer's machine: it says the result is advice, and it shows how long each check took.
 */
export function targetsMarkdown(F, { rows, unassigned = [], unassignedResources = null }, target = F.defaultPath, { local = false } = {}) {
  const o = overallOf({ rows, unassigned, unassignedResources });
  const headline = o.verdict === "NOT_CHECKED" ? "⚠ NOT CHECKED" : o.blocked ? "❌ BLOCKED" : o.audit ? (local ? "⚠ WOULD BE BLOCKED" : "⚠ WOULD BE BLOCKED (audit mode)") : "✅ PASSED";
  const title = local ? `Pre-deployment security check on this machine (${F.name})` : `Pre-deployment security check (${F.name})`;
  const lines = [...(local ? [] : [marker(F.key)]), `### ${title} — ${headline}`, ""];
  lines.push(`\`${target}\` deploys to ${rows.length} ${rows.length === 1 ? "account" : "accounts"}. Each account was checked by its own check service, against the controls that account has enabled.`, "");
  lines.push(`| Target account | Result | Resources checked | Failed controls |${local ? " Time |" : ""}`, `|---|---|---|---|${local ? "---|" : ""}`);
  for (const r of rows) lines.push(`| ${r.account} | ${resultOf(r, local)} | ${resourcesOf(r)} | ${cell(failedControls(r))} |${local ? ` ${r.ms === undefined ? "-" : `${(r.ms / 1000).toFixed(1)} s`} |` : ""}`);
  for (const u of unassigned) lines.push(`| (no account) | ⚠ Not checked: ${cell(u.what)}: ${cell(u.why)} | - | - |${local ? " - |" : ""}`);
  if (unassignedResources) lines.push(`| (no account) | ⚠ Not checked: ${unassignedResources.count} ${unassignedResources.count === 1 ? "resource has" : "resources have"} a provider with no account (${cell(unassignedResources.addresses.map((a) => `\`${a}\``).join(", "))}) | - | - |${local ? " - |" : ""}`);
  lines.push("");
  for (const r of rows.filter((x) => x.status === "CHECKED" && x.summary.denied)) {
    lines.push(`**Account ${r.account}**`, "", "| Control | Severity | Resource | Why it failed | How to fix |", "|---|---|---|---|---|");
    for (const p of r.summary.problems) lines.push(`| ${cell(p.control ?? p.kind)} | ${cell(p.severity)} | \`${cell(p.resource)}\` | ${cell(p.detail)} | ${p.help ? `[Guidance](${p.help})` : "-"} |`);
    lines.push("");
  }
  if (local) {
    lines.push("This result is advice. Nothing was deployed and nothing is blocked on this machine. The check of the pull request decides.");
    if (o.verdict === "NOT_CHECKED") lines.push("", "A part of this change was not checked. A part that was not checked did not pass.");
  } else if (o.verdict === "NOT_CHECKED") {
    lines.push("A part of this change was not checked, so this pull request cannot merge. A part that was not checked did not pass.");
    if (unassigned.length || unassignedResources) lines.push("", "Name the account of each provider in the code (`allowed_account_ids`, or a literal role ARN in `assume_role`), or set the `default-account` input of the action.");
  } else if (o.blocked) {
    lines.push("Nothing was deployed. This pull request cannot merge until the check passes for every account.");
  } else if (o.audit) {
    lines.push("The accounts that deny this change run in audit mode, so the job does not fail. In enforce mode this change **would be blocked**. Nothing was deployed.");
  } else {
    lines.push("No enabled control of any target account is violated by this change.");
  }
  const ids = rows.filter((r) => r.status === "CHECKED").map((r) => `${r.account}: ${r.summary.checkId}`);
  if (ids.length) lines.push("", `<sub>Check IDs ${ids.join(", ")}</sub>`);
  return lines.join("\n") + "\n";
}
