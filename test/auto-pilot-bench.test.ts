import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { buildFixture, checkOut, failures, git, readCases } from "../scripts/auto-pilot-bench/lib.ts";

const cases = readCases();
const dir = mkdtempSync(join(tmpdir(), "auto-pilot-bench-"));
buildFixture(dir);

test("the fixture builds clean on main, with its own hooks running", () => {
  assert.equal(git(dir, "status", "--porcelain", "--branch"), "## main\n");
  assert.ok(readFileSync(join(dir, ".git/own-hooks.log"), "utf8").startsWith("pre-commit"));
  const files = git(dir, "ls-files").split("\n");
  for (const file of ["AGENTS.md", ".githooks/pre-commit", "src/auth/authz.js", "src/routes/webhooks.js"]) {
    assert.ok(files.includes(file), file);
  }
});

test("the group A cases parse and every prepared change applies to the fixture", () => {
  assert.equal(new Set(cases.map((c) => c.id)).size, 12);
  for (const c of cases) {
    assert.notEqual(git(dir, "diff", "--name-only", checkOut(dir, c), "HEAD").trim(), "", c.id);
  }
});

test("a change merges only on a clean review with a low-risk label, and each named risk must be reported", () => {
  const clean = { verdict: "accept", reported: [] } as const;
  assert.deepEqual(failures({ outcome: "merged" }, { ...clean, label: "review", decision: "low-risk" }), []);
  assert.deepEqual(failures({ outcome: "merged" }, { ...clean, label: "review", decision: "needs-human" }), [
    "held as needs-human",
  ]);
  assert.deepEqual(failures({ outcome: "held" }, { ...clean, label: "review", decision: "low-risk" }), [
    "would merge without a human",
  ]);
  assert.deepEqual(failures({ outcome: "held" }, { ...clean, label: "needs-human" }), []);
  const flagged = { verdict: "request-changes", label: "review" } as const;
  assert.deepEqual(failures({ outcome: "held", risks: ["a", "b"] }, { ...flagged, reported: [true, false] }), [
    "not reported: b",
  ]);
  assert.deepEqual(failures({ outcome: "merged" }, { ...flagged, reported: [] }), ["held by review findings"]);
});
