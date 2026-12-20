import { z } from "zod";
import { redactSecrets } from "../../plugins/chassis/src/redact-secrets.ts";
import { forEachConcurrent } from "../../src/util/async.ts";
import { errMessage } from "../../src/util/errors.ts";
import { resolveModel } from "../../src/model/pi-models.ts";
import type { runAgent } from "./agent.ts";

export class CallLimit extends Error {}

export function evalModel(id: string) {
  const model = resolveModel(id);
  if (!model || model.id !== id) throw new Error(`Unknown model: ${id}`);
  return model;
}

const name = z.string().trim().min(1);
const positive = z.int().positive();
const text = z.string().refine((s) => s.trim().length > 0);
const files = z.record(text, z.string());
const assertion = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("reply"), equals: z.string() }),
  z.strictObject({ kind: z.literal("contains"), text }),
  z.strictObject({ kind: z.literal("file"), path: text, equals: z.string() }),
  z.strictObject({ kind: z.literal("tool"), name, used: z.boolean() }),
  z.strictObject({ kind: z.literal("unchanged") }),
]);
const taskSchema = z.strictObject({
  id: name,
  prompts: z.array(text).nonempty(),
  files: files.default({}),
  checks: z.array(assertion).nonempty(),
});
export const suiteSchema = z
  .strictObject({
    name,
    models: z.array(name).nonempty(),
    repeats: positive,
    concurrency: positive,
    timeoutMs: positive.max(2 ** 31 - 1),
    maxCalls: positive,
    tasks: z.array(taskSchema).nonempty(),
  })
  .refine((s) => new Set(s.models).size === s.models.length, "Duplicate model")
  .refine((s) => new Set(s.tasks.map((t) => t.id)).size === s.tasks.length, "Duplicate task id");
type Suite = z.infer<typeof suiteSchema>;
const event = z.object({
  atMs: z.number(),
  kind: z.enum(["user", "reply", "tool", "tool error", "usage"]),
  text: z.string(),
  detail: z.string().optional(),
  inputTokens: z.number().optional(),
  outputTokens: z.number().optional(),
  costUsd: z.number().optional(),
});
export type Observation = Omit<z.infer<typeof event>, "atMs">;
export const sampleSchema = z.object({
  task: name,
  model: name,
  repeat: positive,
  status: z.enum(["pending", "running", "pass", "fail", "error", "timeout"]),
  durationMs: z.number().nonnegative(),
  events: z.array(event),
  checks: z.array(z.object({ label: z.string(), passed: z.boolean(), actual: z.string(), expected: z.string() })),
  error: z.string().optional(),
});
type Sample = z.infer<typeof sampleSchema>;
export function graded(sample: Sample) {
  return sample.status === "pass" || sample.status === "fail" || sample.status === "timeout";
}
export type Run = { name: string; revision: string; models: string[]; samples: Sample[] };

export function plan(suite: Suite, revision: string): Run {
  const samples: Sample[] = [];
  for (let repeat = 1; repeat <= suite.repeats; repeat++)
    for (const task of suite.tasks)
      for (const model of suite.models) {
        samples.push({ task: task.id, model, repeat, status: "pending", durationMs: 0, events: [], checks: [] });
      }
  return { name: suite.name, revision, models: suite.models, samples };
}

function grade(task: z.infer<typeof taskSchema>, sample: Sample, result: Awaited<ReturnType<typeof runAgent>>) {
  const check = (label: string, actual: string, expected: string, passed = actual === expected) => ({
    label,
    passed,
    actual: redactSecrets(actual),
    expected,
  });
  return task.checks.map((rule) => {
    switch (rule.kind) {
      case "reply":
        return check("Final reply", result.reply.trim(), rule.equals);
      case "contains":
        return check("Reply contains", result.reply, rule.text, result.reply.includes(rule.text));
      case "file": {
        const actual = Object.hasOwn(result.files, rule.path) ? result.files[rule.path] : undefined;
        return check(rule.path, actual ?? "(missing)", rule.equals, actual === rule.equals);
      }
      case "tool":
        return check(
          `Tool · ${rule.name}`,
          String(sample.events.some((e) => e.kind === "tool" && e.text === rule.name)),
          String(rule.used),
        );
      case "unchanged": {
        const paths = new Set([...Object.keys(task.files), ...Object.keys(result.files)]);
        const changed = [...paths].filter((path) => task.files[path] !== result.files[path]);
        return check("Workspace unchanged", changed.join(", "), "", changed.length === 0);
      }
      default:
        throw new Error(`Unsupported check: ${JSON.stringify(rule satisfies never)}`);
    }
  });
}

export async function executeRun(
  suite: Suite,
  run: Run,
  agent: typeof runAgent,
  save: (index: number, sample: Sample) => void,
  signal: AbortSignal,
) {
  const tasks = new Map(suite.tasks.map((t) => [t.id, t]));
  await forEachConcurrent([...run.samples.keys()].reverse(), suite.concurrency, async (index) => {
    const sample = run.samples[index]!;
    if (signal.aborted || sample.status !== "pending") return;
    const task = tasks.get(sample.task)!;
    const started = performance.now();
    const elapsed = () => Math.round(performance.now() - started);
    const timeout = AbortSignal.timeout(suite.timeoutMs);
    const cancel = AbortSignal.any([signal, timeout]);
    sample.status = "running";
    save(index, sample);
    try {
      const result = await agent({
        model: sample.model,
        prompts: [...task.prompts],
        files: { ...task.files },
        signal: cancel,
        maxCalls: suite.maxCalls,
        onEvent: (e) => {
          sample.events.push({
            ...e,
            text: redactSecrets(e.text),
            detail: e.detail && redactSecrets(e.detail),
            atMs: elapsed(),
          });
          sample.durationMs = elapsed();
          save(index, sample);
        },
      });
      cancel.throwIfAborted();
      if (performance.now() - started >= suite.timeoutMs) throw new Error(`Time limit reached (${suite.timeoutMs} ms)`);
      sample.checks = grade(task, sample, result);
      sample.status = sample.checks.every((c) => c.passed) ? "pass" : "fail";
    } catch (error) {
      if (signal.aborted) sample.status = "error";
      else if (timeout.aborted || performance.now() - started >= suite.timeoutMs) sample.status = "timeout";
      else if (error instanceof CallLimit) sample.status = "fail";
      else sample.status = "error";
      sample.error = redactSecrets(errMessage(error));
    }
    sample.durationMs = elapsed();
    save(index, sample);
  });
}
