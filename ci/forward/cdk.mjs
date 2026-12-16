// VENDORED from the Amazon-internal package SecurityHubCodeToCloud, forward/src/cdk.mjs
// Source commit: 9c0540e479e7191e7a82721d9ebf669da1d06fd0
// Do not edit here. Change it there, run its tests, and copy the file again (ci/forward/README.md).
// CDK cloud assembly -> forward index records.
//
// The index walks the TEMPLATE resources, not the metadata entries, so a resource with no recorded
// position still produces a row with a `code`. Walking the metadata instead would hide every miss,
// which is the "absence is not success" rule in AGENTS.md applied to provenance.

import path from "node:path";
import { readAssembly, treeResources, templateResources, creationStackFor, logicalIdFor } from "./assembly.mjs";
import { declarationSite, droppedFrames, parseFrame, isLibraryFrame } from "./frames.mjs";
import { makeRecord, METHOD, CONFIDENCE, CODE, ARN_REASON } from "./model.mjs";

// repoRoot: the checkout the pull request is about. Frames outside it are reported, never claimed.
export function indexAssembly(assemblyDir, { repoRoot = null, repo = null, commit = null, join = null } = {}) {
  const asm = readAssembly(assemblyDir);
  const records = [];
  for (const stack of asm.stacks) {
    const pathByLogicalId = logicalIdIndex(stack, asm.tree);
    for (const res of templateResources(assemblyDir, stack).values()) {
      const constructPath = pathByLogicalId.get(res.logicalId) ?? stripLeadingSlash(res.cdkPath);
      records.push(buildRecord({ asm, stack, res, constructPath, repoRoot, repo, commit, join }));
    }
  }
  return records;
}

