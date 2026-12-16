// The three infrastructure-as-code flavors the check supports, and how each one becomes a check request.
//   cloudformation  a template file                      -> { template }
//   cdk             the synthesized template + the source -> { template, source }   (the source lets the service suggest an edit)
//   terraform       the JSON of a terraform plan + the source -> { plan, source }
// Every request also carries the fields `requestOptions` builds and, in a workflow run, `github`.
// What the check reads comes from the caller's `path` input, so another repository uses its own layout. `defaultPath`
// is what it reads when the caller names no path: the template file for CloudFormation, the directory for CDK and
// Terraform. `autoFix` says whether the service can propose a fix for the flavor today. A fix is kept only when the
// patched change passes the check again.
// Every request also carries `locations`: where each resource is in this repository's code, so the pull request comment
// can say "deploy/storage/main.tf line 12" instead of only naming the resource (ci/locations.mjs). Only the records
// travel; no file text does.
import fs from "node:fs";
import path from "node:path";
import { buildLocations } from "./locations.mjs";

export const FLAVORS = {
  cloudformation: { key: "cloudformation", name: "CloudFormation", defaultPath: "infra/cloudformation/bucket.json", autoFix: true },
  terraform: { key: "terraform", name: "Terraform", defaultPath: "infra/terraform", autoFix: true },
  cdk: { key: "cdk", name: "CDK", defaultPath: "infra/cdk", autoFix: true },
};

/**
 * What the check reads for one flavor, relative to the repository root. An empty value gives the flavor's default, so
 * this repository works with no path set. A path that is absolute, or that walks up out of the repository, is refused:
 * the check must read what the pull request contains and nothing else.
 */
export function resolveTargetPath(flavor, raw) {
  const F = FLAVORS[flavor];
  if (!F) throw new Error(`unknown flavor ${String(flavor)}`);
  const value = String(raw ?? "").trim();
  if (!value) return F.defaultPath;
  if (path.isAbsolute(value) || /^[A-Za-z]:[\\/]/.test(value)) throw new Error("the path must be relative to the repository root, not absolute");
  if (value.split(/[\\/]/).includes("..")) throw new Error("the path must not contain ..");
  return value.replace(/[\\/]+$/, "");
}

const cdkOut = (target) => path.join(target, "cdk.out");
const tfPlan = (target) => path.join(target, "plan.json");

const SOURCE_DIRS = ["lib", "bin"];

/** The .ts files under <target>/lib and <target>/bin, as { "lib/x.ts": text }, paths relative to <target>. */
export function readCdkSource(root = ".", target = FLAVORS.cdk.defaultPath) {
  const base = path.join(root, target);
  const out = {};
  for (const d of SOURCE_DIRS) {
    const dir = path.join(base, d);
    if (!fs.existsSync(dir)) continue;
    for (const f of fs.readdirSync(dir)) {
      if (/\.ts$/.test(f) && !f.endsWith(".d.ts")) out[`${d}/${f}`] = fs.readFileSync(path.join(dir, f), "utf8");
    }
  }
  return out;
}

/**
 * The .tf files in <target>, as { "main.tf": text }, paths relative to <target>. An override file (*_override.tf,
 * override.tf) is left out: the plan step writes one with placeholder credentials.
 */
export function readTfSource(root = ".", target = FLAVORS.terraform.defaultPath) {
  const dir = path.join(root, target);
  const out = {};
  for (const f of fs.readdirSync(dir).sort()) {
    if (/^[\w.-]+\.tf$/.test(f) && !/(^|_)override\.tf$/.test(f)) out[f] = fs.readFileSync(path.join(dir, f), "utf8");
  }
  return out;
}

/**
 * Where this check runs, for the service to store with the result: the repository, the commit, and when they are plain
 * values the branch, the pull request number, the workflow run and the job. Undefined outside GitHub Actions. A value
 * that is not plain is left out, so an odd branch name never makes the check fail.
 */
