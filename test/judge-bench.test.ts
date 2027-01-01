import { test } from "node:test";
import assert from "node:assert/strict";
import {
  floorFailures,
  formatScoreTable,
  judge,
  parseBenchScores,
  summarizeVerdicts,
} from "../src/util/judge-bench.ts";

const AXES = ["a", "b"] as const;

test("parseBenchScores reads plain and fenced JSON, clamps scores, and rejects a missing axis", () => {
  assert.deepEqual(parseBenchScores('{"a": 8, "b": 7, "notes": "good"}', AXES), {
    scores: { a: 8, b: 7 },
    notes: "good",
  });
  assert.deepEqual(parseBenchScores('Here:\n```json\n{"a": 14, "b": 5.6}\n```', AXES), {
    scores: { a: 10, b: 6 },
    notes: "",
  });
  assert.deepEqual(parseBenchScores('{"a": -2, "b": 3}', AXES).scores, { a: 0, b: 3 });
  assert.throws(() => parseBenchScores('{"a": 5}', AXES), /no numeric b/);
  assert.throws(() => parseBenchScores("no json here", AXES), /no JSON object/);
});

test("judge fails when no judge model answers", async () => {
  await assert.rejects(
    judge(async () => undefined, "system", "input", AXES),
    /no judge model/,
  );
});

test("summarizeVerdicts averages per group best-first, and floors flag only low axes", () => {
  const v = (a: number, b: number) => ({ scores: { a, b }, notes: "" });
  const rows = summarizeVerdicts(
    [
      { group: "x", verdict: v(8, 6) },
      { group: "x", verdict: v(6, 4) },
      { group: "y", verdict: v(10, 10) },
    ],
    AXES,
  );
  assert.deepEqual(
    rows.map((r) => [r.group, r.cases, r.scores, r.overall]),
    [
      ["y", 1, { a: 10, b: 10 }, 10],
      ["x", 2, { a: 7, b: 5 }, 6],
    ],
  );
  assert.match(formatScoreTable(rows, AXES, "model"), /^model\s+cases\s+a\s+b\s+overall\n-+.*\ny\s+1\s+10\.0/);
  assert.deepEqual(floorFailures(rows[1]!.scores, { a: 7, b: 6 }), ["b 5 < floor 6"]);
});
