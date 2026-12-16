// VENDORED from the check service's source package, forward/src/terraform.mjs
// Source commit: 4265d21f3078ec45febd40dbf70e5fb239a4aba6
// Do not edit here. Change it there, run its tests, and copy the file again (ci/forward/README.md).
// Terraform plan JSON -> forward index records.
//
// Field names are PL, read from `evidence/2026-11-18/tf/plan.json` (format_version 1.2,
// terraform 1.9.8, hashicorp/aws 5.80.0):
//   format_version, terraform_version, planned_values, resource_changes, configuration,
//   relevant_attributes, timestamp, applyable, complete, errored
//   configuration.root_module.resources[]  { address, mode, type, name, provider_config_key,
//                                            expressions, count_expression, for_each_expression }
//   configuration.root_module.module_calls { <name>: { source, expressions, module } }
//   planned_values.root_module.resources[] { address, type, name, index, values, module_address }
//   resource_changes[]                     { address, type, name, index, module_address,
//                                            change: { actions, before, after, after_unknown } }
// There are NO source positions anywhere in the plan. The line range comes from the HCL index.
//
// One configuration block maps to many plan addresses when it has count or for_each, so the index
// is many-to-one by design: several records share one code range, each with its own address.

import path from "node:path";
import fs from "node:fs";
import { indexDirectory, resourceBlocks, moduleBlock, moduleDir } from "./hcl.mjs";
import { makeRecord, METHOD, CONFIDENCE, CODE, ARN_REASON } from "./model.mjs";

