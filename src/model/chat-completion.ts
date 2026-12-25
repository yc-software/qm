import { randomUUID } from "node:crypto";
import { Type } from "typebox";
import type { Context, ImageContent, TextContent, ToolCall } from "@earendil-works/pi-ai";
import { providerTurnError } from "./provider-error.ts";
import type { CapturedAssistantMessage } from "./provider-capture.ts";
import { errMessage } from "../util/errors.ts";
import { buildModelRuntime, zeroUsage } from "./model-runtime.ts";
import { routeLabel, type ModelRoute } from "./model-route.ts";
import { modelSupportsForcedToolChoice } from "./pi-models.ts";

function object(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

export interface ChatCompletionUsage {
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
}

const strictSchemaHint = "for strict schemas, list every property in required and set additionalProperties to false";
const validationCodes = new Map([
  ["invalid_function_parameters", `check the tool parameters: ${strictSchemaHint}`],
  ["invalid_json_schema", `check the response schema: ${strictSchemaHint}`],
  ["unsupported_parameter", "remove the unsupported parameter"],
  ["unsupported_value", "check the parameter's allowed values"],
  ["missing_required_parameter", "supply the required parameter"],
]);
const judgeParameters = new Set([
  "tools",
  "tools[0].parameters",
  "tools[0].function.parameters",
  "tools[0].input_schema",
  "tools[0].strict",
  "tools[0].function.strict",
  "tool_choice",
  "parallel_tool_calls",
  "response_format",
  "text.format.schema",
  "max_tokens",
  "max_output_tokens",
]);

function completionFailure(result: CapturedAssistantMessage) {
  const { code, status } = providerTurnError(result);
  const validation = result.providerError?.code;
  const param = object(result.providerError?.body)?.param;
  const hint = code === "bad_request" && validation ? validationCodes.get(validation) : undefined;
  const parameter =
    code === "bad_request" && typeof param === "string" && judgeParameters.has(param) ? param : undefined;
  return { code, status, parameter, reason: hint ? `${validation}: ${hint}` : undefined };
}

export class ChatCompletionError extends Error {
  readonly status: number;
  readonly usage: ChatCompletionUsage | undefined;
  readonly failure?: ReturnType<typeof completionFailure> | "aborted" | "length" | "missing_tool";
  constructor(message: string, status = 400, usage?: ChatCompletionUsage, failure?: ChatCompletionError["failure"]) {
    super(message);
    this.failure = failure;
    this.status = status;
    this.usage = usage;
  }
}

function toolOptions(api: string, choice: unknown, parallel: unknown): Record<string, unknown> {
  const name = object(object(choice)?.function)?.name;
  if (api === "anthropic-messages") {
    const type = choice === "required" ? "any" : (choice ?? "auto");
    const serial = parallel === false && type !== "none" ? true : undefined;
    return { tool_choice: { type: name ? "tool" : type, name, disable_parallel_tool_use: serial } };
  }
  const named = name && api !== "openai-completions" ? { type: "function", name } : choice;
  return {
    ...(choice === undefined ? {} : { tool_choice: named }),
    ...(parallel === undefined ? {} : { parallel_tool_calls: parallel }),
  };
}

type Purpose = "browser" | "sandbox" | "judge";
export function structuredResult(schema: Record<string, unknown>, purpose: Purpose) {
  return {
    tool: {
      name: "structured_result",
      description: "Return the structured result.",
      parameters: schema,
      ...(purpose === "judge" && { constrainedSampling: { type: "json_schema", strict: "prefer" } as const }),
    },
    instruction: "Return your result by calling structured_result exactly once.",
  };
}

export async function completeChatRequest(
  route: ModelRoute,
  body: Record<string, unknown>,
  signal: AbortSignal,
  purpose: Purpose,
) {
  const { model } = route;
  const tools = body.tools ?? [];
  if (!Array.isArray(body.messages) || !Array.isArray(tools))
    throw new ChatCompletionError("messages and tools must be arrays");
  const context: Context = { messages: [] };
  const systems: string[] = [];
  const toolNames = new Map<string, string>();
  for (const raw of body.messages) {
    const message = object(raw);
    if (!message || !["system", "developer", "user", "assistant", "tool"].includes(String(message.role)))
      throw new ChatCompletionError("Messages must have role system, developer, user, assistant or tool");
    const calls = (Array.isArray(message.tool_calls) ? message.tool_calls : []).map((raw) => {
      const fn = object(object(raw)?.function);
      const id = object(raw)?.id;
      let args: Record<string, unknown> | undefined;
      try {
        args = object(JSON.parse(String(fn?.arguments)));
      } catch (error) {
        throw new ChatCompletionError(`tool_calls arguments must be JSON: ${errMessage(error)}`);
      }
      if (typeof id !== "string" || typeof fn?.name !== "string" || !args)
        throw new ChatCompletionError("tool_calls must be functions with an id, a name and JSON object arguments");
      toolNames.set(id, fn.name);
      return { type: "toolCall" as const, id, name: fn.name, arguments: args as ToolCall["arguments"] };
    });
    const content: (TextContent | ImageContent)[] = [];
    const parts =
      typeof message.content === "string"
        ? [{ type: "text", text: message.content }]
        : (message.content ?? (calls.length ? [] : undefined));
    if (!Array.isArray(parts)) throw new ChatCompletionError("Message content must be a string or an array of parts");
    for (const rawPart of parts) {
      const part = object(rawPart);
      if (part?.type === "text" && typeof part.text === "string") content.push({ type: "text", text: part.text });
      else if (part?.type === "image_url" && message.role === "user") {
        const url = object(part.image_url)?.url;
        const match =
          typeof url === "string"
            ? /^data:(image\/(?:png|jpeg|webp|gif));base64,([A-Za-z0-9+/=\r\n]+)$/.exec(url)
            : null;
        if (!match) throw new ChatCompletionError("Images must be inline data: URLs (png, jpeg, webp or gif)");
        content.push({ type: "image", mimeType: match[1]!, data: match[2]! });
      } else throw new ChatCompletionError("Content parts must be text, or image_url in user messages");
    }
    const text = content
      .filter((part) => part.type === "text")
      .map((part) => part.text)
      .join("\n");
    if (message.role === "system" || message.role === "developer") systems.push(text);
    else if (message.role === "user") context.messages.push({ role: "user", content, timestamp: Date.now() });
    else if (message.role === "tool") {
      const toolCallId = String(message.tool_call_id);
      const toolName = toolNames.get(toolCallId);
      if (!toolName) throw new ChatCompletionError(`No earlier assistant tool call has the id ${toolCallId}`);
      context.messages.push({
        role: "toolResult",
        toolCallId,
        toolName,
        content,
        isError: false,
        timestamp: Date.now(),
      });
    } else
      context.messages.push({
        role: "assistant",
        content: [{ type: "text", text }, ...calls],
        api: model.api,
        provider: model.provider,
        model: model.id,
        usage: zeroUsage(),
        stopReason: calls.length ? "toolUse" : "stop",
        timestamp: Date.now(),
      });
  }
  context.tools = tools.map((raw) => {
    const fn = object(object(raw)?.function);
    if (typeof fn?.name !== "string") throw new ChatCompletionError("tools must be functions with a name");
    return {
      name: fn.name,
      description: typeof fn.description === "string" ? fn.description : "",
      parameters: Type.Unsafe(object(fn.parameters) ?? { type: "object", properties: {} }),
    };
  });
  const format = object(body.response_format);
  const schema = object(object(format?.json_schema)?.schema);
  if (format && (format.type !== "json_schema" || !schema))
    throw new ChatCompletionError("response_format must be a json_schema with a schema");
  if (schema) {
    const { tool, instruction } = structuredResult(schema, purpose);
    context.tools.push(tool);
    systems.push(instruction);
  }
  const structuredChoice = { type: "function", function: { name: "structured_result" } };
  const choice = schema && !tools.length ? structuredChoice : body.tool_choice;
  const named = object(object(choice)?.function)?.name;
  const wanted = typeof named === "string" ? `the ${named} tool` : "one of the tools";
  const forced = choice === "required" || typeof named === "string";
  const unforced = forced && !modelSupportsForcedToolChoice(model);
  if (unforced && choice !== structuredChoice) systems.push(`Answer by calling ${wanted}.`);
  context.systemPrompt = systems.join("\n\n");
  const limit = body.max_completion_tokens ?? body.max_tokens ?? model.maxTokens;
  if (typeof limit !== "number" || !Number.isSafeInteger(limit) || limit <= 0)
    throw new ChatCompletionError("max_tokens must be a positive integer");
  const runtime = await buildModelRuntime(route.keys, route.gateway, purpose);
  const modelApi = model.api;
  const result = await runtime.completeSimple(model, context, {
    signal,
    maxTokens: Math.min(limit, model.maxTokens),
    maxRetries: 0,
    onPayload:
      choice === undefined && body.parallel_tool_calls === undefined
        ? undefined
        : (raw) => {
            const payload = object(raw);
            if (!payload) throw new ChatCompletionError("Invalid model request");
            return { ...payload, ...toolOptions(modelApi, unforced ? "auto" : choice, body.parallel_tool_calls) };
          },
  });
  const usage = {
    prompt_tokens: result.usage.input + result.usage.cacheRead + result.usage.cacheWrite,
    completion_tokens: result.usage.output,
    total_tokens: result.usage.totalTokens,
  };
  if (result.stopReason === "error" || result.stopReason === "aborted" || result.stopReason === "length")
    throw new ChatCompletionError(
      `${routeLabel(route)} could not complete the ${purpose} request: ${result.errorMessage ?? result.stopReason}`,
      502,
      usage,
      result.stopReason === "error" ? completionFailure(result) : result.stopReason,
    );
  const structured = schema
    ? result.content.find((part) => part.type === "toolCall" && part.name === "structured_result")
    : undefined;
  const toolCalls = result.content.flatMap((part) =>
    part.type === "toolCall" && part !== structured
      ? [{ id: part.id, type: "function", function: { name: part.name, arguments: JSON.stringify(part.arguments) } }]
      : [],
  );
  const text =
    structured?.type === "toolCall"
      ? JSON.stringify(structured.arguments)
      : result.content
          .filter((part) => part.type === "text")
          .map((part) => part.text)
          .join("");
  const called = result.content.flatMap((part) => (part.type === "toolCall" ? [part.name] : []));
  if ((forced || schema) && !called.some((name) => typeof named !== "string" || name === named))
    throw new ChatCompletionError(
      `${routeLabel(route)} did not call ${wanted}; it called ${JSON.stringify(called)} and replied ${JSON.stringify(text)}`,
      502,
      usage,
      "missing_tool",
    );
  return {
    id: `${purpose}-${randomUUID()}`,
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model: route.modelId,
    choices: [
      {
        index: 0,
        message: { role: "assistant", content: text, tool_calls: toolCalls.length ? toolCalls : undefined },
        finish_reason: toolCalls.length ? "tool_calls" : "stop",
      },
    ],
    usage,
  };
}
