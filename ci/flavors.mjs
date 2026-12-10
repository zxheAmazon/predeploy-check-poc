// The three infrastructure-as-code flavors the check supports, and how each one becomes a check request.
//   cloudformation  a template file                      -> { template }
//   cdk             the synthesized template + the source -> { template, source }   (the source lets the service suggest an edit)
//   terraform       the JSON of a terraform plan          -> { plan }
// `autoFix` says whether the service can propose a verified fix for the flavor today.
import fs from "node:fs";
import path from "node:path";

export const FLAVORS = {
  cloudformation: { key: "cloudformation", name: "CloudFormation", dir: "infra/cloudformation", autoFix: true },
  terraform: { key: "terraform", name: "Terraform", dir: "infra/terraform", autoFix: false },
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

/** The synthesized stack template. Exactly one is expected; anything else is an error so the check fails closed. */
export function readCdkTemplate(root = ".") {
  const out = path.join(root, CDK_OUT);
  const files = fs.existsSync(out) ? fs.readdirSync(out).filter((f) => f.endsWith(".template.json")) : [];
  if (files.length !== 1) throw new Error(`expected one synthesized template in ${CDK_OUT}, found ${files.length}`);
  return { file: path.join(CDK_OUT, files[0]), text: fs.readFileSync(path.join(out, files[0]), "utf8") };
}

/** Build the request body for one flavor. `file` is what the pull request comment names. */
export function buildRequest(flavor, root = ".") {
  if (flavor === "cloudformation") {
    return { file: CFN_TEMPLATE, body: { template: fs.readFileSync(path.join(root, CFN_TEMPLATE), "utf8") } };
  }
  if (flavor === "cdk") {
    const t = readCdkTemplate(root);
    return { file: FLAVORS.cdk.dir, body: { template: t.text, source: readCdkSource(root) } };
  }
  if (flavor === "terraform") {
    return { file: FLAVORS.terraform.dir, body: { plan: JSON.parse(fs.readFileSync(path.join(root, TF_PLAN), "utf8")) } };
  }
  throw new Error(`unknown flavor ${String(flavor)}`);
}
