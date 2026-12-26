import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { completedReply } from "../scripts/eval-lab/agent.ts";
import { compare, createArchive, load } from "../scripts/eval-lab/archive.ts";
import { CallLimit, executeRun, plan, suiteSchema } from "../scripts/eval-lab/run.ts";
import { renderReport } from "../scripts/eval-lab/report.ts";

const suite = suiteSchema.parse({
  name: "test",
  models: ["A"],
  repeats: 2,
  concurrency: 2,
  timeoutMs: 2000,
  maxCalls: 5,
  tasks: [
    {
      id: "task",
      prompts: ["read", "write"],
      files: { input: "initial" },
      checks: [
        { kind: "reply", equals: "done" },
        { kind: "tool", name: "files", used: true },
        { kind: "file", path: "out", equals: "(missing)" },
      ],
    },
  ],
});

test("a compaction handoff or approval pause cannot pass a state-only task", async () => {
  const stateOnly = suiteSchema.parse({
    ...suite,
    tasks: [{ id: "no edits", prompts: ["read"], checks: [{ kind: "unchanged" }] }],
  });
  const run = plan(stateOnly, "revision");
  let turns = 0;
  await executeRun(
    stateOnly,
    run,
    async ({ files }) => ({
      files,
      reply: completedReply(
        ++turns === 1 ? { reply: "", runtimeHandoff: { context: "recent" } } : { reply: "", pausedOnApproval: true },
      ),
    }),
    () => {},
    new AbortController().signal,
  );
  assert.deepEqual(
    run.samples.map((s) => s.status),
    ["error", "error"],
  );
  assert.match(run.samples[0]!.error!, /handoff/);
  assert.match(run.samples[1]!.error!, /approval/);
});

test("validates tasks and rejects ambiguous sample identities", () => {
  for (const invalid of [
    { models: ["A", "A"] },
    { tasks: [...suite.tasks, ...suite.tasks] },
    { repeats: 0 },
    { timeoutMs: 2 ** 31 },
    { maxCalls: 0 },
    { tasks: [{ ...suite.tasks[0], checks: [] }] },
    { concurency: 3 },
  ])
    assert.throws(() => suiteSchema.parse({ ...suite, ...invalid }));
});

test("isolates fixtures, grades observed calls and final state, and escapes model text", async () => {
  const run = plan({ ...suite, models: ["A", "B"] }, "rev");
  let active = 0,
    peak = 0;
  const signal = new AbortController().signal;
  await executeRun(
    { ...suite, models: run.models },
    run,
    async (input) => {
      peak = Math.max(peak, ++active);
      assert.equal(input.files.input, "initial");
      assert.equal("checks" in input, false);
      input.files.input = "changed";
      input.onEvent({ kind: "reply", text: "<img src=x onerror=alert(1)>" });
      if (input.model === "A") {
        input.onEvent({ kind: "tool", text: "files" });
        input.files.out = "(missing)";
      }
      await delay(1);
      active--;
      return { files: input.files, reply: " done " };
    },
    () => {},
    signal,
  );
  assert.equal(peak, 2);
  assert.equal(suite.tasks[0]!.files.input, "initial");
  assert.deepEqual(
    run.samples.map((s) => s.status),
    ["pass", "fail", "pass", "fail"],
  );
  assert.deepEqual(
    run.samples[1]!.checks.map((c) => c.passed),
    [true, false, false],
  );
  const html = renderReport(run);
  assert.ok(!html.includes("<img src=x"));
  assert.ok(html.includes("alert(1)"));
});

test("interrupt, inspect in flight, resume without retrying graded failures, compare revisions", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "eval-lab-"));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const first = join(root, "first"),
    second = join(root, "second");
  const serial = { ...suite, concurrency: 1 };
  const stop = new AbortController();
  const a = await createArchive(first, serial, "a");
  let flushed: Promise<void> | undefined;
  await executeRun(
    serial,
    a.run,
    async ({ onEvent, files }) => {
      onEvent({ kind: "user", text: "read" });
      await flushed;
      const snapshot = (await load(first)).run.samples[0]!;
      assert.equal(snapshot.status, "running");
      assert.equal(snapshot.events[0]!.text, "read");
      return { reply: "wrong", files };
    },
    (i, s) => {
      flushed = a.save(i, s);
      if (s.status === "fail") stop.abort();
      return flushed;
    },
    stop.signal,
  );
  assert.deepEqual(
    (await load(first)).run.samples.map((s) => s.status),
    ["fail", "pending"],
  );
  await assert.rejects(createArchive(second, serial, "b", first), /identical/);
  await assert.rejects(createArchive(second, suite, "a", first), /identical/);
  const b = await createArchive(second, serial, "a", first);
  await executeRun(
    serial,
    b.run,
    async () => {
      throw new Error("bad provider api_key=private-value");
    },
    b.save,
    new AbortController().signal,
  );
  const rows = (await load(second)).run.samples;
  assert.deepEqual(
    rows.map((s) => s.status),
    ["fail", "error"],
  );
  assert.match(rows[1]!.error!, /bad provider/);
  assert.ok(!rows[1]!.error!.includes("private-value"));
  assert.equal((await load(first)).run.samples[1]!.status, "pending");
  const third = join(root, "third");
  await createArchive(third, serial, "b");
  assert.deepEqual(
    (await compare(second, third)).samples.map((s) => s.model),
    ["A · A", "A · A", "B · A", "B · A"],
  );
});

test("exhausted budgets stay in the denominator and cannot be retried on resume", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "eval-budget-"));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const dir = join(root, "first");
  const short = { ...suite, timeoutMs: 10, models: ["A", "B"], repeats: 1, concurrency: 1 };
  const a = await createArchive(dir, short, "rev");
  await executeRun(
    short,
    a.run,
    async ({ model, files }) => {
      if (model === "A") throw new CallLimit("model request budget");
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
      return { files, reply: "late" };
    },
    a.save,
    new AbortController().signal,
  );
  const b = await createArchive(join(root, "next"), short, "rev", dir);
  assert.deepEqual(
    b.run.samples.map((s) => s.status),
    ["fail", "timeout"],
  );
  assert.ok(renderReport(b.run).includes("0 / 1 passed"));
});

test("timeouts cannot turn late answers into scores", async () => {
  const timed = { ...suite, timeoutMs: 1 };
  const run = plan(timed, "rev");
  await executeRun(
    timed,
    run,
    async ({ files }) => {
      await delay(15);
      return { reply: "done", files };
    },
    () => {},
    new AbortController().signal,
  );
  assert.deepEqual(
    run.samples.map((s) => s.status),
    ["timeout", "timeout"],
  );
});
