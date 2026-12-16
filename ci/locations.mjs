// Where the code is: the index this job builds from the artifact it already has, and sends with the check request.
//
// The service names a resource and a control. It cannot name a file and a line, because it never sees the repository.
// This job can: the plan, the cloud assembly or the template is right here, next to the code it came from. So the job
// builds the index and sends ONLY the location records. No file text leaves the repository.
//
// It also answers "did THIS pull request touch those lines, or was the code already like this?", from the diff of the
// pull request. When it cannot prove either, the answer is null and the comment says so.
//
// The scanner itself is vendored in ci/forward/ (see ci/forward/README.md). Only the glue is here.
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { indexPlan } from "./forward/terraform.mjs";
import { indexAssembly, inferRepoRoot } from "./forward/cdk.mjs";
import { indexTemplate } from "./forward/cloudformation.mjs";
import { markChanged, toCheckLocations } from "./forward/wire.mjs";

/**
 * `git diff --unified=0` output -> { file: [[start, end], ...] }, in the lines of the new file.
 *
 * A hunk that adds or replaces lines claims those lines. A pure deletion (`+N,0`) adds no line, but it is still a
 * change: removing `deletion_protection.enabled` or a `Tags` block is how a resource starts to fail a control. Such a
 * hunk sits between new lines N and N+1, so it claims both, and the resource on either side reads as changed. Claiming
 * nothing would mark that resource "not changed here", which tells the reader the failure was already there.
 */
export function parseChanged(text) {
  const out = {};
  let file = null;
  for (const line of String(text).split("\n")) {
    let m = /^\+\+\+ b\/(.+)$/.exec(line);
    if (m) { file = m[1]; continue; }
    m = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (m && file) {
      const start = Number(m[1]);
      const count = m[2] === undefined ? 1 : Number(m[2]);
      (out[file] ||= []).push(count > 0 ? [start, start + count - 1] : [Math.max(start, 1), start + 1]);
    }
  }
  return out;
}

const git = (args, cwd, run) => run("git", args, { cwd, stdio: ["ignore", "pipe", "ignore"], encoding: "utf8", maxBuffer: 32 * 1024 * 1024 });

/**
 * The changed line ranges of this change, or null when they cannot be read. Null is not "nothing changed": every
 * record then carries `changedInThisChange: null`, so a reader never sees "the code was already like this" from a diff
 * that was never read.
 *
 *   In a workflow run  CHECK_BASE and CHECK_HEAD are the pull request's base and head commits, so the range is exactly
 *                      what the pull request adds (`git diff --unified=0 base...head`).
 *   On a machine       no base is given, so the diff is against the merge base with the upstream branch, and the
 *                      working tree is included: a developer checks code that is not committed yet.
 */
export function changedRanges({ root = ".", env = process.env, run = execFileSync } = {}) {
  const sha = /^[0-9a-f]{7,40}$/;
  try {
    const base = String(env.CHECK_BASE ?? "").trim();
    const head = String(env.CHECK_HEAD ?? env.GITHUB_SHA ?? "").trim();
    if (sha.test(base) && sha.test(head)) {
      return { changed: parseChanged(git(["diff", "--unified=0", `${base}...${head}`], root, run)), how: `git diff --unified=0 ${base.slice(0, 7)}...${head.slice(0, 7)}` };
    }
    const upstream = String(env.CHECK_UPSTREAM ?? "origin/main").trim();
    if (!/^[\w./-]{1,200}$/.test(upstream) || upstream.split("/").includes("..")) return { changed: null, how: null, why: "CHECK_UPSTREAM is not a branch name" };
    const mergeBase = git(["merge-base", "HEAD", upstream], root, run).trim();
    if (!sha.test(mergeBase)) return { changed: null, how: null, why: `no merge base with ${upstream}` };
    // No ".." range and no second commit: this compares the working tree with the merge base, so uncommitted edits count.
    return { changed: parseChanged(git(["diff", "--unified=0", mergeBase], root, run)), how: `git diff --unified=0 ${mergeBase.slice(0, 7)} (the working tree)` };
  } catch (e) {
    return { changed: null, how: null, why: String(e?.message ?? e).split("\n")[0].slice(0, 200) };
  }
}

/** Where the synthesized template of a CDK target is. Exactly one, as readCdkTemplate requires. */
const assemblyDir = (root, target) => path.join(root, target, "cdk.out");

/**
 * The index for one flavor, as `{ locations, dropped, note }`.
 *
 * `note` is what the comment says about the index: how the diff was read, and every record that could not be sent.
 * A flavor that produced no index returns `locations: []`, and the check then runs exactly as it did before: the
 * service attaches nothing and prints nothing about code.
 */
export function buildLocations(flavor, { root = ".", target, plan = null, templateFile = null, env = process.env, run = execFileSync } = {}) {
  const notes = [];
  let records;
  try {
    if (flavor === "terraform") {
      if (!plan) return { locations: [], dropped: [], note: "no plan was read, so no code location was built" };
      // repoRoot is the repository, not infra/terraform: a link to a file of the pull request needs the path from the
      // repository root.
      records = indexPlan(plan, { dir: path.join(root, target), repoRoot: path.resolve(root) });
    } else if (flavor === "cdk") {
      const asm = assemblyDir(root, target);
      if (!fs.existsSync(asm)) return { locations: [], dropped: [], note: `no cloud assembly in ${path.join(target, "cdk.out")}, so no code location was built` };
      // A frame holds the absolute path of the machine the synth ran on. Here that is this checkout, so the git root is
      // the right root; `inferRepoRoot` is the fallback for an assembly that travelled in as an artifact.
      records = indexAssembly(asm, { repoRoot: gitRoot(root, run) ?? inferRepoRoot(asm) ?? path.resolve(root) });
    } else if (flavor === "cloudformation") {
      records = indexTemplate(path.resolve(root, templateFile ?? target), { repoRoot: path.resolve(root) });
    } else {
      return { locations: [], dropped: [], note: `no code index for ${String(flavor)}` };
    }
  } catch (e) {
    // The index is an addition to the check, never a reason for it not to run.
    return { locations: [], dropped: [], note: `the code index could not be built: ${String(e?.message ?? e).slice(0, 200)}` };
  }

  const d = changedRanges({ root, env, run });
  if (d.changed) notes.push(`changed lines read with ${d.how}`);
  else notes.push(`the changed lines of this change could not be read${d.why ? ` (${d.why})` : ""}, so no result says whether this change introduced it`);
  const marked = markChanged(records, d.changed);
  if (marked.unattributed.length) {
    notes.push(`${marked.unattributed.length} changed line ranges belong to no resource (${marked.unattributed.slice(0, 3).map((u) => `${u.file}:${u.startLine}`).join(", ")}), so a resource this change did not touch directly is reported as undecided and not as unchanged`);
  }
  const { locations, dropped } = toCheckLocations(marked.records);
  for (const x of dropped) notes.push(`a record was not sent: ${x.why}${x.record ? ` (${x.record})` : ""}`);
  const placed = locations.filter((l) => l.file).length;
  notes.unshift(`${placed} of ${locations.length} resources have a file and a line`);
  return { locations, dropped, note: notes.join("; ") };
}

function gitRoot(root, run) {
  try { return git(["rev-parse", "--show-toplevel"], root, run).trim() || null; } catch { return null; }
}
