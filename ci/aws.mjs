// The few AWS calls the check client makes besides the check itself, without an SDK. curl signs with SigV4.
//   assumeRole        GitHub's OIDC token -> short-lived credentials of one role (sts:AssumeRoleWithWebIdentity, unsigned)
//   callerAccount     which account a set of credentials belongs to (sts:GetCallerIdentity)
//   apiUrlParameter   the URL of the check service of an account (ssm:GetParameter on one fixed name)
//   profileCredentials  the credentials of a named AWS CLI profile, for a check on a developer's machine
// No credential and no token is ever put on a command line, printed, or written to a file: they go to curl on stdin.
// An error names the call, the HTTP status and the error code of the service, never the answer's text.
import { execFileSync } from "node:child_process";

/** The name of the parameter that holds the API URL of the check service. The same in every account. */
export const API_URL_PARAMETER = "/c2c/predeploy-check/api-url";

const REGION = /^[a-z]{2}(-[a-z]+)+-\d$/;
const q = (s) => String(s).replace(/\\/g, "\\\\").replace(/"/g, '\\"');
const assertRegion = (region) => { if (!REGION.test(String(region))) throw new Error("the Region is not a Region name"); };

/** A credential set as this client uses it: { id, secret, token? }. Read from the environment by default. */
export function envCredentials(env = process.env) {
  const id = env.AWS_ACCESS_KEY_ID;
  const secret = env.AWS_SECRET_ACCESS_KEY;
  return id && secret ? { id, secret, token: env.AWS_SESSION_TOKEN || undefined } : null;
}

// One curl call with its whole request in a config on stdin. Returns { status, text, json }.
function curl(configLines, { run = execFileSync } = {}) {
  const out = run("curl", ["-sS", "--max-time", "90", "-w", "\n%{http_code}", "--config", "-"], { input: configLines.join("\n") + "\n", encoding: "utf8", maxBuffer: 64 << 20 });
  const cut = out.lastIndexOf("\n");
  const text = out.slice(0, cut);
  let json = null;
  try { json = JSON.parse(text); } catch { /* not JSON */ }
  return { status: Number(out.slice(cut + 1)), text, json };
}

// The error code of a service answer (JSON or XML), or "no code". Never the message: it can quote the request.
const codeOf = (r) => {
  const c = r.json?.Error?.Code ?? r.json?.ErrorResponse?.Error?.Code ?? r.json?.__type ?? /<Code>([A-Za-z0-9.]{1,80})<\/Code>/.exec(r.text)?.[1];
  return typeof c === "string" && /^[A-Za-z0-9.#:]{1,120}$/.test(c) ? c.split("#").pop() : "no code";
};
const fail = (what, r) => { throw new Error(`${what} failed (HTTP ${r.status}, ${codeOf(r)})`); };

// A signed POST to an AWS service endpoint.
function signedPost({ service, region, creds, headers, data }, deps) {
  assertRegion(region);
  if (!creds?.id || !creds?.secret) throw new Error("no AWS credentials");
  return curl([
    `url = "https://${service}.${region}.amazonaws.com/"`, 'request = "POST"',
    `aws-sigv4 = "aws:amz:${region}:${service}"`, `user = "${q(creds.id)}:${q(creds.secret)}"`,
    ...(creds.token ? [`header = "x-amz-security-token: ${q(creds.token)}"`] : []),
    ...headers.map((h) => `header = "${q(h)}"`), `data = "${q(data)}"`,
  ], deps);
}

const field = (r, name) => {
  const viaJson = (o) => (o && typeof o === "object" ? (name in o ? o[name] : Object.values(o).map(viaJson).find((v) => v !== undefined)) : undefined);
  const v = viaJson(r.json) ?? new RegExp(`<${name}>([^<]{1,4096})</${name}>`).exec(r.text)?.[1];
  return typeof v === "string" ? v : undefined;
};

/**
 * Short-lived credentials of a role, from GitHub's OIDC token. The call is not signed: the token is the proof.
 * `roleName` may hold a path ("c2c-gh/name"). The session lasts 15 minutes, which is the shortest STS allows.
 */
export function assumeRole({ account, roleName, token, region, sessionName = "predeploy-check", partition = "aws" }, deps) {
  assertRegion(region);
  if (!/^\d{12}$/.test(String(account))) throw new Error("the account must be 12 digits");
  // A role name with its path. A segment of dots only is refused: it is a path step, not a name.
  if (!/^[A-Za-z0-9+=,.@_-]+(\/[A-Za-z0-9+=,.@_-]+)*$/.test(String(roleName)) || String(roleName).length > 200 || String(roleName).split("/").some((s) => /^\.+$/.test(s))) throw new Error("the role name is not a role name");
  if (!/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(String(token))) throw new Error("the OIDC token is not a token");
  if (!/^aws(-[a-z]+)*$/.test(partition)) throw new Error("the partition is not a partition name");
  const form = new URLSearchParams({ Action: "AssumeRoleWithWebIdentity", Version: "2011-06-15", RoleArn: `arn:${partition}:iam::${account}:role/${roleName}`,
    RoleSessionName: sessionName, DurationSeconds: "900", WebIdentityToken: token }).toString();
  const r = curl([`url = "https://sts.${region}.amazonaws.com/"`, 'request = "POST"', 'header = "accept: application/json"',
    'header = "content-type: application/x-www-form-urlencoded"', `data = "${q(form)}"`], deps);
  const creds = { id: field(r, "AccessKeyId"), secret: field(r, "SecretAccessKey"), token: field(r, "SessionToken") };
  if (r.status !== 200 || !creds.id || !creds.secret || !creds.token) fail("signing in to the role", r);
  return creds;
}

/** The account a set of credentials belongs to. */
export function callerAccount(creds, region, deps) {
  const r = signedPost({ service: "sts", region, creds, headers: ["accept: application/json", "content-type: application/x-www-form-urlencoded"], data: "Action=GetCallerIdentity&Version=2011-06-15" }, deps);
  const account = field(r, "Account");
  if (r.status !== 200 || !/^\d{12}$/.test(account ?? "")) fail("reading the account of the credentials", r);
  return account;
}

/** True for the base URL of an API Gateway stage in `region`. The client sends a signed request there, so nothing else passes. */
export const isCheckApiUrl = (url, region) => typeof url === "string" && new RegExp(`^https://[a-z0-9]{6,20}\\.execute-api\\.${String(region).replace(/[^a-z0-9-]/g, "")}\\.amazonaws\\.com/[A-Za-z0-9_-]{1,64}$`).test(url);

/** The API URL of the check service of the account the credentials belong to. */
export function apiUrlParameter(creds, region, deps) {
  const r = signedPost({ service: "ssm", region, creds, headers: ["x-amz-target: AmazonSSM.GetParameter", "content-type: application/x-amz-json-1.1"], data: JSON.stringify({ Name: API_URL_PARAMETER }) }, deps);
  const url = r.json?.Parameter?.Value;
  if (r.status !== 200) fail(`reading the parameter ${API_URL_PARAMETER}`, r);
  if (!isCheckApiUrl(url, region)) throw new Error(`the parameter ${API_URL_PARAMETER} does not hold the URL of an API in ${region}`);
  return url;
}

/** The credentials of an AWS CLI profile (AWS CLI 2.10 or later). With no name, the CLI's default chain. */
export function profileCredentials(profile, { run = execFileSync } = {}) {
  // No leading dash: the name is an argument of the AWS CLI, and it must never read as an option.
  if (profile !== undefined && !/^[A-Za-z0-9_.@+=:,/][A-Za-z0-9_.@+=:,/-]{0,127}$/.test(profile)) throw new Error("the profile name has characters that are not allowed");
  let out;
  try {
    out = run("aws", ["configure", "export-credentials", ...(profile ? ["--profile", profile] : []), "--format", "process"], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  } catch {
    throw new Error(`no credentials for ${profile ? `the profile ${profile}` : "the default profile"} (aws configure export-credentials)`);
  }
  let j;
  try { j = JSON.parse(out); } catch { j = null; }
  if (!j?.AccessKeyId || !j?.SecretAccessKey) throw new Error(`no credentials for ${profile ? `the profile ${profile}` : "the default profile"}`);
  return { id: j.AccessKeyId, secret: j.SecretAccessKey, token: j.SessionToken || undefined };
}
