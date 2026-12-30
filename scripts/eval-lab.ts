import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { evalModel, suiteSchema, executeRun, type Run } from "./eval-lab/run.ts";
import { compare, createArchive, load } from "./eval-lab/archive.ts";
import { renderReport } from "./eval-lab/report.ts";

const [action, input, output, prior, ...extra] = process.argv.slice(2);
const usage =
  "npm run eval:lab -- plan SUITE | run SUITE NEW_DIR [RESUME_FROM] | status DIR | report DIR | compare DIR_A DIR_B";
function summary(run: Run) {
  const byModel = Map.groupBy(run.samples, (s) => s.model);
  return run.models.map((model) => {
    const rows = byModel.get(model) ?? [];
    const counts = Object.fromEntries(
      Object.entries(Object.groupBy(rows, (s) => s.status)).map(([status, items]) => [status, items!.length]),
    );
    return { model, total: rows.length, ...counts };
  });
}
if (!input || extra.length) throw new Error(usage);
if (action === "compare" && output && !prior) {
  process.stdout.write(renderReport(await compare(input, output)));
} else if (action === "report" && !output) {
  process.stdout.write(renderReport((await load(input)).run));
} else if (action === "status" && !output) {
  const { run } = await load(input);
  console.log(JSON.stringify({ name: run.name, revision: run.revision, summary: summary(run), samples: run.samples }));
} else if ((action === "plan" && !output) || (action === "run" && output)) {
  const suite = suiteSchema.parse(JSON.parse(readFileSync(input, "utf8")));
  for (const model of suite.models) evalModel(model);
  const samples = suite.tasks.length * suite.repeats * suite.models.length;
  console.log(
    JSON.stringify({
      name: suite.name,
      models: suite.models,
      samples,
      transport: "gateway",
      concurrency: suite.concurrency,
      timeoutMs: suite.timeoutMs,
      maxCallsPerSample: suite.maxCalls,
    }),
  );
  if (output) {
    const git = (...args: string[]) => execFileSync("git", args, { cwd: import.meta.dirname, encoding: "utf8" }).trim();
    const revision =
      git("rev-parse", "HEAD") +
      (git("status", "--porcelain", "--", "../src", "../plugins", "../package*.json", "eval-lab.ts", "eval-lab")
        ? "-dirty"
        : "");
    const { run, save } = await createArchive(output, suite, revision, prior);
    const { runAgent } = await import("./eval-lab/agent.ts");
    const stop = new AbortController();
    const cancel = () => stop.abort();
    process.once("SIGINT", cancel);
    process.once("SIGTERM", cancel);
    await executeRun(
      suite,
      run,
      runAgent,
      async (index, sample) => {
        const settled = sample.status !== "running";
        await save(index, sample);
        if (settled)
          console.log(
            JSON.stringify({
              index,
              task: sample.task,
              model: sample.model,
              repeat: sample.repeat,
              status: sample.status,
              durationMs: sample.durationMs,
            }),
          );
      },
      stop.signal,
    );
    const report = join(output, "index.html");
    writeFileSync(report, renderReport(run), { mode: 0o600, flag: "wx" });
    console.log(JSON.stringify({ report, summary: summary(run) }));
    if (stop.signal.aborted) process.exitCode = 130;
    else if (run.samples.some((s) => s.status !== "pass")) process.exitCode = 1;
  }
} else throw new Error(usage);