export function githubContext(env = process.env) {
  const repository = env.GITHUB_REPOSITORY;
  const commit = env.CHECK_COMMIT ?? env.GITHUB_SHA;
  if (!/^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9._-]{1,100}$/.test(repository ?? "") || !/^[0-9a-f]{40}$/.test(commit ?? "")) return undefined;
  const g = { repository, commit };
  if (/^[\w./-]{1,200}$/.test(env.CHECK_REF ?? "") && !env.CHECK_REF.split("/").includes("..")) g.ref = env.CHECK_REF;
  if (/^[1-9][0-9]{0,8}$/.test(env.CHECK_PR ?? "")) g.pullRequest = Number(env.CHECK_PR);
  if (/^[1-9][0-9]{0,18}$/.test(env.GITHUB_RUN_ID ?? "")) g.runId = env.GITHUB_RUN_ID;
  if (/^[\w .()-]{1,100}$/.test(env.CHECK_JOB ?? "")) g.job = env.CHECK_JOB;
  return g;
}

/** The synthesized stack template. Exactly one is expected; anything else is an error so the check fails closed. */
export function readCdkTemplate(root = ".", target = FLAVORS.cdk.defaultPath) {
  const rel = cdkOut(target);
  const out = path.join(root, rel);
  const files = fs.existsSync(out) ? fs.readdirSync(out).filter((f) => f.endsWith(".template.json")) : [];
  if (files.length !== 1) throw new Error(`expected one synthesized template in ${rel}, found ${files.length}`);
  return { file: path.join(rel, files[0]), text: fs.readFileSync(path.join(out, files[0]), "utf8") };
}

/**
 * The request fields the caller chooses, read from the environment so every call site sends the same ones.
 *   CHECK_CONTROLS=live (the default) asks the service to read the security controls the target account has enabled
 *   and use them as the policy. `default` leaves the field out, so the service uses its own fixed default set.
 *   CHECK_MODE=audit asks the service to decide but always allow. `enforce` (the default) leaves the field out.
 */
export function requestOptions(env = process.env) {
  const controls = (env.CHECK_CONTROLS || "live").trim().toLowerCase();
  if (!["live", "default"].includes(controls)) throw new Error(`unknown controls ${controls}, expected live or default`);
  const mode = (env.CHECK_MODE || "enforce").trim().toLowerCase();
  if (!["enforce", "audit"].includes(mode)) throw new Error(`unknown mode ${mode}, expected enforce or audit`);
  return { ...(controls === "live" ? { enabledControls: "live" } : {}), ...(mode === "audit" ? { mode: "AUDIT" } : {}) };
}

/**
 * Build the request body for one flavor. `file` is what the pull request comment names, which is the path the caller
 * asked for. CHECK_PATH names it; empty gives the flavor's default.
 */
export function buildRequest(flavor, root = ".", env = process.env) {
  const target = resolveTargetPath(flavor, env.CHECK_PATH);
  const github = githubContext(env);
  const common = { ...requestOptions(env), ...(github ? { github } : {}) };
  // CHECK_LOCATIONS=off sends no code locations. The check then runs as it did before the index existed: the answer
  // names the resource and no file. Anything else builds the index.
  const index = (args) => (String(env.CHECK_LOCATIONS ?? "on").trim().toLowerCase() === "off"
    ? { locations: [], note: "code locations are off (CHECK_LOCATIONS=off)" }
    : buildLocations(flavor, { root, target, env, ...args }));
  // An empty index is left out of the body, so a flavor that produced none sends the request it sent before. The note
  // travels beside the body and never inside it: the gates of the check routes refuse a field they do not know, and
  // `locationNote` is not one of them.
  const withIndex = (body, args) => { const i = index(args); return { file: target, locationNote: i.note, body: i.locations.length ? { ...body, locations: i.locations } : body }; };

  if (flavor === "cloudformation") {
    return withIndex({ template: fs.readFileSync(path.join(root, target), "utf8"), ...common }, { templateFile: target });
  }
  if (flavor === "cdk") {
    const t = readCdkTemplate(root, target);
    return withIndex({ template: t.text, source: readCdkSource(root, target), ...common }, {});
  }
  if (flavor === "terraform") {
    const plan = JSON.parse(fs.readFileSync(path.join(root, tfPlan(target)), "utf8"));
    return withIndex({ plan, source: readTfSource(root, target), ...common }, { plan });
  }
  throw new Error(`unknown flavor ${String(flavor)}`);
}
