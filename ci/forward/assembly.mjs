// VENDORED from the Amazon-internal package SecurityHubCodeToCloud, forward/src/assembly.mjs
// Source commit: 9c0540e479e7191e7a82721d9ebf669da1d06fd0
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

export function readAssembly(dir) {
  const manifestPath = path.join(dir, "manifest.json");
  if (!fs.existsSync(manifestPath)) throw new Error(`no manifest.json in ${dir}: not a cloud assembly`);
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  const stacks = [];
  for (const [id, art] of Object.entries(manifest.artifacts || {})) {
    if (art.type !== "aws:cloudformation:stack") continue;
    stacks.push({
      artifactId: id,
      stackName: art.properties?.stackName ?? art.displayName ?? id,
      templateFile: art.properties?.templateFile ?? null,
      environment: art.environment ?? null,
      ...parseEnvironment(art.environment),
      metadata: readStackMetadata(dir, id, art),
      metadataSource: art.additionalMetadataFile ? "additionalMetadataFile" : art.metadata ? "manifest-inline" : "none",
    });
  }
  return { dir, version: manifest.version ?? null, stacks, tree: readTree(dir, manifest) };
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
export function readStackMetadata(dir, artifactId, artifact) {
  if (artifact.additionalMetadataFile) {
    const p = path.join(dir, artifact.additionalMetadataFile);
    if (fs.existsSync(p)) {
      const md = JSON.parse(fs.readFileSync(p, "utf8"));
      // The file is keyed by construct path at the top level on every assembly measured, but some
      // writers nest it under the artifact id. Accept both.
      return md[artifactId] && !Array.isArray(md[artifactId]) ? md[artifactId] : md;
    }
  }
  return artifact.metadata || {};
}

export function readTree(dir, manifest) {
  const art = Object.values(manifest.artifacts || {}).find((a) => a.type === "cdk:tree");
  const file = art?.properties?.file;
  if (!file) return null;
  const p = path.join(dir, file);
  if (!fs.existsSync(p)) return null;
  return JSON.parse(fs.readFileSync(p, "utf8"));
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
  const tpl = JSON.parse(fs.readFileSync(p, "utf8"));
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
