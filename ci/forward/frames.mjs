// VENDORED from the Amazon-internal package SecurityHubCodeToCloud, forward/src/frames.mjs
// Source commit: 9c0540e479e7191e7a82721d9ebf669da1d06fd0
// Do not edit here. Change it there, run its tests, and copy the file again (ci/forward/README.md).
// Parse the frames of an `aws:cdk:creationStack` metadata entry.
//
// Measured on real assemblies (PL, 2026-12-16). The CDK CLI writes three frame forms:
//   1. "new DemoBucketStack (/abs/path/lib/demo-bucket-stack.ts:12:20)"  -> a real position
//   2. "/abs/path/file.ts:516: (/abs/path/file.ts:516:2)"                 -> a real position, odd label
//   3. "...new Bucket2 in aws-cdk-lib..."                                 -> framework frames, elided
//      "...node internals, ts-node, ts-node..."                           -> runtime frames, elided
//      "new Promise (:)"                                                  -> no position
// Form 3 carries no position. The CLI collapses runs of framework frames into one summary string,
// so the first frame that parses is already past the construct library.

import path from "node:path";

const POS = /\(([^()]+):(\d+):(\d+)\)\s*$/;

// One frame -> { label, file, line, column } or null when the frame has no position.
export function parseFrame(frame) {
  const m = POS.exec(String(frame));
  if (!m) return null;
  const file = m[1];
  // "(:)" and "(<anonymous>)" style frames have no file path.
  if (!file || file === "<anonymous>" || !file.includes("/")) return null;
  return {
    label: String(frame).slice(0, m.index).trim() || null,
    file,
    line: Number(m[2]),
    column: Number(m[3]),
  };
}

const RUNTIME_PREFIXES = ["node:", "internal/"];

// Frames we never report as the author's code: the construct library, the transpiler, the test
// runner and the Node runtime. These are the frames that made the 2026-11 CDK tracer point at
// library files.
export function isLibraryFrame(parsed) {
  if (!parsed) return true;
  const f = parsed.file;
  if (RUNTIME_PREFIXES.some((p) => f.startsWith(p))) return true;
  return f.includes("node_modules") || f.includes("/dist/");
}

// Is this file inside the repository we are indexing? A frame outside it is real but belongs to
// another checkout (a shared construct library vended as source, a sibling package), so a pull
// request check on this repository must not claim it.
export function inRepo(file, repoRoot) {
  if (!repoRoot) return true;
  const rel = path.relative(path.resolve(repoRoot), path.resolve(file));
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

// The author's frames, innermost first, with the library and runtime frames dropped.
// `repoRoot` keeps only the frames inside the repository under test.
export function userFrames(frames, { repoRoot = null } = {}) {
  const out = [];
  for (const f of frames || []) {
    const p = parseFrame(f);
    if (!p || isLibraryFrame(p)) continue;
    if (repoRoot && !inRepo(p.file, repoRoot)) continue;
    out.push(p);
  }
  return out;
}

// The declaration site is the innermost author frame. The frames behind it are the call chain that
// reached it: the helper, the stack constructor, the app entry point. The brief asks for both,
// because a change to the call site (a changed variable, a changed helper argument) changes the
// resource just as much as a change to the declaration.
export function declarationSite(frames, opts = {}) {
  const user = userFrames(frames, opts);
  if (!user.length) return null;
  return { site: user[0], callSites: user.slice(1) };
}

// Frames that were dropped, with the reason. Reported in `notes` so a miss is visible instead of
// looking like "this resource has no code".
export function droppedFrames(frames, { repoRoot = null } = {}) {
  const out = [];
  for (const f of frames || []) {
    const p = parseFrame(f);
    if (!p) { out.push({ frame: String(f), reason: "no source position in the frame" }); continue; }
    if (isLibraryFrame(p)) { out.push({ frame: String(f), reason: "library or runtime frame" }); continue; }
    if (repoRoot && !inRepo(p.file, repoRoot)) out.push({ frame: String(f), reason: `outside the repository root ${repoRoot}` });
  }
  return out;
}
