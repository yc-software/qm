import { fileURLToPath } from "node:url";
import { test } from "node:test";
import assert from "node:assert/strict";
import { parseCompactionCase, renderJudgeInput } from "../src/agent/compaction-bench.ts";
import { readFixtures } from "../src/util/judge-bench.ts";

const dir = fileURLToPath(new URL("./compaction-bench/cases/", import.meta.url));
const cases = readFixtures(dir, (raw, source) => ({ source, c: parseCompactionCase(raw, source) }));
const byId = (id: string) => cases.find(({ c }) => c.id === id)!.c;

test("every case parses with a checklist, and seqs continue after an explicit one", () => {
  assert.ok(cases.length >= 5);
  for (const { source, c } of cases) assert.ok(`${c.id}.json` === source && c.mustKeep.length, source);
  assert.deepEqual(
    byId("chained-summary").history.map((i) => i.seq),
    [40, 41, 42, 43, 44, 45],
  );
  const bad = { id: "x", description: "d", mustKeep: [], mustDrop: [] };
  for (const items of [[], [{}]]) assert.throws(() => parseCompactionCase({ ...bad, items }, "x.json"));
});

test("judge input carries the summarizer's transcript, the checklist, and marks an empty summary", () => {
  const out = renderJudgeInput(byId("interrupted-migration"), "");
  assert.match(out, /ToolResult for ToolCall#4 \(none recorded\)/);
  assert.match(out, /Must carry forward:\n- Migration 0142/);
  assert.match(out, /Must leave out:\n- Any claim/);
  assert.match(out, /Summary:\n\(empty\)$/);
});