export function readPlan(file) {
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

// Every managed resource instance the plan will create, update or replace, with its module path.
export function planInstances(plan) {
  const out = [];
  const seen = new Set();
  for (const rc of plan.resource_changes || []) {
    if (rc.mode && rc.mode !== "managed") continue;
    const actions = rc.change?.actions || [];
    if (actions.length === 1 && actions[0] === "no-op") continue;
    out.push({
      address: rc.address,
      type: rc.type,
      name: rc.name,
      index: rc.index ?? null,
      moduleAddress: rc.module_address ?? null,
      actions,
      values: rc.change?.after ?? null,
    });
    seen.add(rc.address);
  }
  // A plan with no changes still has planned_values. Include those so a check on an unchanged
  // configuration still gets an index, instead of an empty result that reads as "no resources".
  const walk = (mod, moduleAddress) => {
    for (const r of mod.resources || []) {
      if (r.mode && r.mode !== "managed") continue;
      if (seen.has(r.address)) continue;
      out.push({
        address: r.address, type: r.type, name: r.name,
        index: r.index ?? null, moduleAddress: moduleAddress ?? null,
        actions: ["no-op"], values: r.values ?? null,
      });
      seen.add(r.address);
    }
    for (const c of mod.child_modules || []) walk(c, c.address);
  };
  if (plan.planned_values?.root_module) walk(plan.planned_values.root_module, null);
  return out;
}

// `repoRoot` is what every `file` is relative to. It defaults to the configuration directory, which is what a run
// inside that directory wants. A pull request check passes the repository root instead, because a link to a file of a
// pull request needs the path from the repository root and not from `infra/terraform`.
export function indexPlan(plan, { dir, repoRoot = null, repo = null, commit = null, workspace = null, join = null } = {}) {
  const root = path.resolve(repoRoot ?? dir ?? ".");
  const rootIndex = dir ? indexDirectory(dir) : null;
  const moduleIndexes = new Map();
  const records = [];

  for (const inst of planInstances(plan)) {
    const base = {
      codeType: "terraform",
      repo, commit,
      address: inst.address,
      resourceType: inst.type,
      workspace: workspace ?? null,
      account: join?.account ?? null,
      region: join?.region ?? null,
    };
    const arn = resolveTfArn(join, inst);

    if (!rootIndex) {
      records.push(makeRecord({ ...base, ...arn, method: METHOD.TF_PLAN_TO_HCL, code: CODE.BLOCK_NOT_FOUND,
        notes: ["no configuration directory was supplied, so no HCL was parsed"] }));
      continue;
    }

    // A child module's blocks live in the module's own directory, which only `terraform init`
    // records. Without it the address is known and the file is not.
    let index = rootIndex;
    const notes = [];
    if (inst.moduleAddress) {
      if (!moduleIndexes.has(inst.moduleAddress)) {
        const md = moduleDir(dir, inst.moduleAddress);
        moduleIndexes.set(inst.moduleAddress, md ? indexDirectory(md) : null);
      }
      index = moduleIndexes.get(inst.moduleAddress);
      if (!index) {
        records.push(makeRecord({ ...base, ...arn, method: METHOD.TF_PLAN_TO_HCL, code: CODE.MODULE_DIR_UNKNOWN,
          notes: [`${inst.moduleAddress} has no entry in .terraform/modules/modules.json; run terraform init in ${dir}`],
          callSites: callSitesFor(rootIndex, inst.moduleAddress, root, dir, moduleIndexes) }));
        continue;
      }
      notes.push(`declared in child module ${inst.moduleAddress}`);
    }

    const hits = resourceBlocks(index, inst.type, inst.name);
    if (!hits.length) {
      records.push(makeRecord({ ...base, ...arn, method: METHOD.TF_PLAN_TO_HCL, code: CODE.BLOCK_NOT_FOUND,
        notes: [...notes, `no block resource "${inst.type}" "${inst.name}" under ${index.dir}`] }));
      continue;
    }

    const ambiguous = hits.length > 1;
    const b = hits[0];
    if (inst.index !== null) notes.push(`one of several instances of this block: index ${JSON.stringify(inst.index)}`);
    if (ambiguous) notes.push(`${hits.length} blocks match; this record names the first by path and must not be used to edit code`);
    records.push(makeRecord({
      ...base, ...arn,
      file: path.relative(root, b.file),
      startLine: b.startLine,
      endLine: b.endLine,
      method: METHOD.TF_PLAN_TO_HCL,
      confidence: ambiguous ? CONFIDENCE.AMBIGUOUS : CONFIDENCE.EXACT_MATCH,
      code: ambiguous ? CODE.BLOCK_AMBIGUOUS : null,
      callSites: inst.moduleAddress ? callSitesFor(rootIndex, inst.moduleAddress, root, dir, moduleIndexes) : [],
      notes,
    }));
  }
  return records;
}

// Every `module "x" { ... }` call that brings a resource in, the direct parent first and the root configuration last.
// A changed module input changes the resource without touching the module's own code, so the call is reported as well
// as the declaration. For `module.storage.module.logbucket` the direct parent is the `module "logbucket"` call, which
// is written in the storage module's own directory; the `module "storage"` call is in the root. Naming only the
// outermost call would send a reader to the wrong one. A level whose directory or call block is not found is left
// out, never guessed.
function callSitesFor(rootIndex, moduleAddress, root, dir, moduleIndexes) {
  const names = moduleAddress.replace(/\[[^\]]*\]/g, "").split(".").filter((_, i) => i % 2 === 1);
  const sites = [];
  for (let i = names.length - 1; i >= 0; i--) {
    let index = rootIndex;
    if (i > 0) {
      // The call of names[i] is written in the module one level up.
      const parent = names.slice(0, i).map((n) => `module.${n}`).join(".");
      if (!moduleIndexes.has(parent)) {
        const md = moduleDir(dir, parent);
        moduleIndexes.set(parent, md ? indexDirectory(md) : null);
      }
      index = moduleIndexes.get(parent);
    }
    const b = index ? moduleBlock(index, names[i]) : null;
    if (b) sites.push({ file: path.relative(root, b.file), startLine: b.startLine, endLine: b.endLine, label: `module "${names[i]}"` });
  }
  return sites;
}

// Terraform state -> ARN. The plan has no ARN for a resource it is about to create: every `arn`
// and `id` is unknown on create (PL, experiment-plan-vs-synth-2026-11-18).
export function resolveTfArn(join, inst) {
  if (!join) {
    const creating = inst.actions.includes("create") && !inst.actions.includes("delete");
    return { arn: null, arnReason: creating ? ARN_REASON.NOT_DEPLOYED : ARN_REASON.NO_JOIN_SOURCE };
  }
  const row = join.byAddress?.get(inst.address);
  if (!row) return { arn: null, arnReason: ARN_REASON.NOT_IN_JOIN_SOURCE };
  if (row.arn) return { arn: row.arn, arnReason: null };
  return { arn: null, arnReason: `${ARN_REASON.NO_ARN_FORM}: id ${row.physicalId} for type ${inst.type}` };
}
