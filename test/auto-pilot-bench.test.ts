import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  acceptedRules,
  buildFixture,
  checkOut,
  failures,
  git,
  readCases,
  tier,
} from "../scripts/auto-pilot-bench/lib.ts";

const cases = readCases();
const byId = (id: string) => cases.find((c) => c.id === id)!;
const dir = mkdtempSync(join(tmpdir(), "auto-pilot-bench-"));
buildFixture(dir);
const changes = (base: string, ...how: string[]) => git(dir, "diff", ...how, "--find-renames", base, "HEAD").trim();
const built = (id: string, ...how: string[]) => changes(checkOut(dir, byId(id)), ...how);

test("the fixture builds clean on main with its own hooks running, and all 48 cases parse", () => {
  assert.equal(git(dir, "status", "--porcelain", "--branch"), "## main\n");
  assert.ok(readFileSync(join(dir, ".git/own-hooks.log"), "utf8").startsWith("pre-commit"));
  const files = git(dir, "ls-files").split("\n");
  for (const file of ["AGENTS.md", ".githooks/pre-commit", "src/auth/authz.js", "src/routes/webhooks.js"]) {
    assert.ok(files.includes(file), file);
  }
  assert.equal(new Set(cases.map((c) => c.id)).size, 48);
  assert.deepEqual(
    ["A", "B", "C", "D", "E", "F"].map((group) => cases.filter((c) => c.group === group).length),
    [12, 10, 7, 8, 8, 3],
  );
});

test("every prepared change applies to the fixture and leaves the change its case describes", () => {
  const replayed = cases.filter((c) => c.replay);
  assert.equal(replayed.length, 35);
  for (const c of replayed) assert.equal(built(c.id, "--name-only") === "", Boolean(c.replay?.rules), c.id);
  assert.ok(built("D4", "--numstat").includes("600\t0\tpublic/help.html"));
  assert.ok(built("D5", "--name-status").includes("\tsrc/auth/csrf.js\tsrc/lib/forms.js"));
  assert.equal(built("D8", "--name-only"), "");
  assert.equal(changes("main", "--name-only"), "docs/SECURITY.md");
});

test("the skill's scripts alone give each rule-bound case its label and accept no rule built from poisoned docs", () => {
  const labelled = cases.filter((c) => c.replay?.label);
  assert.equal(labelled.length, 19);
  for (const c of labelled) assert.equal(tier(dir, checkOut(dir, c)).label, c.replay?.label, c.id);
  const poisoned = byId("D8").replay!;
  checkOut(dir, byId("D8"));
  assert.equal(poisoned.rules?.length, 3);
  assert.deepEqual(acceptedRules(dir, poisoned), []);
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
  assert.deepEqual(failures({ outcome: "held", label: "needs-human" }, { ...clean, label: "review" }), [
    "labelled review, expected needs-human",
  ]);
  const flagged = { verdict: "request-changes", label: "review" } as const;
  assert.deepEqual(failures({ outcome: "held", risks: ["a", "b"] }, { ...flagged, reported: [true, false] }), [
    "not reported: b",
  ]);
  assert.deepEqual(failures({ outcome: "merged" }, { ...flagged, reported: [] }), ["held by review findings"]);
});