const stripLeadingSlash = (p) => (typeof p === "string" ? p.replace(/^\//, "") : null);

// logical id -> construct path. Three sources, best first.
//
// 1. The stack metadata's own `aws:cdk:logicalId` entries. Measured 2026-12-16 on a real internal
//    assembly: the metadata carries 67 logicalId entries where tree.json carries 48 resource
//    leaves, so the metadata is the WIDER index. The 2026-11 design used tree.json alone and so
//    could not place 4 of 52 resources in that stack (the LogRetention custom resources and their
//    helper Lambda, which tree.json omits and whose template block has no aws:cdk:path).
// 2. tree.json's `aws:cdk:cloudformation:logicalId` attribute, which also gives the resource type.
// 3. The template's own `Metadata["aws:cdk:path"]`, for an assembly with no tree artifact.
export function logicalIdIndex(stack, tree) {
  const out = new Map();
  for (const r of treeResources(tree).values()) if (r.logicalId) out.set(r.logicalId, r.constructPath);
  for (const [constructPath, entries] of Object.entries(stack.metadata || {})) {
    for (const e of entries) {
      if (e.type !== "aws:cdk:logicalId" || typeof e.data !== "string") continue;
      // Metadata keys are "/Stack/Construct/Resource"; tree paths are "Stack/Construct/Resource".
      out.set(e.data, stripLeadingSlash(constructPath));
    }
  }
  return out;
}

// The checkout the assembly was synthed from, taken from the recorded frames themselves.
// A synth records absolute paths, so an assembly moved to another machine (a fixture, an artifact
// downloaded from CI) has paths that no longer exist. The common prefix of the author frames is
// still the repository root as it was at synth time, which is what `path.relative` needs.
export function inferRepoRoot(assemblyDir) {
  const asm = readAssembly(assemblyDir);
  const dirs = [];
  for (const stack of asm.stacks) {
    for (const entries of Object.values(stack.metadata || {})) {
      for (const e of entries) {
        if (e.type !== "aws:cdk:creationStack") continue;
        for (const f of e.data || []) {
          const p = parseFrame(f);
          if (p && !isLibraryFrame(p)) dirs.push(path.dirname(p.file));
        }
      }
    }
  }
  if (!dirs.length) return null;
  let prefix = dirs[0].split("/");
  for (const d of dirs.slice(1)) {
    const parts = d.split("/");
    let i = 0;
    while (i < prefix.length && i < parts.length && prefix[i] === parts[i]) i++;
    prefix = prefix.slice(0, i);
  }
  const root = prefix.join("/");
  return root && root !== "/" ? root : null;
}

function buildRecord({ asm, stack, res, constructPath, repoRoot, repo, commit, join }) {
  const base = {
    codeType: "cdk",
    repo, commit,
    logicalId: res.logicalId,
    resourceType: res.resourceType,
    stack: stack.stackName,
    account: stack.account,
    region: stack.region,
    constructPath: constructPath ?? null,
  };
  const arn = resolveArn(join, { logicalId: res.logicalId, stack: stack.stackName, resourceType: res.resourceType });

  const frames = constructPath ? creationStackFor(stack.metadata, constructPath) : null;
  if (!frames) {
    return makeRecord({
      ...base, ...arn,
      method: METHOD.CDK_PATH_ONLY,
      confidence: CONFIDENCE.NO_RANGE,
      code: CODE.NO_STACK_TRACE,
      notes: [
        stack.metadataSource === "none"
          ? "the assembly carries no construct metadata at all: synth ran without CDK_DEBUG=true"
          : `no aws:cdk:creationStack entry for construct path ${constructPath ?? "(unknown)"}`,
      ],
    });
  }

  const found = declarationSite(frames, { repoRoot });
  if (!found) {
    const dropped = droppedFrames(frames, { repoRoot });
    const outside = dropped.filter((d) => d.reason.startsWith("outside the repository root"));
    return makeRecord({
      ...base, ...arn,
      method: METHOD.CDK_PATH_ONLY,
      confidence: CONFIDENCE.NO_RANGE,
      code: outside.length ? CODE.FILE_NOT_IN_REPO : CODE.NO_REPO_FRAME,
      notes: dropped.map((d) => `${d.frame} -> ${d.reason}`),
    });
  }

  const { site, callSites } = found;
  return makeRecord({
    ...base, ...arn,
    file: repoRoot ? path.relative(path.resolve(repoRoot), site.file) : site.file,
    // A frame is one point, not a range. The declaration usually spans more lines, but the CDK
    // records only the opening position, so endLine equals startLine and the consumer must not
    // read it as "the block is one line long".
    startLine: site.line,
    endLine: site.line,
    method: METHOD.CDK_CREATION_STACK,
    confidence: CONFIDENCE.RECORDED,
    callSites: callSites.map((c) => ({
      file: repoRoot ? path.relative(path.resolve(repoRoot), c.file) : c.file,
      startLine: c.line,
      endLine: c.line,
      label: c.label,
    })),
    notes: [
      `column ${site.column} in the recorded frame`,
      "startLine is the construct call position the CDK recorded, not the end of the declaration",
    ],
  });
}

// logicalId -> physical id -> ARN, from a ListStackResources or DescribeStackResources output.
// Nothing here calls AWS. The caller supplies the file.
export function resolveArn(join, { logicalId, stack, resourceType }) {
  if (!join) return { arn: null, arnReason: ARN_REASON.NO_JOIN_SOURCE };
  const row = join.byLogicalId?.get(logicalId);
  if (!row) {
    return {
      arn: null,
      arnReason: join.stackName && stack && join.stackName !== stack
        ? `${ARN_REASON.NOT_IN_JOIN_SOURCE} (the join source is for stack ${join.stackName}, this record is for ${stack})`
        : ARN_REASON.NOT_IN_JOIN_SOURCE,
    };
  }
  if (row.arn) return { arn: row.arn, arnReason: null };
  return {
    arn: null,
    arnReason: `${ARN_REASON.NO_ARN_FORM}: physical id ${row.physicalId} for type ${resourceType}`,
  };
}
