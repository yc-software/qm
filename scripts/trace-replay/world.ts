import { completeSimple } from "@earendil-works/pi-ai/compat";
import { contentText, type Api, type Model } from "@earendil-works/pi-ai";
import { canonicalJson } from "../../cli/src/canonical-json.ts";
import type { RecordedCall, TraceTool } from "./trace.ts";

export type AnswerSource = "recorded" | "simulated" | "unknown-tool";

export interface WorldAnswer {
  output: string;
  isError: boolean;
  source: AnswerSource;
}

export interface WorldOptions {
  tools: readonly TraceTool[];
  recorded: readonly RecordedCall[];
  simulator: Model<Api>;
  apiKey: string;
  agentSystemPrompt: string;
  date: string;
  notes?: string;
  simulatedBefore?: readonly RecordedCall[];
}

export const SIMULATOR_PROMPT = `You play the outside world for an AI agent that is being tested. The agent called one tool. Reply with exactly what that tool would return.

Rules:
1. Reply with the raw tool output only. No commentary, no explanation, no code fences unless the tool itself prints them.
2. If a RECORDED call below asks for the same thing (even if worded a little differently), reply with its output unchanged.
3. Otherwise invent output with the same shape as the recorded outputs of that tool: same format, same field names, realistic values. Stay consistent with every output shown below.
4. If the call sends, posts, writes, creates or deletes something, pretend it worked and reply in the tool's normal success format.
5. If the call is malformed (bad arguments, unknown command, missing required field), reply with the error the tool would print, and start your reply with "ERROR: ".
Nothing you write reaches a real system.

Use the agent's own instructions below to keep your world consistent with what the agent was told: dates, people, files, schedules, accounts and identifiers.`;

function callKey(tool: string, args: unknown): string {
  return `${tool} ${canonicalJson(args)}`;
}

function isWordChar(ch: string): boolean {
  return (ch >= "a" && ch <= "z") || (ch >= "0" && ch <= "9") || ch === "_" || ch === "-";
}

function words(text: string): Set<string> {
  const out = new Set<string>();
  let current = "";
  for (const ch of `${text.toLowerCase()} `) {
    if (isWordChar(ch)) current += ch;
    else if (current) {
      out.add(current);
      current = "";
    }
  }
  return out;
}

function mostSimilarFirst(calls: readonly RecordedCall[], args: unknown): RecordedCall[] {
  const wanted = words(canonicalJson(args));
  const score = (call: RecordedCall) => [...words(canonicalJson(call.args))].filter((w) => wanted.has(w)).length;
  return [...calls].sort((a, b) => score(b) - score(a));
}

function renderExample(call: RecordedCall, index: number): string {
  return [
    `RECORDED call ${index + 1}: ${call.tool} ${JSON.stringify(call.args)}`,
    `RECORDED output ${index + 1}${call.isError ? " (an error)" : ""}:`,
    call.output,
  ].join("\n");
}

export function createWorld(opts: WorldOptions) {
  const exact = new Map<string, Promise<WorldAnswer>>();
  const remember = (call: RecordedCall, source: AnswerSource) =>
    exact.set(callKey(call.tool, call.args), Promise.resolve({ output: call.output, isError: call.isError, source }));
  for (const call of opts.recorded) remember(call, "recorded");
  for (const call of opts.simulatedBefore ?? []) remember(call, "simulated");
  const seen: RecordedCall[] = [...(opts.simulatedBefore ?? [])];
  const toolByName = new Map(opts.tools.map((tool) => [tool.name, tool]));

  async function simulate(tool: TraceTool, args: Record<string, unknown>): Promise<WorldAnswer> {
    const sameTool = [...opts.recorded, ...seen].filter((call) => call.tool === tool.name);
    const prompt = [
      `TOOL: ${tool.name}`,
      `TOOL DESCRIPTION: ${tool.description}`,
      `TOOL INPUT SCHEMA: ${JSON.stringify(tool.input_schema)}`,
      opts.notes ? `NOTES ABOUT THIS TEST WORLD:\n${opts.notes}` : "",
      sameTool.length
        ? mostSimilarFirst(sameTool, args).map(renderExample).join("\n\n")
        : "There are no recorded calls of this tool. Invent realistic output.",
      `THE AGENT'S CALL NOW: ${tool.name} ${JSON.stringify(args)}`,
      "Reply with the tool's output:",
    ]
      .filter(Boolean)
      .join("\n\n");
    const systemPrompt = [
      SIMULATOR_PROMPT,
      `TODAY: ${opts.date}`,
      `THE AGENT'S INSTRUCTIONS:\n${opts.agentSystemPrompt}`,
    ].join("\n\n");
    const reply = await completeSimple(
      opts.simulator,
      { systemPrompt, messages: [{ role: "user", content: prompt, timestamp: Date.now() }] },
      { apiKey: opts.apiKey },
    );
    if (reply.stopReason === "error") throw new Error(`simulator model failed: ${reply.errorMessage}`);
    const text = contentText(reply.content, "");
    const isError = text.startsWith("ERROR: ");
    return { output: isError ? text.slice("ERROR: ".length) : text, isError, source: "simulated" };
  }

  return {
    simulatedCalls: (): readonly RecordedCall[] => seen,
    async answer(toolName: string, args: Record<string, unknown>): Promise<WorldAnswer> {
      const tool = toolByName.get(toolName);
      if (!tool) return { output: `Unknown tool: ${toolName}`, isError: true, source: "unknown-tool" };
      const key = callKey(toolName, args);
      const known = exact.get(key);
      if (known) return known;
      const pending = simulate(tool, args);
      exact.set(key, pending);
      const answer = await pending;
      seen.push({ tool: toolName, args, output: answer.output, isError: answer.isError });
      return answer;
    },
  };
}

export type World = ReturnType<typeof createWorld>;
