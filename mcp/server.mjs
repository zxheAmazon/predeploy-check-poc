#!/usr/bin/env node
// An MCP server with one tool, `predeploy_check`, so a coding assistant can check an infrastructure change while the
// developer writes it: before a commit, and long before a pull request.
//
// The tool runs ci/local-check.mjs in the workspace and returns its text. That script sends the change to the same
// check service the pull request uses, with the developer's own AWS credentials, and the answer is advice.
//
// Transport: stdio, one JSON-RPC 2.0 message per line (the MCP stdio transport). No network listener. No dependency.
// Register it in the assistant's MCP settings, with the workspace as the working directory:
//   { "command": "node", "args": ["/path/to/predeploy-check-poc/mcp/server.mjs"] }
// Optional environment: PREDEPLOY_PROFILES (comma-separated AWS CLI profiles, one per target account) and
// PREDEPLOY_REGION. The tool's own arguments take precedence.
import path from "node:path";
import readline from "node:readline";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const LOCAL_CHECK = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "ci", "local-check.mjs");
const FLAVORS = ["terraform", "cdk", "cloudformation"];

export const TOOL = {
  name: "predeploy_check",
  description: "Check an infrastructure-as-code change (Terraform, CDK or CloudFormation) against the security controls the target AWS account has enabled in Security Hub, before a commit or a pull request. Returns one row per target account with the failed controls, the resource and a link to the fix guidance. The result is advice: nothing is deployed and nothing is blocked. Call it after you edit infrastructure code, and fix what it reports before you propose the change.",
  inputSchema: {
    type: "object",
    properties: {
      flavor: { type: "string", enum: FLAVORS, description: "The infrastructure-as-code flavor of the change." },
      path: { type: "string", description: "What to check, relative to the workspace root: the directory for terraform and cdk, the template file for cloudformation." },
      profiles: { type: "array", items: { type: "string" }, description: "AWS CLI profiles to sign in with, one per target account. Leave out to use the default credentials." },
    },
    required: ["flavor", "path"],
    additionalProperties: false,
  },
};

/** The arguments of ci/local-check.mjs for one tool call. Throws on an argument that is not allowed. */
export function checkArgs(a, env = process.env) {
  if (!a || typeof a !== "object" || Array.isArray(a)) throw new Error("the arguments must be an object");
  if (!FLAVORS.includes(a.flavor)) throw new Error(`flavor must be one of ${FLAVORS.join(", ")}`);
  if (typeof a.path !== "string" || !a.path || a.path.startsWith("-") || path.isAbsolute(a.path) || a.path.split(/[\\/]/).includes("..")) throw new Error("path must be relative to the workspace root, with no ..");
  const profiles = a.profiles ?? (env.PREDEPLOY_PROFILES ? env.PREDEPLOY_PROFILES.split(",").map((s) => s.trim()).filter(Boolean) : []);
  if (!Array.isArray(profiles) || profiles.length > 20 || profiles.some((p) => typeof p !== "string" || !/^[A-Za-z0-9_.@+=:,/][A-Za-z0-9_.@+=:,/-]{0,127}$/.test(p))) throw new Error("profiles must be a list of profile names");
  const region = env.PREDEPLOY_REGION;
  return [a.flavor, a.path, ...profiles.flatMap((p) => ["--profile", p]), ...(region ? ["--region", region] : [])];
}

const text = (t, isError = false) => ({ content: [{ type: "text", text: t }], isError });

/** One JSON-RPC message in, one answer out (or null for a notification). `run` runs the check; a test replaces it. */
export function handle(msg, run = (args) => spawnSync(process.execPath, [LOCAL_CHECK, ...args], { encoding: "utf8", timeout: 240000, maxBuffer: 16 << 20 })) {
  const reply = (result) => ({ jsonrpc: "2.0", id: msg.id, result });
  const error = (code, message) => ({ jsonrpc: "2.0", id: msg.id ?? null, error: { code, message } });
  if (!msg || msg.jsonrpc !== "2.0" || typeof msg.method !== "string") return error(-32600, "not a JSON-RPC 2.0 request");
  if (msg.id === undefined) return null; // a notification, such as notifications/initialized
  if (msg.method === "initialize") return reply({ protocolVersion: typeof msg.params?.protocolVersion === "string" ? msg.params.protocolVersion : "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "predeploy-check", version: "0.1.0" } });
  if (msg.method === "ping") return reply({});
  if (msg.method === "tools/list") return reply({ tools: [TOOL] });
  if (msg.method === "tools/call") {
    if (msg.params?.name !== TOOL.name) return error(-32602, `unknown tool ${String(msg.params?.name).slice(0, 60)}`);
    let args;
    try { args = checkArgs(msg.params.arguments); } catch (e) { return reply(text(e.message, true)); }
    const r = run(args);
    if (r.error) return reply(text(`The check could not start: ${String(r.error.message).slice(0, 200)}`, true));
    const out = `${r.stdout ?? ""}${r.stderr ? `\n${r.stderr}` : ""}`.trim();
    return reply(text(out || "The check gave no output.", r.status !== 0 || !r.stdout));
  }
  return error(-32601, `method ${msg.method.slice(0, 60)} is not supported`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const rl = readline.createInterface({ input: process.stdin });
  rl.on("line", (line) => {
    if (!line.trim()) return;
    let msg;
    try { msg = JSON.parse(line); } catch { process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } })}\n`); return; }
    const out = handle(msg);
    if (out) process.stdout.write(`${JSON.stringify(out)}\n`);
  });
}
