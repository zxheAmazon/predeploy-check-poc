// Which cloud account each provider configuration of a Terraform root module goes to, and the override file that
// lets the plan run with placeholder credentials.
//
// A Terraform configuration can deploy to several accounts: one `provider "aws"` block per account, each with its own
// alias. The check runs once per account, so the client has to know the account of each provider before it has any
// credential. It reads the account from the code:
//   allowed_account_ids = ["111122223333"]                              one literal account
//   assume_role { role_arn = "arn:aws:iam::111122223333:role/name" }    a literal role ARN
// A value built from a variable, a local or a data source is not read: that provider names no account here, and the
// check says so instead of guessing.
//
// Node 20, no dependencies. This is a reader for provider blocks, not an HCL parser: it finds top-level blocks and
// their top-level arguments, and it skips comments, strings, heredocs and nested brackets correctly.
import fs from "node:fs";
import path from "node:path";

const IDENT_START = /[A-Za-z_]/;
const IDENT = /[A-Za-z0-9_-]/;

// The index just after a quoted string that starts at `i` (text[i] is the opening quote). A template sequence
// (${...} or %{...}) can hold quotes of its own, so it is skipped as a nested expression.
function skipString(text, i) {
  let j = i + 1;
  while (j < text.length) {
    const c = text[j];
    if (c === "\\") { j += 2; continue; }
    if (c === '"') return j + 1;
    if ((c === "$" || c === "%") && text[j + 1] === "{") { j = skipBraces(text, j + 1); continue; }
    j++;
  }
  return text.length;
}

// The index just after the bracket that closes the one at `i`. Strings and comments inside are skipped.
function skipBraces(text, i) {
  const open = text[i];
  const close = open === "{" ? "}" : open === "[" ? "]" : ")";
  let depth = 0;
  let j = i;
  while (j < text.length) {
    const c = text[j];
    if (c === '"') { j = skipString(text, j); continue; }
    const k = skipTrivia(text, j);
    if (k !== j) { j = k; continue; }
    if (c === open) depth++;
    else if (c === close) { depth--; if (depth === 0) return j + 1; }
    j++;
  }
  return text.length;
}

// The index just after a comment or a heredoc that starts at `i`, or `i` when none starts there.
function skipTrivia(text, i) {
  const c = text[i];
  if (c === "#" || (c === "/" && text[i + 1] === "/")) { const n = text.indexOf("\n", i); return n === -1 ? text.length : n; }
  if (c === "/" && text[i + 1] === "*") { const n = text.indexOf("*/", i + 2); return n === -1 ? text.length : n + 2; }
  if (c === "<" && text[i + 1] === "<") {
    const m = /^<<-?([A-Za-z_][A-Za-z0-9_]*)[ \t]*\r?\n/.exec(text.slice(i, i + 200));
    if (!m) return i;
    const end = new RegExp(`^[ \\t]*${m[1]}[ \\t]*$`, "m");
    const rest = text.slice(i + m[0].length);
    const e = end.exec(rest);
    return e ? i + m[0].length + e.index + e[0].length : text.length;
  }
  return i;
}

/**
 * The top level of a piece of HCL: its arguments and its blocks.
 * Returns { attrs: Map(name -> raw value text), blocks: [{ type, labels: [string], body }] }.
 */
export function topLevel(text) {
  const attrs = new Map();
  const blocks = [];
  let i = 0;
  while (i < text.length) {
    const t = skipTrivia(text, i);
    if (t !== i) { i = t; continue; }
    const c = text[i];
    if (c === '"') { i = skipString(text, i); continue; }
    if (c === "{" || c === "[" || c === "(") { i = skipBraces(text, i); continue; }
    if (!IDENT_START.test(c)) { i++; continue; }
    let j = i;
    while (j < text.length && IDENT.test(text[j])) j++;
    const name = text.slice(i, j);
    let k = j;
    while (text[k] === " " || text[k] === "\t") k++;
    if (text[k] === "=" && text[k + 1] !== "=") {
      // An argument: its value runs to the end of the line, or further while a bracket or a string is open.
      // A comment after the value ends it; a "#" or a "//" inside a string does not, because strings are skipped whole.
      let v = k + 1;
      let end = -1;
      while (v < text.length && text[v] !== "\n") {
        if (text[v] === '"') { v = skipString(text, v); continue; }
        if (text[v] === "{" || text[v] === "[" || text[v] === "(") { v = skipBraces(text, v); continue; }
        const s = skipTrivia(text, v);
        if (s !== v) { if (text[v] === "#" || text[v + 1] === "/") end = v; v = s; if (end !== -1) break; continue; }
        v++;
      }
      attrs.set(name, text.slice(k + 1, end === -1 ? v : end).trim());
      i = v;
      continue;
    }
    // A block: labels, then a body in braces.
    const labels = [];
    while (text[k] === '"') {
      const e = skipString(text, k);
      labels.push(text.slice(k + 1, e - 1));
      k = e;
      while (text[k] === " " || text[k] === "\t") k++;
    }
    if (text[k] === "{") {
      const e = skipBraces(text, k);
      blocks.push({ type: name, labels, body: text.slice(k + 1, e - 1) });
      i = e;
      continue;
    }
    i = j;
  }
  return { attrs, blocks };
}

