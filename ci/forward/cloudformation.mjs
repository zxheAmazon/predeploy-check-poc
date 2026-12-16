// VENDORED from the check service's source package, forward/src/cloudformation.mjs
// Source commit: 4265d21f3078ec45febd40dbf70e5fb239a4aba6
// Do not edit here. Change it there, run its tests, and copy the file again (ci/forward/README.md).
// CloudFormation and SAM template -> forward index records.
//
// For a hand written template the code IS the artifact, so the index needs no build step: it needs
// a parse that keeps positions. `JSON.parse` and a YAML loader both throw positions away, so this
// module scans the text.
//
// What a build step still adds, and this module does not do:
//   - `sam build` rewrites CodeUri and the template it emits is the one that deploys.
//   - `aws cloudformation package` rewrites every local path to an S3 URI.
//   - A macro or the SAM transform expands only inside the service. The expanded resources exist in
//     the processed template (`GetTemplate --template-stage Processed`, or a change set with
//     `IncludeNestedStacks`), and they have NO line in the customer's file. Those rows carry
//     `code: BLOCK_NOT_FOUND` with a note naming the transform, never a guessed line.

import fs from "node:fs";
import path from "node:path";
import { makeRecord, METHOD, CONFIDENCE, CODE, ARN_REASON } from "./model.mjs";
import { resolveArn } from "./cdk.mjs";

const lineOf = (src, i) => src.slice(0, i).split("\n").length;

// --- JSON ---------------------------------------------------------------------------------------

// Index of the matching close for the bracket at `open`, skipping strings.
function matchBracket(src, open) {
  const pairs = { "{": "}", "[": "]" };
  const close = pairs[src[open]];
  let depth = 0, inStr = false;
  for (let i = open; i < src.length; i++) {
    const c = src[i];
    if (inStr) { if (c === "\\") i++; else if (c === '"') inStr = false; continue; }
    if (c === '"') inStr = true;
    else if (c === src[open]) depth++;
    else if (c === close && --depth === 0) return i;
  }
  return src.length;
}

// Line range of each resource in a JSON template.
export function jsonResourceRanges(src) {
  const out = new Map();
  const resKey = /"Resources"\s*:\s*\{/.exec(src);
  if (!resKey) return out;
  const open = resKey.index + resKey[0].length - 1;
  const end = matchBracket(src, open);
  const body = src.slice(open + 1, end);
  const offset = open + 1;
  // Keys at depth 1 of the Resources object.
  let depth = 0, inStr = false;
  for (let i = 0; i < body.length; i++) {
    const c = body[i];
    if (inStr) { if (c === "\\") i++; else if (c === '"') inStr = false; continue; }
    if (c === '"' && depth === 0) {
      const keyEnd = body.indexOf('"', i + 1);
      const key = body.slice(i + 1, keyEnd);
      const colon = body.indexOf(":", keyEnd);
      const valueStart = body.slice(colon + 1).search(/\S/) + colon + 1;
      if (body[valueStart] === "{") {
        const valueEnd = matchBracket(body, valueStart);
        out.set(key, { startLine: lineOf(src, offset + i), endLine: lineOf(src, offset + valueEnd) });
        i = valueEnd;
        continue;
      }
      i = keyEnd;
      continue;
    }
    if (c === '"') inStr = true;
    else if (c === "{" || c === "[") depth++;
    else if (c === "}" || c === "]") depth--;
  }
  return out;
}

// --- YAML ---------------------------------------------------------------------------------------

// Line range of each resource in a YAML template, by indentation. A resource key is the first
// indentation level under `Resources:`; the block runs to the line before the next key at that
// level or shallower. Comment and blank lines inside a block stay in the block; trailing blank
// lines are trimmed off the end so the range does not reach into the next resource's comment.
export function yamlResourceRanges(src) {
  const out = new Map();
  const lines = src.split("\n");
  let inResources = false, keyIndent = null, current = null;
  // A blank line, and a comment written at the resource key's own indentation, belong to whatever
  // comes next, not to the block that happens to precede them. Without this trim a resource's range
  // reaches into the next resource's leading comment, and a pull request that edits that comment
  // would be reported as touching the wrong resource.
  const trailing = (e) => {
    const line = lines[e - 1];
    if (line === undefined) return false;
    if (line.trim() === "") return true;
    const indent = line.length - line.trimStart().length;
    return line.trim().startsWith("#") && keyIndent !== null && indent <= keyIndent;
  };
  const close = (endLine) => {
    if (!current) return;
    let e = endLine;
    while (e > current.startLine && trailing(e)) e--;
    out.set(current.key, { startLine: current.startLine, endLine: e });
    current = null;
  };
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    const trimmed = raw.trim();
    if (!inResources) {
      if (/^Resources\s*:/.test(raw)) inResources = true;
      continue;
    }
    if (trimmed === "" || trimmed.startsWith("#")) continue;
    const indent = raw.length - raw.trimStart().length;
    if (indent === 0) { close(i); break; } // a new top level section ends Resources
    if (keyIndent === null) keyIndent = indent;
    if (indent === keyIndent) {
      const m = /^([A-Za-z0-9._-]+)\s*:/.exec(trimmed);
      if (m) { close(i); current = { key: m[1], startLine: i + 1 }; }
    } else if (indent < keyIndent) { close(i); break; }
  }
  close(lines.length);
  return out;
}

