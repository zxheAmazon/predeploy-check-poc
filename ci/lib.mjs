// Shared code for the pre-deployment check client: the signed API call, the result summary, and the fix appliers.
// Node 20, no dependencies. Requests are signed with SigV4 by curl, using the short-lived credentials the workflow gets
// through GitHub OIDC. No long-lived key is stored anywhere.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

const FORBIDDEN_KEYS = new Set(["__proto__", "prototype", "constructor"]);
const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

/**
 * One signed call to the check API. Returns { status, body } with body parsed as JSON when possible.
 * `to` names the API and the credentials: { base, creds: { id, secret, token }, region }. Each part defaults to the
 * environment, which is what the workflow's OIDC step sets for a check of one account. A check of several accounts
 * passes them, one set per account.
 */
export function signedCall(method, route, body, to = {}) {
  const base = to.base ?? process.env.CHECK_API_URL;
  const id = to.creds ? to.creds.id : process.env.AWS_ACCESS_KEY_ID;
  const secret = to.creds ? to.creds.secret : process.env.AWS_SECRET_ACCESS_KEY;
  const token = to.creds ? to.creds.token : process.env.AWS_SESSION_TOKEN;
  const region = to.region ?? (process.env.AWS_REGION || "us-east-1");
  if (!base || !id || !secret) throw new Error("the check API URL or the AWS credentials are not set");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "predeploy-"));
  try {
    const args = ["-sS", "--max-time", "90", "-X", method, "--aws-sigv4", `aws:amz:${region}:execute-api`,
      "-H", "content-type: application/json", "-w", "\n%{http_code}", "--config", "-"];
    if (body !== undefined) {
      const file = path.join(dir, "body.json");
      fs.writeFileSync(file, JSON.stringify(body));
      args.push("--data-binary", `@${file}`);
    }
    args.push(`${base.replace(/\/$/, "")}${route}`);
    // Credentials go in on stdin as a curl config, never on the command line.
    const config = `user = "${id}:${secret}"\n${token ? `header = "x-amz-security-token: ${token}"\n` : ""}`;
    const out = execFileSync("curl", args, { input: config, encoding: "utf8", maxBuffer: 64 << 20 });
    const cut = out.lastIndexOf("\n");
    const text = out.slice(0, cut);
    const status = Number(out.slice(cut + 1));
    let parsed = null;
    try { parsed = JSON.parse(text); } catch { /* not JSON */ }
    return { status, body: parsed, text };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * Check one change. The body is { template } (CloudFormation or a CDK synth, with optional { source } for fix
 * suggestions) or { plan } (terraform show -json). Throws when the service gives no usable decision, so the caller
 * fails closed. `route` is /v1/checks for a pull request and /v1/local-checks for a check on a developer's machine.
 */
export function check(body, call = signedCall, route = "/v1/checks") {
  const r = call("POST", route, body);
  const d = r.body;
  if (r.status !== 200 || !d || !["ALLOW", "DENY"].includes(d.evaluatedAction) || !Array.isArray(d.reasons)) {
    throw new Error(`the check service returned no decision (HTTP ${r.status})`);
  }
  return d;
}

// Only a link to the public AWS documentation is shown on a pull request.
const safeUrl = (u) => (typeof u === "string" && /^https:\/\/docs\.aws\.amazon\.com\/[\w\-./#?=&%]*$/.test(u) ? u : null);

// Which control set the service used, in plain words. The service reports it as `controls.policySource`.
const CONTROL_SET_PHRASES = [
  [/^securityhub:/i, "the controls this account has enabled in Security Hub"],
  [/default/i, "the default control set"],
];

/**
 * Plain words for the control set the decision used, or null when the answer does not report one. A value this code
 * does not know gives null, so the comment says "not reported" instead of guessing.
 */
export function controlSetPhrase(decision) {
  const source = decision?.controls?.policySource;
  if (typeof source !== "string" || !source.trim()) return null;
  for (const [pattern, phrase] of CONTROL_SET_PHRASES) if (pattern.test(source.trim())) return phrase;
  return null;
}

/** What a reader of the pull request needs from a decision: the verdict and one row per problem. */
export function summarize(decision) {
  const help = new Map((decision.controls?.results ?? []).map((r) => [`${r.controlId}|${r.resource}`, safeUrl(r.remediationUrl)]));
  const problems = decision.reasons.map((r) => ({
    kind: r.kind,
    control: r.controlId ?? null,
    severity: r.severity ?? r.severityAfter ?? "-",
    resource: r.resource ?? "-",
    // An empty reason is filled, not shown empty: GitHub drops an annotation with no message, so the failure would
    // vanish from the changed file, and an empty cell reads as if nothing were wrong.
    detail: r.kind === "CONTROL_FAILED" ? (String(r.detail ?? "").trim() || `${r.controlId ?? "The control"} failed. The service gave no reason.`)
      : "This change creates or raises an exposure on this resource.",
    help: help.get(`${r.controlId}|${r.resource}`) ?? null,
    location: r.location ?? null,
    changed: r.changedInThisChange ?? null,
  }));
  // `denied` is what the controls say (evaluatedAction). `blocked` is what is enforced, so it decides pass or fail of
  // the job. In audit mode the service denies and still allows, so a denied change passes and `audit` is true. A
  // service answer without `enforcementAction` is an enforcing one, which keeps enforce mode exactly as it was.
  const denied = decision.evaluatedAction === "DENY";
  const enforced = ["ALLOW", "DENY"].includes(decision.enforcementAction) ? decision.enforcementAction : decision.evaluatedAction;
  const blocked = enforced === "DENY";
  return { blocked, denied, audit: denied && !blocked, controlSet: controlSetPhrase(decision), checkId: String(decision.decisionId ?? "").slice(0, 12), problems };
}

/** One table cell: a pipe is escaped and line breaks become spaces, so a value cannot break the table. */
export const cell = (s) => String(s).replace(/\|/g, "\\|").replace(/\s+/g, " ").trim();

// ---- where the code is ----
// A location comes back from the check service, which got it from this job's own records. It is still printed as data:
// a path is shown only when it is a plain relative path, and every value that goes into a workflow command is escaped.
const SAFE_PATH = /^[\w.\-/@+~ ]{1,400}$/;
const lineOk = (n) => Number.isInteger(n) && n > 0 && n < 10_000_000;

/** The usable location of a problem: { file, startLine, endLine }, or null when there is none or it is not a plain path. */
export function placeOf(p) {
  const l = p?.location;
  if (!l || typeof l.file !== "string" || !SAFE_PATH.test(l.file) || l.file.startsWith("/") || l.file.split("/").includes("..")) return null;
  if (!lineOk(l.startLine)) return null;
  return { file: l.file, startLine: l.startLine, endLine: lineOk(l.endLine) && l.endLine >= l.startLine ? l.endLine : l.startLine };
}

/**
 * The "Code" cell of the problem table: the file and the lines, as a link to the pull request's own commit when this
 * job runs on github.com for a known repository and commit. "-" when the problem has no usable location.
 */
export function codeCell(p, env = process.env) {
  const at = placeOf(p);
  if (!at) return "-";
  const span = at.endLine > at.startLine ? `${at.startLine}-${at.endLine}` : `${at.startLine}`;
  const text = `\`${at.file}:${span}\``;
  const repo = String(env.GITHUB_REPOSITORY ?? "");
  const commit = String(env.CHECK_COMMIT ?? env.CHECK_HEAD ?? "");
  const note = p.changed === true ? " (changed here)" : "";
  if (env.GITHUB_SERVER_URL !== "https://github.com" || !/^[\w.-]+\/[\w.-]+$/.test(repo) || !/^[0-9a-f]{40}$/.test(commit)) return text + note;
  const anchor = at.endLine > at.startLine ? `#L${at.startLine}-L${at.endLine}` : `#L${at.startLine}`;
  return `[${text}](https://github.com/${repo}/blob/${commit}/${at.file.split("/").map(encodeURIComponent).join("/")}${anchor})${note}`;
}

// Workflow command escaping, as the GitHub Actions toolkit does it: a value must not end the command or start another.
const escapeData = (s) => String(s ?? "").replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A");
const escapeProperty = (s) => escapeData(s).replace(/:/g, "%3A").replace(/,/g, "%2C");

/** One annotation line. With a usable location it is attached to the file and the lines, so it shows on the changed file. */
export function annotation(level, p, { account = null } = {}) {
  const at = placeOf(p);
  const title = `${p.control ?? p.kind} on ${p.resource}${account ? ` (account ${account})` : ""}`;
  const props = [...(at ? [`file=${escapeProperty(at.file)}`, `line=${at.startLine}`, `endLine=${at.endLine}`] : []), `title=${escapeProperty(title)}`];
  return `::${level === "error" ? "error" : "warning"} ${props.join(",")}::${escapeData(p.detail)}`;
}

/** The problem table of a comment. The Code column appears only when a problem has a usable location. */
export function problemTable(problems, env = process.env) {
  const withCode = problems.some((p) => placeOf(p));
  const lines = [`| Control | Severity | Resource |${withCode ? " Code |" : ""} Why it failed | How to fix |`, `|---|---|---|${withCode ? "---|" : ""}---|---|`];
  for (const p of problems) lines.push(`| ${cell(p.control ?? p.kind)} | ${cell(p.severity)} | \`${cell(p.resource)}\` |${withCode ? ` ${codeCell(p, env)} |` : ""} ${cell(p.detail)} | ${p.help ? `[Guidance](${p.help})` : "-"} |`);
  return lines;
}

/** The hidden first line that identifies this flavor's comment, so a later run updates it in place. */
export const marker = (flavor) => `<!-- predeploy-check:${flavor} -->`;

/** The sentence that names what was checked and which control set decided. */
const checkedLine = (target, controlSet) =>
  controlSet ? `\`${target}\` was checked before deploy against ${controlSet}.`
    : `\`${target}\` was checked before deploy. The control set is not reported.`;

/**
 * The pull request comment for one flavor. `F` is the flavor entry: { key, name, defaultPath, autoFix }. `target` is
 * what was checked, which is the path the caller asked for.
 */
export function resultMarkdown(F, s, target = F.defaultPath) {
  const headline = s.blocked ? "❌ BLOCKED" : s.audit ? "⚠️ WOULD BE BLOCKED (audit mode)" : "✅ PASSED";
  const lines = [marker(F.key), `### Pre-deployment security check (${F.name}) — ${headline}`, "",
    checkedLine(target, s.controlSet), ""];
  if (s.blocked || s.audit) {
    lines.push(...problemTable(s.problems));
    lines.push("", s.audit
      ? "This check runs in audit mode, so it does not fail the job. In enforce mode this change **would be blocked**, and this pull request could not merge until the check passed. Nothing was deployed."
      : "Nothing was deployed. This pull request cannot merge until the check passes.");
    if (!F.autoFix) lines.push("", `An automatic fix is not available for ${F.name} yet. Change the code as the guidance says and push; the check runs again.`);
  } else {
    lines.push("No enabled control is violated by this change.");
  }
  lines.push("", `<sub>Check ID ${s.checkId}</sub>`);
  return lines.join("\n") + "\n";
}

// Keep the file's own key order when a fix replaces an object, so the diff shows only the values that change.
function mergeOrdered(before, after) {
  if (!isObj(before) || !isObj(after)) return after;
  const out = {};
  for (const k of Object.keys(before)) if (Object.hasOwn(after, k)) out[k] = mergeOrdered(before[k], after[k]);
  for (const k of Object.keys(after)) if (!Object.hasOwn(out, k)) out[k] = after[k];
  return out;
}

/**
 * Apply a fix plan's operations to a template object. An operation is { op: "set" | "delete", resource, path, value? }
 * with the path under the resource's Properties, or { op: "removeResource", resource }. Anything else is refused.
 */
export function applyOps(template, ops) {
  const T = JSON.parse(JSON.stringify(template));
  for (const o of ops) {
    if (!isObj(o) || typeof o.resource !== "string" || !Object.hasOwn(T.Resources ?? {}, o.resource)) throw new Error("the plan names a resource this template does not have");
    if (o.op === "removeResource") { delete T.Resources[o.resource]; continue; }
    if (!["set", "delete"].includes(o.op) || !Array.isArray(o.path) || !o.path.length) throw new Error(`unsupported operation ${String(o.op)}`);
    for (const k of o.path) {
      const ok = (typeof k === "string" && k.length > 0 && k.length <= 128 && !FORBIDDEN_KEYS.has(k)) || (Number.isInteger(k) && k >= 0);
      if (!ok) throw new Error("the plan has a path key that is not allowed");
    }
    const res = T.Resources[o.resource];
    if (!isObj(res.Properties)) res.Properties = {};
    let cur = res.Properties;
    for (let i = 0; i < o.path.length - 1; i++) {
      const k = o.path[i];
      if (!Object.hasOwn(cur, k) || cur[k] === null || typeof cur[k] !== "object") {
        if (o.op === "delete") { cur = null; break; }
        cur[k] = Number.isInteger(o.path[i + 1]) ? [] : {};
      }
      cur = cur[k];
    }
    if (cur === null) continue;
    const last = o.path.at(-1);
    if (o.op === "set") cur[last] = mergeOrdered(Object.hasOwn(cur, last) ? cur[last] : undefined, o.value);
    else if (Array.isArray(cur)) cur.splice(last, 1);
    else delete cur[last];
  }
  return T;
}

/**
 * Apply source edits from the check service to TypeScript files under rootDir. An edit is
 * { file, start, end, oldText, newText } with offsets into the file as it was sent. Every edit is validated before any
 * file is written: the path must stay inside rootDir, the text at the offsets must still be oldText, and edits must
 * not overlap. Returns a Map of file path -> original text, so the caller can put the files back.
 */
export function applyEdits(rootDir, edits, ext = "ts") {
  if (!["ts", "tf"].includes(ext)) throw new Error("the fix names a file type that is not allowed");
  const allowed = new RegExp(`^[\\w./-]+\\.${ext}$`);
  const root = fs.realpathSync(rootDir);
  const byFile = new Map();
  for (const e of edits) {
    if (!isObj(e) || typeof e.file !== "string" || path.isAbsolute(e.file) || e.file.split(/[\\/]/).includes("..") || !allowed.test(e.file)) throw new Error("the fix names a file that is not allowed");
    if (!Number.isInteger(e.start) || !Number.isInteger(e.end) || e.start < 0 || e.end < e.start || typeof e.oldText !== "string" || typeof e.newText !== "string") throw new Error("the fix has a malformed edit");
    const real = fs.realpathSync(path.join(root, e.file));
    if (!real.startsWith(root + path.sep)) throw new Error("the fix names a file that is not allowed");
    byFile.set(real, [...(byFile.get(real) ?? []), e]);
  }
  const originals = new Map();
  const patched = new Map();
  for (const [file, list] of byFile) {
    const original = fs.readFileSync(file, "utf8");
    let src = original;
    let next = Infinity;
    // last edit first, so earlier offsets stay right
    for (const e of list.slice().sort((a, b) => b.start - a.start)) {
      if (e.end > next) throw new Error("the fix has overlapping edits");
      if (src.slice(e.start, e.end) !== e.oldText) throw new Error(`the source changed since the fix was made (${path.basename(file)})`);
      src = src.slice(0, e.start) + e.newText + src.slice(e.end);
      next = e.start;
    }
    originals.set(file, original);
    patched.set(file, src);
  }
  for (const [file, src] of patched) fs.writeFileSync(file, src);
  return originals;
}

/** Ask the service for a fix plan for a template and wait for it. Returns the plan result, or throws. */
export async function fixPlan(templateText, { call = signedCall, waitMs = 150000, pollMs = 4000 } = {}) {
  const sub = call("POST", "/v1/fix-plans", { template: templateText, newStack: true });
  if (sub.status !== 202 || !sub.body?.jobId || !/^[A-Za-z0-9-]{8,64}$/.test(sub.body.jobId)) throw new Error(`the fix plan was not accepted (HTTP ${sub.status})`);
  const end = Date.now() + waitMs;
  while (Date.now() < end) {
    await new Promise((r) => setTimeout(r, pollMs));
    const p = call("GET", `/v1/fix-plans/${sub.body.jobId}`);
    if (p.status === 202) continue;
    if (p.status === 200 && p.body?.status === "DONE" && p.body.result) return p.body.result;
    throw new Error(`the fix plan ended without a result (HTTP ${p.status}, ${p.body?.status ?? "no status"})`);
  }
  throw new Error("the fix plan did not finish in time");
}

export const setOutput = (k, v) => { if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, `${k}=${v}\n`); };
