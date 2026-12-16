// VENDORED from the Amazon-internal package SecurityHubCodeToCloud, forward/src/model.mjs
// Source commit: 9c0540e479e7191e7a82721d9ebf669da1d06fd0
// Do not edit here. Change it there, run its tests, and copy the file again (ci/forward/README.md).
// The forward index record: one row per (code range -> resource). The reverse tracers in remediate/
// answer "ARN -> code". This answers "code -> resource", which is what a pull request check needs.
//
// Field names follow the contract in the task brief. `arn` is null before the first deploy, and
// `arnReason` always says why, because a null ARN with no reason reads as "no resource".

export const METHOD = {
  // CDK: aws:cdk:creationStack frame written by the CDK CLI when CDK_DEBUG=true. Recorded by the
  // tool itself, so the file and the line are facts, not a search result.
  CDK_CREATION_STACK: "cdk-creation-stack",
  // CDK: construct path only (no stack trace in the assembly). Names the construct, not a line.
  CDK_PATH_ONLY: "cdk-path-only",
  // Terraform: plan address -> HCL block range found by a position-keeping scan of the .tf files.
  TF_PLAN_TO_HCL: "tf-plan-to-hcl",
  // CloudFormation or SAM: logical id -> the template block that declares it.
  CFN_TEMPLATE_BLOCK: "cfn-template-block",
};

export const CONFIDENCE = {
  // The build tool recorded the position itself.
  RECORDED: 0.95,
  // One block in the repository matches the address or logical id by an exact, anchored pattern.
  EXACT_MATCH: 0.9,
  // Several blocks match. The record lists them all and the caller must not pick one.
  AMBIGUOUS: 0.4,
  // The construct or address is known, no code range is.
  NO_RANGE: 0.0,
};

// Failure codes. `code` is set only when the record carries no usable code range.
export const CODE = {
  NO_STACK_TRACE: "NO_STACK_TRACE", // assembly has no aws:cdk:creationStack (synth ran without CDK_DEBUG)
  NO_REPO_FRAME: "NO_REPO_FRAME", // every frame is framework or runtime code
  FILE_NOT_IN_REPO: "FILE_NOT_IN_REPO", // the recorded path is outside the given repository root
  BLOCK_NOT_FOUND: "BLOCK_NOT_FOUND", // the address or logical id has no matching block
  BLOCK_AMBIGUOUS: "BLOCK_AMBIGUOUS", // several blocks match
  MODULE_DIR_UNKNOWN: "MODULE_DIR_UNKNOWN", // a child module address with no .terraform/modules/modules.json entry
};

// Why an ARN is absent. Never leave `arn: null` without one of these.
export const ARN_REASON = {
  NOT_DEPLOYED: "not known before deploy: the resource does not exist yet",
  NO_JOIN_SOURCE: "no stack-resources file and no state file was supplied",
  NOT_IN_JOIN_SOURCE: "the join source has no row for this logical id or address",
  NO_ARN_FORM: "the join source gives a physical id but no ARN, and this resource type has no ARN format in the table",
};

const FIELDS = [
  "codeType", "repo", "commit", "file", "startLine", "endLine",
  "logicalId", "address", "resourceType", "stack", "workspace",
  "account", "region", "arn", "arnReason", "confidence", "method", "code",
  "constructPath", "callSites", "notes",
];

// One record with every field present. A missing field is null, never undefined, so a consumer
// that reads JSON sees the same keys on every row.
export function makeRecord(fields = {}) {
  const r = {};
  for (const k of FIELDS) r[k] = fields[k] ?? null;
  r.callSites = fields.callSites ?? [];
  r.notes = fields.notes ?? [];
  if (r.confidence === null) r.confidence = CONFIDENCE.NO_RANGE;
  return r;
}

// A record is usable for a pull request comment only when it has a file and a line range.
export function hasRange(record) {
  return typeof record.file === "string" && Number.isInteger(record.startLine) && record.startLine > 0;
}

// Does a record's code range overlap any of the pull request's changed line ranges in that file?
// `changed` is a map of file path (repository relative) to an array of [start, end] inclusive ranges.
export function touchedBy(record, changed) {
  const ranges = changed[record.file];
  if (!ranges || !hasRange(record)) return false;
  const end = Number.isInteger(record.endLine) ? record.endLine : record.startLine;
  return ranges.some(([s, e]) => s <= end && e >= record.startLine);
}