// `src` is the text of the file when the caller has read it already, so the file is read once.
export function resourceRanges(file, src = fs.readFileSync(file, "utf8")) {
  return file.endsWith(".json") || src.trimStart().startsWith("{") ? jsonResourceRanges(src) : yamlResourceRanges(src);
}

// --- records -------------------------------------------------------------------------------------

export function indexTemplate(file, { repoRoot = null, repo = null, commit = null, stack = null, join = null, transforms = [] } = {}) {
  const src = fs.readFileSync(file, "utf8");
  const rel = repoRoot ? path.relative(path.resolve(repoRoot), path.resolve(file)) : file;
  let parsed = null;
  if (file.endsWith(".json") || src.trimStart().startsWith("{")) {
    // A malformed JSON template is one record that says so, never an exception that ends the whole index run.
    try { parsed = JSON.parse(src); }
    catch (e) {
      return [makeRecord({
        codeType: "cloudformation", repo, commit, file: null, stack,
        method: METHOD.CFN_TEMPLATE_BLOCK, confidence: CONFIDENCE.NO_RANGE, code: CODE.BLOCK_NOT_FOUND,
        notes: [`${rel} is not valid JSON, so no resource was located in it: ${String(e?.message ?? e)}`],
      })];
    }
  }
  const ranges = resourceRanges(file, src);
  const declared = parsed ? Object.keys(parsed.Resources || {}) : [...ranges.keys()];
  const transform = parsed ? parsed.Transform ?? null : yamlTransform(src);
  // Split once: the type of each YAML resource is read from the lines of its own range.
  const yamlLines = parsed ? null : src.split("\n");
  const records = [];

  for (const logicalId of declared) {
    const r = ranges.get(logicalId);
    const resourceType = parsed ? parsed.Resources?.[logicalId]?.Type ?? null : typeFromYaml(yamlLines, r);
    const arn = resolveArn(join, { logicalId, stack, resourceType });
    const notes = [];
    if (transform) notes.push(`template declares Transform ${JSON.stringify(transform)}: the deployed resource set is the processed template, which this index does not read`);
    for (const t of transforms) notes.push(t);
    if (resourceType === "AWS::CloudFormation::Stack") {
      notes.push("nested stack: its own resources are declared in another template, which this index does not follow");
    }
    records.push(makeRecord({
      codeType: isServerless(transform) ? "sam" : "cloudformation",
      repo, commit,
      file: r ? rel : null,
      startLine: r?.startLine ?? null,
      endLine: r?.endLine ?? null,
      logicalId,
      resourceType,
      stack,
      account: join?.account ?? null,
      region: join?.region ?? null,
      ...arn,
      method: METHOD.CFN_TEMPLATE_BLOCK,
      confidence: r ? CONFIDENCE.EXACT_MATCH : CONFIDENCE.NO_RANGE,
      code: r ? null : CODE.BLOCK_NOT_FOUND,
      notes,
    }));
  }
  return records;
}

// The top-level `Transform` of a YAML template: a name, a list of names, or null when the template declares none.
// A SAM template is normally YAML (`Transform: AWS::Serverless-2016-10-31`), so reading it from JSON alone made every
// YAML SAM template look like a complete CloudFormation template. Read as text, like the rest of the YAML path: the
// scalar form, the flow list (`[a, b]`) and the block list (`- a` lines) are the three forms a template uses.
export function yamlTransform(src) {
  const lines = src.split("\n");
  const i = lines.findIndex((l) => /^Transform\s*:/.test(l));
  if (i < 0) return null;
  const name = (s) => s.replace(/\s+#.*$/, "").trim().replace(/^['"]|['"]$/g, "");
  const inline = name(lines[i].replace(/^Transform\s*:/, ""));
  if (inline.startsWith("[")) {
    const items = inline.replace(/^\[|\]$/g, "").split(",").map(name).filter(Boolean);
    return items.length ? items : null;
  }
  if (inline) return inline;
  const items = [];
  for (const l of lines.slice(i + 1)) {
    if (!l.trim() || /^\s*#/.test(l)) continue;
    const m = /^\s*-\s+(.*)$/.exec(l);
    if (!m) break;
    items.push(name(m[1]));
  }
  return items.length ? items : null;
}

// SAM is the AWS::Serverless transform. Another transform (AWS::Include, a macro) also changes the deployed resource
// set, and the note on the record says so, but the template is not a SAM template.
const isServerless = (transform) => [].concat(transform ?? []).some((t) => typeof t === "string" && /^AWS::Serverless-/.test(t));

// The Type of one YAML resource, read from the lines of its range. The caller passes the range it already has: a
// second scan of the whole template for each resource made the index quadratic in the number of resources.
function typeFromYaml(lines, r) {
  if (!r) return null;
  // The range starts on the line after the resource key. The shallowest content line in it is the property level, and
  // only a `Type:` at that level is the resource's own. A nested property named Type (an SSM parameter's
  // `Type: String`) sits deeper and can come first, because YAML does not order keys.
  const body = lines.slice(r.startLine, r.endLine).filter((l) => l.trim() && !/^\s*#/.test(l));
  if (!body.length) return null;
  const indent = Math.min(...body.map((l) => /^ */.exec(l)[0].length));
  for (const line of body) {
    if (/^ */.exec(line)[0].length !== indent) continue;
    const m = /^\s*['"]?Type['"]?\s*:\s*['"]?([A-Za-z0-9:]+)['"]?/.exec(line);
    if (m) return m[1];
  }
  return null;
}

export { ARN_REASON };
