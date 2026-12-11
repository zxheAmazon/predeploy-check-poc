// The three infrastructure-as-code flavors the check supports, and how each one becomes a check request.
//   cloudformation  a template file                      -> { template }
//   cdk             the synthesized template + the source -> { template, source }   (the source lets the service suggest an edit)
//   terraform       the JSON of a terraform plan + the source -> { plan, source }
// Every request also carries the fields `requestOptions` builds and, in a workflow run, `github`.
// `autoFix` says whether the service can propose a fix for the flavor today. A fix is kept only when the patched change
// passes the check again.
import fs from "node:fs";
import path from "node:path";

export const FLAVORS = {
  cloudformation: { key: "cloudformation", name: "CloudFormation", dir: "infra/cloudformation", autoFix: true },
  terraform: { key: "terraform", name: "Terraform", dir: "infra/terraform", autoFix: true },
  cdk: { key: "cdk", name: "CDK", dir: "infra/cdk", autoFix: true },
};

export const CFN_TEMPLATE = "infra/cloudformation/bucket.json";
export const TF_PLAN = "infra/terraform/plan.json";
export const CDK_OUT = "infra/cdk/cdk.out";

const SOURCE_DIRS = ["lib", "bin"];

/** The .ts files under infra/cdk/lib and infra/cdk/bin, as { "lib/x.ts": text }, paths relative to infra/cdk. */
export function readCdkSource(root = ".") {
  const base = path.join(root, FLAVORS.cdk.dir);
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
 * The .tf files in infra/terraform, as { "main.tf": text }, paths relative to infra/terraform. An override file
 * (*_override.tf, override.tf) is left out: the plan step writes one with placeholder credentials.
 */
export function readTfSource(root = ".") {
  const dir = path.join(root, FLAVORS.terraform.dir);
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
export function readCdkTemplate(root = ".") {
  const out = path.join(root, CDK_OUT);
  const files = fs.existsSync(out) ? fs.readdirSync(out).filter((f) => f.endsWith(".template.json")) : [];
  if (files.length !== 1) throw new Error(`expected one synthesized template in ${CDK_OUT}, found ${files.length}`);
  return { file: path.join(CDK_OUT, files[0]), text: fs.readFileSync(path.join(out, files[0]), "utf8") };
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

/** Build the request body for one flavor. `file` is what the pull request comment names. */
export function buildRequest(flavor, root = ".", env = process.env) {
  const github = githubContext(env);
  const common = { ...requestOptions(env), ...(github ? { github } : {}) };
  if (flavor === "cloudformation") {
    return { file: CFN_TEMPLATE, body: { template: fs.readFileSync(path.join(root, CFN_TEMPLATE), "utf8"), ...common } };
  }
  if (flavor === "cdk") {
    const t = readCdkTemplate(root);
    return { file: FLAVORS.cdk.dir, body: { template: t.text, source: readCdkSource(root), ...common } };
  }
  if (flavor === "terraform") {
    return { file: FLAVORS.terraform.dir, body: { plan: JSON.parse(fs.readFileSync(path.join(root, TF_PLAN), "utf8")), source: readTfSource(root), ...common } };
  }
  throw new Error(`unknown flavor ${String(flavor)}`);
}
