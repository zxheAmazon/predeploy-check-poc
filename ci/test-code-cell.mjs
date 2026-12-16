// Where the code is, in the pull request comment and in the annotations. Run: node --test ci/test-code-cell.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { annotation, codeCell, placeOf, problemTable, summarize, resultMarkdown } from "./lib.mjs";
import { targetsMarkdown } from "./targets.mjs";

const ENV = { GITHUB_SERVER_URL: "https://github.com", GITHUB_REPOSITORY: "acme/shop", CHECK_COMMIT: "0123456789abcdef0123456789abcdef01234567" };
const problem = (location, extra = {}) => ({ kind: "CONTROL_FAILED", control: "S3.8", severity: "HIGH", resource: "aws_s3_bucket.b", detail: "public access block is off", help: null, location, changed: null, ...extra });
const AT = { file: "deploy/storage/main.tf", startLine: 17, endLine: 19, method: "tf-plan-to-hcl", confidence: 0.9 };

test("the Code cell links the file and the lines at the pull request's own commit", () => {
  assert.equal(codeCell(problem(AT), ENV), "[`deploy/storage/main.tf:17-19`](https://github.com/acme/shop/blob/0123456789abcdef0123456789abcdef01234567/deploy/storage/main.tf#L17-L19)");
  assert.equal(codeCell(problem({ ...AT, endLine: 17 }), ENV), "[`deploy/storage/main.tf:17`](https://github.com/acme/shop/blob/0123456789abcdef0123456789abcdef01234567/deploy/storage/main.tf#L17)");
  assert.match(codeCell(problem(AT, { changed: true }), ENV), /\(changed here\)$/);
  assert.doesNotMatch(codeCell(problem(AT, { changed: false }), ENV), /changed here/);
});

test("with no known repository or commit the Code cell is text and no link is built", () => {
  assert.equal(codeCell(problem(AT), {}), "`deploy/storage/main.tf:17-19`");
  assert.equal(codeCell(problem(AT), { ...ENV, CHECK_COMMIT: "main" }), "`deploy/storage/main.tf:17-19`");
  assert.equal(codeCell(problem(AT), { ...ENV, GITHUB_REPOSITORY: "acme/shop/../x" }), "`deploy/storage/main.tf:17-19`");
  assert.equal(codeCell(problem(AT), { ...ENV, GITHUB_SERVER_URL: "https://example.test" }), "`deploy/storage/main.tf:17-19`");
});

test("a path that is not a plain relative path is not printed", () => {
  for (const file of ["/etc/passwd", "../outside/main.tf", "a/../../b.tf", "x`y.tf", "a|b.tf", "a\nb.tf", "main.tf](https://example.test)", "", "a".repeat(401)]) {
    assert.equal(placeOf(problem({ ...AT, file })), null, JSON.stringify(file));
    assert.equal(codeCell(problem({ ...AT, file }), ENV), "-", JSON.stringify(file));
  }
  for (const startLine of [0, -1, 1.5, "17", null]) assert.equal(placeOf(problem({ ...AT, startLine })), null, String(startLine));
  assert.equal(placeOf(problem(null)), null);
  // An end line before the start line is not trusted: the place is the start line alone.
  assert.deepEqual(placeOf(problem({ ...AT, endLine: 3 })), { file: AT.file, startLine: 17, endLine: 17 });
});

test("an annotation is attached to the file and the lines, and no value can end the command", () => {
  assert.equal(annotation("warning", problem(AT)), "::warning file=deploy/storage/main.tf,line=17,endLine=19,title=S3.8 on aws_s3_bucket.b::public access block is off");
  assert.equal(annotation("error", problem(AT), { account: "111122223333" }), "::error file=deploy/storage/main.tf,line=17,endLine=19,title=S3.8 on aws_s3_bucket.b (account 111122223333)::public access block is off");
  // No location: the annotation is the one this client always printed.
  assert.equal(annotation("warning", problem(null)), "::warning title=S3.8 on aws_s3_bucket.b::public access block is off");
  const hostile = annotation("warning", problem(AT, { resource: "x,file=y::z", detail: "one\n::error::two\r%" }));
  assert.equal(hostile, "::warning file=deploy/storage/main.tf,line=17,endLine=19,title=S3.8 on x%2Cfile=y%3A%3Az::one%0A::error::two%0D%25");
  assert.equal(hostile.split("\n").length, 1);
  assert.match(annotation("notice", problem(AT)), /^::warning /, "an unknown level is a warning");
});

