// VENDORED from the check service's source package, forward/src/assembly.mjs
// Source commit: 4265d21f3078ec45febd40dbf70e5fb239a4aba6
// Do not edit here. Change it there, run its tests, and copy the file again (ci/forward/README.md).
// Read a CDK cloud assembly (`cdk.out`) without importing aws-cdk-lib, so the index runs anywhere.
//
// Field names below are PL, read from real assemblies on 2026-12-16:
//   manifest.json          version 48.0.0, 53.0.0, 54.0.0, 55.0.0
//   artifacts[id].type     "aws:cloudformation:stack" | "cdk:tree" | "cdk:asset-manifest"
//                          | "cdk:feature-flag-report"
//   artifacts[id].properties.templateFile, .stackName
//   artifacts[id].environment             "aws://<account>/<region>"
//   artifacts[id].additionalMetadataFile  "<Stack>.metadata.json"   <- manifest 54 and 55 put the
//                          construct metadata in this separate file, NOT inline under .metadata.
//                          The 2026-11 locator docs missed this; an inline-only reader sees zero
//                          metadata on every current assembly.
//   artifacts[id].metadata                inline form, older assemblies
//   tree.json              { version: "tree-0.1", tree: { id, path, constructInfo{fqn,version},
//                            attributes, children } }
//   leaf attributes        "aws:cdk:cloudformation:type", "aws:cdk:cloudformation:logicalId",
//                          "aws:cdk:cloudformation:props"
// The logicalId attribute in tree.json is the join from a template resource to a construct path
// with no template parse at all.

import fs from "node:fs";
import path from "node:path";

// JSON.parse of a file, with an error that names the file and says what it was, so one corrupt file of an assembly is
// reported for that assembly and not as a bare parser message.
function readJson(p, what) {
  try { return JSON.parse(fs.readFileSync(p, "utf8")); }
  catch (e) { throw new Error(`could not read ${what} ${p}: ${String(e?.message ?? e)}`); }
}

export function readAssembly(dir) {
  const manifestPath = path.join(dir, "manifest.json");
  if (!fs.existsSync(manifestPath)) throw new Error(`no manifest.json in ${dir}: not a cloud assembly`);
  const manifest = readJson(manifestPath, "the manifest");
  const stacks = [];
  for (const [id, art] of Object.entries(manifest.artifacts || {})) {
    if (art.type !== "aws:cloudformation:stack") continue;
    const md = readStackMetadata(dir, id, art);
    stacks.push({
      artifactId: id,
      stackName: art.properties?.stackName ?? art.displayName ?? id,
      templateFile: art.properties?.templateFile ?? null,
      environment: art.environment ?? null,
      ...parseEnvironment(art.environment),
      metadata: md.metadata,
      // What was READ, not which field the manifest has: a named file that is missing or corrupt is not "additionalMetadataFile".
      metadataSource: md.source,
      metadataError: md.error,
    });
  }
  // The tree is one of three sources of the logical id join, so an unreadable tree is reported and the other two still run.
  let tree = null;
  let treeError = null;
  try { tree = readTree(dir, manifest); } catch (e) { treeError = String(e?.message ?? e); }
  return { dir, version: manifest.version ?? null, stacks, tree, treeError };
}

// "aws://123456789012/us-east-1" -> { account, region }. An unresolved environment
// ("aws://unknown-account/unknown-region") gives nulls, which is correct: a synth with no account
// context does not know where the stack will land, and the index must not invent one.
export function parseEnvironment(environment) {
  const m = /^aws:\/\/([^/]+)\/(.+)$/.exec(String(environment || ""));
  if (!m) return { account: null, region: null };
  const account = /^\d{12}$/.test(m[1]) ? m[1] : null;
  const region = m[2].startsWith("unknown") ? null : m[2];
  return { account, region };
}

