// VENDORED from the check service's source package, forward/src/hcl.mjs
// Source commit: 4265d21f3078ec45febd40dbf70e5fb239a4aba6
// Do not edit here. Change it there, run its tests, and copy the file again (ci/forward/README.md).
// A position-keeping block index for Terraform HCL.
//
// Why this exists: `terraform show -json` has NO source positions. Measured on the real plan in
// `evidence/2026-11-18/tf/plan.json` (format_version 1.2, terraform 1.9.8): zero occurrences of
// "line", "start_line", "end_line", "range" or "source_pos"; the three "filename" hits are the
// aws_lambda_function `filename` attribute, not a position. So the line range must come from a
// parse of the .tf files.
//
// The existing reverse tracer `remediate/src/trace-tf.mjs` has `locateBlock`, which this builds on
// but does not reuse directly, because it reads one directory (not nested), returns the FIRST match
// per file only, and finds `resource` blocks only. The forward index needs every block kind
// (resource, data, module, variable, locals, output) and every occurrence, so a duplicate block is
// reported as ambiguous instead of silently resolved to the first hit.

import fs from "node:fs";
import path from "node:path";

const SKIP_DIRS = new Set([".git", "node_modules", ".terraform", "dist", "build"]);

// The .tf files under dir, in name order (directory order differs between machines). With `recursive: false` only
// the files of dir itself: that is one Terraform module.
export function findTfFiles(dir, out = [], { recursive = true } = {}) {
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  for (const e of entries) {
    if (SKIP_DIRS.has(e.name)) continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) { if (recursive) findTfFiles(p, out, { recursive }); }
    else if (e.name.endsWith(".tf")) out.push(p);
  }
  return out;
}

// End index of a heredoc opened at `at`, or -1. A heredoc body can hold braces and quotes (policy
// JSON always does), so it is skipped whole.
export function heredocEnd(src, at) {
  const m = /^<<-?([A-Za-z_][A-Za-z0-9_-]*)[ \t]*\r?\n/.exec(src.slice(at, at + 200));
  if (!m) return -1;
  const end = new RegExp(`^[ \\t]*${m[1]}[ \\t]*\\r?$`, "m");
  const body = at + m[0].length;
  const e = end.exec(src.slice(body));
  if (!e) return src.length;
  return body + e.index + e[0].length - 1;
}

// Index of the `}` closing the `{` at `open`. Braces in strings, comments and heredocs do not count.
export function closingBrace(src, open) {
  let depth = 0, inStr = false;
  for (let i = open; i < src.length; i++) {
    const c = src[i];
    if (inStr) { if (c === "\\") i++; else if (c === '"') inStr = false; continue; }
    if (c === '"') inStr = true;
    else if (c === "#" || (c === "/" && src[i + 1] === "/")) { const nl = src.indexOf("\n", i); i = nl < 0 ? src.length : nl - 1; }
    else if (c === "/" && src[i + 1] === "*") { const e = src.indexOf("*/", i + 2); i = e < 0 ? src.length : e + 1; }
    else if (c === "<" && src[i + 1] === "<") { const h = heredocEnd(src, i); if (h > i) i = h; }
    else if (c === "{") depth++;
    else if (c === "}" && --depth === 0) return i;
  }
  return src.length;
}

// Top level blocks of one file, with 1-based inclusive line ranges.
// kind is the first word: resource, data, module, variable, locals, output, provider, terraform.
// labels are the quoted strings after it.
const BLOCK = /^[ \t]*([a-z_]+)((?:[ \t]+"(?:[^"\\]|\\.)*")*)[ \t]*\{/gm;

export function parseBlocks(file, src) {
  const blocks = [];
  const lineOf = (k) => src.slice(0, k).split("\n").length;
  BLOCK.lastIndex = 0;
  let m;
  while ((m = BLOCK.exec(src))) {
    const openBrace = m.index + m[0].length - 1;
    const close = closingBrace(src, openBrace);
    const labels = [...m[2].matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((x) => x[1]);
    blocks.push({
      file,
      kind: m[1],
      labels,
      startIndex: m.index,
      endIndex: close,
      startLine: lineOf(m.index + m[0].indexOf(m[1])),
      endLine: lineOf(close),
    });
    // Resume after the block's closing brace. This is what keeps a nested block (`rule {`,
    // `required_providers {`) out of the result: the regex allows leading whitespace, so without
    // the jump every nested block would be reported as a top level one.
    BLOCK.lastIndex = close;
  }
  return blocks;
}

// Every block of the .tf files of ONE module directory, plus an index by kind and labels. A Terraform module is the
// files of one directory; a sub-directory is another module, reached through `moduleDir`. Reading sub-directories
// here put a child module's blocks under its parent: a resource name used in both looked ambiguous, and a
// `module "x"` call could be taken from the wrong directory.
export function indexDirectory(dir) {
  const blocks = [];
  for (const f of findTfFiles(dir, [], { recursive: false })) {
    blocks.push(...parseBlocks(f, fs.readFileSync(f, "utf8")));
  }
  const byKey = new Map();
  for (const b of blocks) {
    const key = [b.kind, ...b.labels].join(".");
    if (!byKey.has(key)) byKey.set(key, []);
    byKey.get(key).push(b);
  }
  return { dir, blocks, byKey };
}

// All blocks declaring `resource "<type>" "<name>"`. Several hits means the configuration is
// invalid Terraform or the directory holds two root modules; either way the caller must see both.
export function resourceBlocks(index, type, name) {
  return index.byKey.get(`resource.${type}.${name}`) || [];
}

export function moduleBlock(index, name) {
  return (index.byKey.get(`module.${name}`) || [])[0] ?? null;
}

// A child module address -> its source directory, from .terraform/modules/modules.json, which
// `terraform init` writes. Without init there is no mapping and the record says so.
export function moduleDir(rootDir, moduleAddress) {
  if (!moduleAddress) return rootDir;
  const key = moduleAddress.replace(/\[[^\]]*\]/g, "").split(".").filter((_, i) => i % 2 === 1).join(".");
  const p = path.join(rootDir, ".terraform/modules/modules.json");
  if (!fs.existsSync(p)) return null;
  try {
    const m = JSON.parse(fs.readFileSync(p, "utf8"));
    const hit = (m.Modules || []).find((x) => x.Key === key);
    return hit ? path.resolve(rootDir, hit.Dir) : null;
  } catch { return null; }
}
