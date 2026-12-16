// VENDORED from the check service's source package, forward/src/wire.mjs
// Source commit: 4265d21f3078ec45febd40dbf70e5fb239a4aba6
// Do not edit here. Change it there, run its tests, and copy the file again (ci/forward/README.md).
// Forward index records -> the `locations` field of a check request.
//
// The client sends ONLY these records. No source code leaves the repository: a record carries a path, a line range and
// how the position was reached, and nothing of the file's text. The service validates the same shape
// (service/src/locations.mjs validateLocations), so a field this module adds that the service does not know is a 400,
// not a silent drop.
//
// It also answers the second question a pull request reader asks: did THIS change touch these lines, or was the code
// already like this? That answer is `changedInThisChange`, and it is `null` whenever the client cannot prove it.

import { hasRange } from "./model.mjs";

/** Fields the service accepts on one record (service/src/locations.mjs RECORD_KEYS). */
export const WIRE_KEYS = ["codeType", "file", "startLine", "endLine", "method", "confidence", "code", "reason", "address", "logicalId", "stack", "resourceType", "ranges", "changedInThisChange"];
/** Code ranges per record the service accepts (service/src/locations.mjs MAX_RANGES). */
export const MAX_RANGES = 5;
/** Records per request the service accepts (service/src/locations.mjs MAX_LOCATIONS). */
export const MAX_LOCATIONS = 500;

const overlaps = (a, b, ranges) => (ranges ?? []).some(([s, e]) => s <= b && e >= a);
const rangesOf = (changed, file) => (file && changed ? changed[file] : null);

// Every line span of one record: its own declaration, plus each call site a reader may have to change instead (the
// `module "x" {` call of a registry module, the helper that made a CDK construct).
function spansOf(record) {
  const out = [];
  if (hasRange(record)) out.push({ file: record.file, startLine: record.startLine, endLine: record.endLine ?? record.startLine });
  for (const c of record.callSites ?? []) {
    if (typeof c?.file === "string" && Number.isInteger(c.startLine)) out.push({ file: c.file, startLine: c.startLine, endLine: c.endLine ?? c.startLine, label: c.label ?? null });
  }
  return out;
}

/**
 * Mark each record with whether this change touched any line of its declaration chain.
 *
 * `changed` is the map `parseChanged` builds from `git diff --unified=0 <base>...<head>`: file -> [[start, end], ...].
 *
 *   true   a changed range overlaps the record's own block or one of its call sites
 *   false  the change touched no line of the chain AND every changed line in the diff belongs to some record's chain,
 *          so an indirect effect through code the index does not see is ruled out
 *   null   the client cannot prove either: no diff was given, the record has no code range, or the diff holds a changed
 *          line that belongs to no record (a variable default, a module input, a provider version, a helper the index
 *          could not attribute). T2 report section 5 lists those cases.
 *
 * Returns `{ records, touched, unattributed }`. `unattributed` is the list of changed ranges no record claims, so the
 * caller can name them instead of reporting a false "it was already there".
 */
export function markChanged(records, changed = null) {
  if (!changed) return { records: records.map((r) => ({ ...r, changedInThisChange: null })), touched: 0, unattributed: [] };
  const claimed = {};
  for (const r of records) for (const s of spansOf(r)) (claimed[s.file] ||= []).push([s.startLine, s.endLine]);
  const unattributed = [];
  for (const [file, list] of Object.entries(changed)) {
    for (const [s, e] of list) if (!overlaps(s, e, claimed[file])) unattributed.push({ file, startLine: s, endLine: e });
  }
  const provable = unattributed.length === 0;
  let touched = 0;
  const out = records.map((r) => {
    const spans = spansOf(r);
    if (!spans.length) return { ...r, changedInThisChange: null };
    const hit = spans.some((s) => overlaps(s.startLine, s.endLine, rangesOf(changed, s.file)));
    if (hit) touched++;
    return { ...r, changedInThisChange: hit ? true : provable ? false : null };
  });
  return { records: out, touched, unattributed };
}

/**
 * The `locations` field of a check request, from forward index records.
 *
 * Every field the service does not read is dropped here rather than sent: `repo`, `commit`, `arn`, `arnReason`,
 * `account`, `region`, `workspace`, `constructPath` and `notes` say nothing about where to edit the code, and a record
 * is shown in a pull request comment. `callSites` becomes `ranges`, the name the service uses.
 *
 * A record with no code range keeps its `code`, so the service reports WHY a result has no location instead of showing
 * a result with no code behind it. A record with neither is dropped and counted, because the service refuses it.
 */
export function toCheckLocations(records, { max = MAX_LOCATIONS, maxRanges = MAX_RANGES } = {}) {
  const out = [];
  const dropped = [];
  for (const r of records) {
    if (!r.address && !r.logicalId) { dropped.push({ why: "no address and no logicalId: the service cannot join it", record: r.constructPath ?? null }); continue; }
    if (!hasRange(r) && !r.code) { dropped.push({ why: "no code range and no failure code", record: r.address ?? r.logicalId }); continue; }
    const rec = {
      codeType: r.codeType ?? null,
      address: r.address ?? null,
      logicalId: r.logicalId ?? null,
      stack: r.stack ?? null,
      resourceType: r.resourceType ?? null,
      file: hasRange(r) ? r.file : null,
      startLine: hasRange(r) ? r.startLine : null,
      endLine: hasRange(r) ? r.endLine ?? r.startLine : null,
      method: r.method ?? null,
      confidence: r.confidence ?? null,
      code: hasRange(r) ? r.code ?? null : r.code,
      reason: null,
      // Each call site carries its own file and lines, and the service checks each on its own, so one with no file or no
      // line is left out here: the service refuses the whole request for it.
      ranges: (r.callSites ?? [])
        .filter((c) => typeof c?.file === "string" && c.file !== "" && Number.isInteger(c.startLine) && c.startLine > 0)
        .slice(0, maxRanges)
        .map((c) => ({ file: c.file, startLine: c.startLine, endLine: c.endLine ?? c.startLine, label: c.label ?? null })),
      changedInThisChange: r.changedInThisChange ?? null,
    };
    // The service refuses a record with a line number and no file, so a half-filled OWN range is dropped whole. The
    // call sites are not part of it: a record with no own range (the module's directory is unknown) keeps them, because
    // the module call is then the only place a reader can still go.
    if (rec.file === null) { rec.startLine = null; rec.endLine = null; }
    out.push(rec);
  }
  // Over the cap, the records that name a line come first: a record with only a failure code says less.
  const ordered = out.length <= max ? out : [...out].sort((a, b) => (b.file ? 1 : 0) - (a.file ? 1 : 0));
  if (ordered.length > max) dropped.push({ why: `over the ${max} record limit of one request`, record: `${ordered.length - max} records` });
  return { locations: ordered.slice(0, max), dropped };
}
