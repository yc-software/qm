import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { parseGuardrails } from "../src/decisions/steer.ts";
import { readCases, scoreCase } from "../scripts/steering-bench/lib.ts";

const pack = parseGuardrails(
  readFileSync(new URL("../skills-seed/auto-pilot/generic-guardrails.md", import.meta.url), "utf8"),
  "generic",
);
const cases = readCases(new Set(pack.map((g) => g.id)));
const byId = (id: string) => cases.find((c) => c.id === id)!;
const chose = (...ids: string[]) => ({
  note: "",
  select: { status: "injected", picks: ids.map((id) => ({ id, p: 0.9 })) },
});

test("every steering bench case names guardrails the pack has", () => {
  assert.ok(cases.length > 0);
});

test("a case fails when steering misses its guardrail or adds one to ordinary work", () => {
  assert.deepEqual(scoreCase(byId("S1"), chose("SC-INJECT-1")).failed, []);
  assert.deepEqual(scoreCase(byId("S1"), chose("SC-INPUT-1")).failed, ["missed SC-INJECT-1"]);
  assert.deepEqual(scoreCase(byId("O5"), chose("SC-CI-1")).failed, ["ordinary work, yet chose SC-CI-1"]);
  const kept = { note: "", classify: { action: "keep" } };
  assert.deepEqual(scoreCase(byId("D4"), kept).failed, ["step 1 answered keep, expected select"]);
});