const ROLE_ARN = /^"arn:aws[a-z-]*:iam::(\d{12}):role\/[A-Za-z0-9+=,.@_\/-]+"$/;
const ONE_ACCOUNT = /^\[\s*"(\d{12})"\s*,?\s*\]$/;
const ALIAS = /^"([A-Za-z_][A-Za-z0-9_-]{0,63})"$/;

/**
 * The `provider "aws"` blocks of the given .tf texts ({ "main.tf": text }).
 * Returns one entry per block: { key, alias, account, how, assumeRole, profile }.
 *   key      "aws" or "aws.<alias>": the key of this provider in a plan's `configuration.provider_config`
 *   account  the 12-digit account the code names, or null
 *   how      where the account was read ("assume_role", "allowed_account_ids"), or why none was read
 * With no `provider "aws"` block at all the default provider exists implicitly, and it names no account.
 */
export function awsProviders(source) {
  const out = [];
  for (const file of Object.keys(source).sort()) {
    for (const b of topLevel(source[file]).blocks) {
      if (b.type !== "provider" || b.labels.length !== 1 || b.labels[0] !== "aws") continue;
      const { attrs, blocks } = topLevel(b.body);
      let alias = null;
      if (attrs.has("alias")) {
        const m = ALIAS.exec(attrs.get("alias"));
        if (!m) throw new Error(`${file}: a provider alias is not a plain name`);
        alias = m[1];
      }
      const role = blocks.find((x) => x.type === "assume_role");
      const roleArn = role ? topLevel(role.body).attrs.get("role_arn") : undefined;
      const fromRole = roleArn === undefined ? undefined : ROLE_ARN.exec(roleArn)?.[1] ?? null;
      const allowed = attrs.get("allowed_account_ids");
      const fromAllowed = allowed === undefined ? undefined : ONE_ACCOUNT.exec(allowed)?.[1] ?? null;
      let account = null;
      let how = "the provider names no account";
      if (fromRole && fromAllowed && fromRole !== fromAllowed) how = "assume_role and allowed_account_ids name different accounts";
      else if (fromRole) { account = fromRole; how = "assume_role"; }
      else if (fromAllowed) { account = fromAllowed; how = "allowed_account_ids"; }
      else if (fromRole === null) how = "the role ARN of assume_role is not a literal value";
      else if (fromAllowed === null) how = "allowed_account_ids is not one literal account";
      out.push({ key: alias ? `aws.${alias}` : "aws", alias, account, how, assumeRole: !!role, profile: attrs.has("profile") });
    }
  }
  const seen = new Set();
  for (const p of out) {
    if (seen.has(p.key)) throw new Error(`the provider ${p.key} is configured twice`);
    seen.add(p.key);
  }
  if (!seen.has("aws")) out.unshift({ key: "aws", alias: null, account: null, how: "the provider names no account", assumeRole: false, profile: false, implicit: true });
  return out;
}

/**
 * What the check sends as `providerAccounts`: provider key -> account, or null when the code names none. A provider
 * with no account gets `defaultAccount` when one is given (the account the repository was connected in).
 */
export function providerAccounts(providers, defaultAccount = null) {
  if (defaultAccount !== null && !/^\d{12}$/.test(defaultAccount)) throw new Error("the default account must be 12 digits");
  return Object.fromEntries(providers.map((p) => [p.key, p.account ?? defaultAccount]));
}

/**
 * The override file for a plan with placeholder credentials. Terraform merges a block of an override file into the
 * block with the same name and alias, so every provider gets its own block.
 *
 * Each block gives placeholder keys and turns off the calls that need a real credential. It also unsets what would make
 * the provider look for one: `allowed_account_ids` (the provider cannot learn the account id without a call, and then
 * refuses every account), the role of `assume_role`, and a named `profile`. The plan JSON then no longer holds the
 * account, which is why the account is read from the source first.
 *
 * The default provider also gets a Region, as before. An aliased provider keeps the Region it has.
 */
export function overrideText(providers) {
  const lines = [];
  for (const p of providers) {
    lines.push('provider "aws" {');
    if (p.alias) lines.push(`  alias                       = "${p.alias}"`);
    else lines.push('  region                      = "us-east-1"');
    lines.push('  access_key                  = "placeholder"', '  secret_key                  = "placeholder"',
      "  skip_credentials_validation = true", "  skip_requesting_account_id  = true", "  skip_metadata_api_check     = true",
      "  allowed_account_ids         = null");
    if (p.profile) lines.push("  profile                     = null");
    if (p.assumeRole) lines.push("  assume_role {", "    role_arn = null", "  }");
    lines.push("}");
  }
  return lines.join("\n") + "\n";
}

/** The .tf files of a directory as { name: text }, without override files. The same rule as flavors.mjs readTfSource. */
export function readTf(dir) {
  const out = {};
  for (const f of fs.readdirSync(dir).sort()) {
    if (/^[\w.-]+\.tf$/.test(f) && !/(^|_)override\.tf$/.test(f)) out[f] = fs.readFileSync(path.join(dir, f), "utf8");
  }
  return out;
}

// Called by terraform-plan.sh: print the override file for the directory given as the first argument.
if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname)) {
  try {
    process.stdout.write(overrideText(awsProviders(readTf(process.argv[2] ?? "."))));
  } catch (e) {
    console.error(String(e.message));
    process.exit(2);
  }
}
