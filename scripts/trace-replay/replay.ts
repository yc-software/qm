import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import type { ThinkingLevel, UserMessage } from "@earendil-works/pi-ai";
import { gatewayFromEnv, gatewayModel } from "./models.ts";
import { originalReply, readTrace, recordedCalls, splitTurn, turnDate, type RecordedCall } from "./trace.ts";
import { createWorld } from "./world.ts";
import { replayTurn, type RunResult } from "./run.ts";
import { renderOriginal, renderRun, renderStep, renderSummary } from "./report.ts";
import { judgeRun } from "./judge.ts";

const USAGE = `Replay one recorded QM turn with other models or another system prompt. Nothing real runs:
every tool call is answered by a simulated world (see README.md next to this file).

  node scripts/trace-replay/replay.ts --trace trace.json --model claude-haiku-4-5 [options]

Options:
  --trace <file>          trace file from fetch-trace.ts (required)
  --model <ids>           model(s) to test, comma separated, e.g. claude-haiku-4-5,claude-sonnet-5-5 (required)
  --simulator <id>        model that plays the tools (default claude-sonnet-5-5)
  --judge <id>            model that lists each run's mistakes (default claude-sonnet-5-5; "none" to skip)
  --system-append <file>  add this file's text to the end of the system prompt
  --system <file>         replace the whole system prompt with this file's text
  --world <file>          notes for the simulator about the fake world, e.g. "the user's inbox has 3 unread emails"
  --reuse-world <file>    world.json from an earlier replay of the same trace: its simulated answers are reused
  --thinking <level>      minimal | low | medium | high (default: off)
  --max-steps <n>         stop a run after this many model calls (default: no limit, like a live turn)
  --out <dir>             where results go (default: replay-out in the system temp directory)

Writes <out>/original.md, <out>/<model>.md, <out>/<model>.json, <out>/world.json and <out>/summary.md.`;

const { values } = parseArgs({
  options: {
    trace: { type: "string" },
    model: { type: "string" },
    simulator: { type: "string", default: "claude-sonnet-5-5" },
    judge: { type: "string", default: "claude-sonnet-5-5" },
    "system-append": { type: "string" },
    system: { type: "string" },
    world: { type: "string" },
    "reuse-world": { type: "string" },
    thinking: { type: "string" },
    "max-steps": { type: "string" },
    out: { type: "string", default: join(tmpdir(), "replay-out") },
    help: { type: "boolean" },
  },
});
if (values.help || !values.trace || !values.model) {
  console.log(USAGE);
  process.exit(values.help ? 0 : 1);
}

const gateway = gatewayFromEnv();
const trace = readTrace(values.trace);
const { startMessages, originalTurn } = splitTurn(trace);
const baseSystem = values.system ? readFileSync(values.system, "utf8") : trace.system;
const system = values["system-append"]
  ? `${baseSystem}\n\n${readFileSync(values["system-append"], "utf8")}`
  : baseSystem;
const world = createWorld({
  tools: trace.tools,
  recorded: recordedCalls(trace.items),
  simulator: gatewayModel(values.simulator, gateway),
  apiKey: gateway.token,
  agentSystemPrompt: system,
  date: turnDate(trace),
  ...(values.world ? { notes: readFileSync(values.world, "utf8") } : {}),
  ...(values["reuse-world"]
    ? { simulatedBefore: JSON.parse(readFileSync(values["reuse-world"], "utf8")) as RecordedCall[] }
    : {}),
});

mkdirSync(values.out, { recursive: true });
const fileName = (model: string) => model.split("/").join("_");
const originalMarkdown = renderOriginal(originalTurn, trace.model);
writeFileSync(join(values.out, "original.md"), originalMarkdown);

const request = startMessages.at(-1) as UserMessage | undefined;
const requestText =
  typeof request?.content === "string"
    ? request.content
    : (request?.content ?? []).flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n");
console.log(`Replaying turn ${trace.turnSeq} (original model ${trace.model}).`);
console.log(`Request: ${requestText.slice(0, 200)}`);
console.log(`Original reply: ${originalReply(originalTurn).slice(0, 200)}\n`);

async function replayWith(id: string): Promise<RunResult> {
  const run = await replayTurn({
    model: gatewayModel(id, gateway),
    apiKey: gateway.token,
    system,
    tools: trace.tools,
    startMessages,
    world,
    ...(values["max-steps"] ? { maxSteps: Number(values["max-steps"]) } : {}),
    ...(values.thinking ? { thinking: values.thinking as ThinkingLevel } : {}),
    onStep: (step, index) => console.log(`=== ${id} ===\n${renderStep(step, index)}\n`),
  });
  writeFileSync(join(values.out, `${fileName(id)}.json`), JSON.stringify(run, null, 2));
  writeFileSync(join(values.out, `${fileName(id)}.md`), renderRun(run, `Replay with ${id}`));
  return run;
}

const runs = await Promise.all(values.model.split(",").map((part) => replayWith(part.trim())));

const judge = values.judge === "none" ? undefined : gatewayModel(values.judge, gateway);
const verdicts = new Map<string, string>();
await Promise.all(
  runs.map(async (run) => {
    if (!judge) return;
    const original = renderOriginal(originalTurn, trace.model, Infinity);
    const replay = renderRun(run, `Replay with ${run.model}`, Infinity);
    verdicts.set(run.model, await judgeRun(judge, gateway.token, requestText, original, replay));
  }),
);
writeFileSync(join(values.out, "world.json"), JSON.stringify(world.simulatedCalls(), null, 2));
const summary = renderSummary(runs, verdicts);
writeFileSync(join(values.out, "summary.md"), summary);
console.log(`\n${summary}\n\nResults are in ${values.out}/`);
