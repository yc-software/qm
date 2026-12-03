import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { buildFixture, git } from "../scripts/auto-pilot-bench/lib.ts";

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