test("the problem table has a Code column only when a problem has a usable location", () => {
  const without = problemTable([problem(null)], ENV);
  assert.deepEqual(without.slice(0, 2), ["| Control | Severity | Resource | Why it failed | How to fix |", "|---|---|---|---|---|"]);
  assert.equal(without[2], "| S3.8 | HIGH | `aws_s3_bucket.b` | public access block is off | - |");
  const mixed = problemTable([problem(AT), problem(null, { control: "S3.9" })], ENV);
  assert.deepEqual(mixed.slice(0, 2), ["| Control | Severity | Resource | Code | Why it failed | How to fix |", "|---|---|---|---|---|---|"]);
  assert.match(mixed[2], /^\| S3\.8 \| HIGH \| `aws_s3_bucket\.b` \| \[`deploy\/storage\/main\.tf:17-19`\]\(https:\/\/github\.com\/acme\/shop\/blob\/[0-9a-f]{40}\/deploy\/storage\/main\.tf#L17-L19\) \| public access block is off \| - \|$/);
  assert.equal(mixed[3], "| S3.9 | HIGH | `aws_s3_bucket.b` | - | public access block is off | - |");
});

test("a decision with locations reaches both comments through summarize", () => {
  const decision = {
    decisionId: "abcdef0123456789", evaluatedAction: "DENY", enforcementAction: "ALLOW",
    controls: { results: [], policySource: "securityhub:BatchGetSecurityControls" },
    reasons: [{ kind: "CONTROL_FAILED", controlId: "S3.8", severity: "HIGH", resource: "aws_s3_bucket.b", detail: "off", location: AT, changedInThisChange: true }],
    target: { resources: 2 },
  };
  const s = summarize(decision);
  assert.deepEqual([s.problems[0].location, s.problems[0].changed], [AT, true]);
  const F = { key: "terraform", name: "Terraform", defaultPath: "infra/terraform", autoFix: false };
  assert.match(resultMarkdown(F, s, "deploy/storage"), /\| Code \|[\s\S]*`deploy\/storage\/main\.tf:17-19`/);
  const by = targetsMarkdown(F, { rows: [{ account: "111122223333", status: "CHECKED", summary: s, decision }] }, "deploy/storage");
  assert.match(by, /\| Code \|[\s\S]*`deploy\/storage\/main\.tf:17-19`/);
  // A decision from a service that sends no location gives the comment this client always wrote.
  const old = summarize({ ...decision, reasons: [{ ...decision.reasons[0], location: undefined, changedInThisChange: undefined }] });
  assert.doesNotMatch(resultMarkdown(F, old, "deploy/storage"), /\| Code \|/);
});

test("a failed control with no reason still gets a message, so its annotation is not dropped", () => {
  // IoTSiteWise.1 (no tags) comes back from the service with an empty reason. GitHub drops `::error ...::` with no
  // message, so the asset model got no annotation on the changed file in pull request 24.
  for (const detail of ["", "  ", undefined, null]) {
    const s = summarize({ evaluatedAction: "DENY", decisionId: "x", reasons: [{ kind: "CONTROL_FAILED", controlId: "IoTSiteWise.1", severity: "LOW", resource: "PumpAssetModel", detail, location: AT }] });
    assert.equal(s.problems[0].detail, "IoTSiteWise.1 failed. The service gave no reason.", String(detail));
    assert.match(annotation("error", s.problems[0]), /::IoTSiteWise\.1 failed\. The service gave no reason\.$/);
  }
});
