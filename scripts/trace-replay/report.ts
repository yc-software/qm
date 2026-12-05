import type { Item } from "../../src/sessions/items.ts";
import { recordedToolArguments } from "../../src/agent/replay.ts";
import type { RunResult, Step } from "./run.ts";

const SHOWN_OUTPUT_CHARS = 1_500;

function clip(text: string, chars: number): string {
  return text.length > chars ? `${text.slice(0, chars)}\n[... cut ...]` : text;
}

function fence(text: string): string {
  return ["~~~~", text, "~~~~"].join("\n");
}

export function renderStep(step: Step, index: number, outputChars = SHOWN_OUTPUT_CHARS): string {
  const lines = [`### Step ${index + 1}`];
  if (step.text.trim()) lines.push(step.text.trim());
  for (const call of step.calls) {
    lines.push(`**Tool call:** \`${call.tool}\` ${fence(JSON.stringify(call.args, null, 2))}`);
    lines.push(`**Result (${call.source}${call.isError ? ", error" : ""}):** ${fence(clip(call.output, outputChars))}`);
  }
  return lines.join("\n\n");
}

export function counts(run: RunResult): { calls: number; recorded: number; simulated: number; errors: number } {
  const calls = run.steps.flatMap((step) => step.calls);
  return {
    calls: calls.length,
    recorded: calls.filter((call) => call.source === "recorded").length,
    simulated: calls.filter((call) => call.source === "simulated").length,
    errors: calls.filter((call) => call.isError).length,
  };
}

export function renderRun(run: RunResult, title: string, outputChars = SHOWN_OUTPUT_CHARS): string {
  const c = counts(run);
  return [
    `# ${title}`,
    `Model: ${run.model}. Steps: ${run.steps.length}. Tool calls: ${c.calls} (${c.recorded} recorded, ${c.simulated} simulated, ${c.errors} errors). Stopped: ${run.stoppedBecause}${run.error ? ` (${run.error})` : ""}.`,
    "## Reply",
    run.reply || "(no reply text)",
    "## Steps",
    ...run.steps.map((step, index) => renderStep(step, index, outputChars)),
  ].join("\n\n");
}

export function renderOriginal(turn: readonly Item[], model: string, outputChars = SHOWN_OUTPUT_CHARS): string {
  const results = new Map(turn.filter((item) => item.kind === "ToolResult").map((item) => [item.callId, item]));
  const lines = [`# Original turn`, `Model: ${model}.`];
  for (const item of turn) {
    if (item.kind === "AgentMessage" && item.text) lines.push(`**Reply text:**\n\n${item.text}`);
    if (item.kind !== "ToolCall") continue;
    const result = results.get(item.callId);
    lines.push(`**Tool call:** \`${item.tool}\` ${fence(JSON.stringify(recordedToolArguments(item), null, 2))}`);
    lines.push(
      `**Result${result?.isError ? " (error)" : ""}:** ${fence(clip(result?.text ?? "(no result recorded)", outputChars))}`,
    );
  }
  return lines.join("\n\n");
}

export function renderSummary(runs: readonly RunResult[], verdicts: ReadonlyMap<string, string>): string {
  const rows = runs.map((run) => {
    const c = counts(run);
    return `| ${run.model} | ${run.steps.length} | ${c.calls} | ${c.recorded} | ${c.simulated} | ${c.errors} | ${run.stoppedBecause} | ${run.tokens.input} | ${run.tokens.output} |`;
  });
  return [
    "# Replay summary",
    "| Model | Steps | Tool calls | Recorded | Simulated | Errors | Stopped | Input tokens | Output tokens |",
    "| --- | --- | --- | --- | --- | --- | --- | --- | --- |",
    ...rows,
    ...runs.flatMap((run) => {
      const verdict = verdicts.get(run.model);
      return verdict ? [`## Judge on ${run.model}\n\n${verdict}`] : [];
    }),
  ].join("\n");
}
