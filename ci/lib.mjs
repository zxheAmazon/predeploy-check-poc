// Shared code for the pre-deployment check client: the signed API call, the result summary, and the fix-plan applier.
// Node 20, no dependencies. Requests are signed with SigV4 by curl, using the short-lived credentials the workflow gets
// through GitHub OIDC. No long-lived key is stored anywhere.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

const FORBIDDEN_KEYS = new Set(["__proto__", "prototype", "constructor"]);
const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

/** One signed call to the check API. Returns { status, body } with body parsed as JSON when possible. */
export function api(method, route, body) {
  const base = process.env.CHECK_API_URL;
  const id = process.env.AWS_ACCESS_KEY_ID;
  const secret = process.env.AWS_SECRET_ACCESS_KEY;
  const token = process.env.AWS_SESSION_TOKEN;
  const region = process.env.AWS_REGION || "us-east-1";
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

/** Check one template. Throws when the service gives no usable decision (the caller fails closed). */
export function checkTemplate(templateText) {
  const r = api("POST", "/v1/checks", { template: templateText });
  const d = r.body;
  if (r.status !== 200 || !d || !["ALLOW", "DENY"].includes(d.evaluatedAction) || !Array.isArray(d.reasons)) {
    throw new Error(`the check service returned no decision (HTTP ${r.status})`);
  }
  return d;
}

/** What a reader of the pull request needs from a decision: the verdict and one row per problem. */
export function summarize(decision) {
  const problems = decision.reasons.map((r) => ({
    kind: r.kind,
    control: r.controlId ?? null,
    severity: r.severity ?? r.severityAfter ?? "-",
    resource: r.resource ?? "-",
    detail: r.kind === "CONTROL_FAILED" ? String(r.detail ?? "") : "This change creates or raises an exposure on this resource.",
  }));
  return { blocked: decision.evaluatedAction === "DENY", checkId: String(decision.decisionId ?? "").slice(0, 12), problems };
}

const cell = (s) => String(s).replace(/\|/g, "\\|").replace(/\s+/g, " ").trim();

export function resultMarkdown(file, s) {
  const lines = [`### Pre-deployment security check — ${s.blocked ? "❌ BLOCKED" : "✅ PASSED"}`, "",
    `\`${file}\` was checked before deploy against the security controls enabled for the target account.`, ""];
  if (s.blocked) {
    lines.push("| Control | Severity | Resource | Why it failed |", "|---|---|---|---|");
    for (const p of s.problems) lines.push(`| ${cell(p.control ?? p.kind)} | ${cell(p.severity)} | \`${cell(p.resource)}\` | ${cell(p.detail)} |`);
    lines.push("", "Nothing was deployed. This pull request cannot merge until the check passes.");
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
 * Apply the plan's operations to a template object. An operation is { op: "set" | "delete", resource, path, value? }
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

/** Ask the service for a fix plan and wait for it. Returns the plan result, or throws. */
export async function fixPlan(templateText, { waitMs = 150000 } = {}) {
  const sub = api("POST", "/v1/fix-plans", { template: templateText, newStack: true });
  if (sub.status !== 202 || !sub.body?.jobId || !/^[A-Za-z0-9-]{8,64}$/.test(sub.body.jobId)) throw new Error(`the fix plan was not accepted (HTTP ${sub.status})`);
  const end = Date.now() + waitMs;
  while (Date.now() < end) {
    await new Promise((r) => setTimeout(r, 4000));
    const p = api("GET", `/v1/fix-plans/${sub.body.jobId}`);
    if (p.status === 202) continue;
    if (p.status === 200 && p.body?.status === "DONE" && p.body.result) return p.body.result;
    throw new Error(`the fix plan ended without a result (HTTP ${p.status}, ${p.body?.status ?? "no status"})`);
  }
  throw new Error("the fix plan did not finish in time");
}

export const setOutput = (k, v) => { if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, `${k}=${v}\n`); };
