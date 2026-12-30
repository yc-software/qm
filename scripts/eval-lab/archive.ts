import { appendFile, mkdir, readFile, readdir, writeFile, rename } from "node:fs/promises";
import { createKeyedQueue, forEachConcurrent } from "../../src/util/async.ts";
import { join } from "node:path";
import { z } from "zod";
import { graded, plan, sampleSchema, suiteSchema, type Run } from "./run.ts";

const manifest = z.strictObject({
  suite: suiteSchema,
  revision: z.string().min(1),
  startedAt: z.iso.datetime(),
  resumedFrom: z.iso.datetime().optional(),
});
type Manifest = z.infer<typeof manifest>;

export async function load(dir: string) {
  const meta = manifest.parse(JSON.parse(await readFile(join(dir, "manifest.json"), "utf8")));
  const files = new Set(await readdir(dir));
  const run = plan(meta.suite, meta.revision);
  const indices = [...run.samples.keys()].filter((i) => files.has(`${i}.json`));
  await forEachConcurrent(indices, meta.suite.concurrency, async (index) => {
    const expected = run.samples[index]!;
    const sample = sampleSchema.parse(JSON.parse(await readFile(join(dir, `${index}.json`), "utf8")));
    const journal = `${index}.jsonl`;
    if (sample.status === "running" && files.has(journal)) {
      const lines = (await readFile(join(dir, journal), "utf8")).split("\n").slice(0, -1);
      sample.events = sampleSchema.shape.events.parse(lines.map((line) => JSON.parse(line)));
      sample.durationMs = sample.events.at(-1)?.atMs ?? 0;
    }
    if (sample.model !== expected.model || sample.repeat !== expected.repeat || sample.task !== expected.task)
      throw new Error(`Mismatched sample ${index}`);
    run.samples[index] = sample;
  });
  return { meta, run };
}

export async function createArchive(dir: string, suite: Manifest["suite"], revision: string, prior?: string) {
  const run = plan(suite, revision);
  const meta: Manifest = { suite, revision, startedAt: new Date().toISOString() };
  if (prior) {
    const source = await load(prior);
    if (
      source.meta.revision !== revision ||
      revision.endsWith("-dirty") ||
      JSON.stringify(source.meta.suite) !== JSON.stringify(suite)
    )
      throw new Error("Resume needs the identical suite and clean revision");
    meta.resumedFrom = source.meta.startedAt;
    for (const [index, sample] of source.run.samples.entries()) {
      if (graded(sample)) run.samples[index] = sample;
    }
  }
  await mkdir(dir, { mode: 0o700 });
  async function write(file: string, data: unknown) {
    const path = join(dir, file);
    await writeFile(path + ".tmp", JSON.stringify(data), { mode: 0o600, flag: "wx" });
    await rename(path + ".tmp", path);
  }
  const queue = createKeyedQueue<number>();
  function save(index: number, sample: Run["samples"][number]) {
    const latest = sample.events.at(-1);
    if (sample.status === "running" && latest) {
      return queue(index, () =>
        appendFile(join(dir, `${index}.jsonl`), JSON.stringify(latest) + "\n", { mode: 0o600 }),
      );
    }
    return queue(index, () => write(`${index}.json`, sample));
  }
  if (prior)
    await forEachConcurrent([...run.samples.entries()], suite.concurrency, async ([index, sample]) => {
      if (graded(sample)) await write(`${index}.json`, sample);
    });
  await write("manifest.json", meta);
  return { run, save };
}

export async function compare(left: string, right: string): Promise<Run> {
  const [a, b] = await Promise.all([load(left), load(right)]);
  const { models: baseline, ...first } = a.meta.suite;
  const { models: candidate, ...second } = b.meta.suite;
  if (baseline.length !== 1 || candidate.length !== 1 || JSON.stringify(first) !== JSON.stringify(second))
    throw new Error("Compare needs two single-model runs with identical tasks and settings");
  const models = [`A · ${baseline[0]}`, `B · ${candidate[0]}`];
  return {
    name: first.name,
    revision: `A ${a.run.revision} / B ${b.run.revision}`,
    models,
    samples: [a, b].flatMap(({ run }, i) => run.samples.map((sample) => ({ ...sample, model: models[i]! }))),
  };
}
