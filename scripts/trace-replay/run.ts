import { completeSimple } from "@earendil-works/pi-ai/compat";
import type { Api, AssistantMessage, Context, Message, Model, ThinkingLevel, Tool } from "@earendil-works/pi-ai";
import type { TraceTool } from "./trace.ts";
import type { AnswerSource, World } from "./world.ts";

export interface StepToolCall {
  tool: string;
  args: Record<string, unknown>;
  output: string;
  isError: boolean;
  source: AnswerSource;
}

export interface Step {
  text: string;
  calls: StepToolCall[];
}

export interface RunResult {
  model: string;
  steps: Step[];
  reply: string;
  stoppedBecause: "replied" | "max-steps" | "model-error";
  error?: string;
}

export interface RunOptions {
  model: Model<Api>;
  apiKey: string;
  system: string;
  tools: readonly TraceTool[];
  startMessages: readonly Message[];
  world: World;
  maxSteps: number;
  thinking?: ThinkingLevel;
  onStep?(step: Step, index: number): void;
}

function assistantText(message: AssistantMessage): string {
  return message.content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("");
}

function asPiTool(tool: TraceTool): Tool {
  return { name: tool.name, description: tool.description, parameters: tool.input_schema as Tool["parameters"] };
}

export async function replayTurn(opts: RunOptions): Promise<RunResult> {
  const context: Context = {
    systemPrompt: opts.system,
    messages: [...opts.startMessages],
    tools: opts.tools.map(asPiTool),
  };
  const steps: Step[] = [];
  const result = (stoppedBecause: RunResult["stoppedBecause"], error?: string): RunResult => ({
    model: opts.model.id,
    steps,
    reply: steps
      .map((step) => step.text.trim())
      .filter(Boolean)
      .join("\n\n"),
    stoppedBecause,
    ...(error ? { error } : {}),
  });
  for (let index = 0; index < opts.maxSteps; index++) {
    const message = await completeSimple(opts.model, context, {
      apiKey: opts.apiKey,
      ...(opts.thinking ? { reasoning: opts.thinking } : {}),
    });
    if (message.stopReason === "error" || message.stopReason === "aborted")
      return result("model-error", message.errorMessage ?? message.stopReason);
    context.messages.push(message);
    const step: Step = { text: assistantText(message), calls: [] };
    for (const block of message.content) {
      if (block.type !== "toolCall") continue;
      const answer = await opts.world.answer(block.name, block.arguments);
      step.calls.push({ tool: block.name, args: block.arguments, ...answer });
      context.messages.push({
        role: "toolResult",
        toolCallId: block.id,
        toolName: block.name,
        content: [{ type: "text", text: answer.output }],
        isError: answer.isError,
        timestamp: Date.now(),
      });
    }
    steps.push(step);
    opts.onStep?.(step, index);
    if (!step.calls.length) return result("replied");
  }
  return result("max-steps");
}