// Construct path -> metadata entries, from whichever of the two places this CDK version uses.
// Returns { metadata, source, error }. `source` says what was actually read:
//   "additionalMetadataFile"             the named file was read
//   "additionalMetadataFile-unreadable"  the manifest names a file that is missing or corrupt; `error` says which, and
//                                        the inline metadata, if any, is used instead
//   "manifest-inline"                    the older inline form
//   "none"                               the manifest names no metadata at all (a synth without CDK_DEBUG)
export function readStackMetadata(dir, artifactId, artifact) {
  if (artifact.additionalMetadataFile) {
    const p = path.join(dir, artifact.additionalMetadataFile);
    const inline = artifact.metadata || {};
    if (!fs.existsSync(p)) {
      return { metadata: inline, source: "additionalMetadataFile-unreadable", error: `the manifest names ${artifact.additionalMetadataFile}, which is not in the assembly` };
    }
    let md;
    try { md = JSON.parse(fs.readFileSync(p, "utf8")); }
    catch (e) { return { metadata: inline, source: "additionalMetadataFile-unreadable", error: `${artifact.additionalMetadataFile} is not valid JSON: ${String(e?.message ?? e)}` }; }
    // The file is keyed by construct path at the top level on every assembly measured, but some
    // writers nest it under the artifact id. Accept both.
    return { metadata: md[artifactId] && !Array.isArray(md[artifactId]) ? md[artifactId] : md, source: "additionalMetadataFile", error: null };
  }
  if (artifact.metadata) return { metadata: artifact.metadata, source: "manifest-inline", error: null };
  return { metadata: {}, source: "none", error: null };
}

export function readTree(dir, manifest) {
  const art = Object.values(manifest.artifacts || {}).find((a) => a.type === "cdk:tree");
  const file = art?.properties?.file;
  if (!file) return null;
  const p = path.join(dir, file);
  if (!fs.existsSync(p)) return null;
  return readJson(p, "the construct tree");
}

// Every node of a tree that declares a CloudFormation resource, keyed by construct path.
export function treeResources(tree) {
  const out = new Map();
  if (!tree?.tree) return out;
  const walk = (node) => {
    const type = node.attributes?.["aws:cdk:cloudformation:type"];
    if (type) {
      out.set(node.path, {
        constructPath: node.path,
        resourceType: type,
        logicalId: node.attributes["aws:cdk:cloudformation:logicalId"] ?? null,
        fqn: node.constructInfo?.fqn ?? null,
      });
    }
    for (const c of Object.values(node.children || {})) walk(c);
  };
  walk(tree.tree);
  return out;
}

// The stack's template resources, as logical id -> type. Used when the tree is absent, and as the
// coverage denominator: a resource the template declares but the index cannot place is a miss.
export function templateResources(dir, stack) {
  if (!stack.templateFile) return new Map();
  const p = path.join(dir, stack.templateFile);
  if (!fs.existsSync(p)) return new Map();
  const tpl = readJson(p, "the stack template");
  const out = new Map();
  for (const [logicalId, res] of Object.entries(tpl.Resources || {})) {
    out.set(logicalId, {
      logicalId,
      resourceType: res.Type ?? null,
      cdkPath: res.Metadata?.["aws:cdk:path"] ?? null,
    });
  }
  return out;
}

// Pull the creationStack frames out of a construct path's metadata entries.
export function creationStackFor(metadata, constructPath) {
  const entries = metadata?.[constructPath] || metadata?.[`/${constructPath}`] || [];
  for (const e of entries) if (e.type === "aws:cdk:creationStack") return e.data || [];
  return null;
}

// The logical id the CDK recorded for a construct path, which survives overrideLogicalId.
export function logicalIdFor(metadata, constructPath) {
  const entries = metadata?.[constructPath] || metadata?.[`/${constructPath}`] || [];
  for (const e of entries) if (e.type === "aws:cdk:logicalId") return e.data ?? null;
  return null;
}
