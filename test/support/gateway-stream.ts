import type { TestContext } from "node:test";
import { createModelRoutes } from "../../src/model/model-route.ts";

type SseEvent = Record<string, unknown>;

const frame = (event: SseEvent): string => `event: ${event.type as string}\ndata: ${JSON.stringify(event)}\n\n`;
const SSE_HEADERS = { "content-type": "text/event-stream" };

export const sseBody = (events: SseEvent[]) => events.map(frame).join("");

export const sse = (events: SseEvent[]) => new Response(sseBody(events), { status: 200, headers: SSE_HEADERS });

export function gatedSse(events: SseEvent[], gate: Promise<void>): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      for (const event of events.slice(0, -1)) controller.enqueue(encoder.encode(frame(event)));
      await gate;
      controller.enqueue(encoder.encode(frame(events.at(-1)!)));
      controller.close();
    },
  });
  return new Response(stream, { status: 200, headers: SSE_HEADERS });
}

export function replyEvents(blocks: SseEvent[], stop: string): SseEvent[] {
  return [
    {
      type: "message_start",
      message: {
        id: "msg_1",
        type: "message",
        role: "assistant",
        content: [],
        model: "claude-test",
        stop_reason: null,
        usage: { input_tokens: 5, output_tokens: 0 },
      },
    },
    ...blocks.flatMap((block, index) => [
      { type: "content_block_start", index, content_block: emptyBlock(block) },
      ...blockDeltas(block).map((delta) => ({ type: "content_block_delta", index, delta })),
      { type: "content_block_stop", index },
    ]),
    { type: "message_delta", delta: { stop_reason: stop }, usage: { output_tokens: 3 } },
    { type: "message_stop" },
  ];
}

function emptyBlock(block: SseEvent): SseEvent {
  if (block.type === "thinking") return { type: "thinking", thinking: "" };
  if (block.type === "text") return { type: "text", text: "" };
  return { type: "tool_use", id: block.id, name: block.name, input: {} };
}

function blockDeltas(block: SseEvent): SseEvent[] {
  if (block.type === "thinking") {
    return [
      { type: "thinking_delta", thinking: block.thinking },
      { type: "signature_delta", signature: block.signature },
    ];
  }
  if (block.type === "text") return [{ type: "text_delta", text: block.text }];
  return [{ type: "input_json_delta", partial_json: JSON.stringify(block.input) }];
}

export function textReplyEvents(text: string, stopReason = "end_turn"): SseEvent[] {
  return replyEvents([{ type: "text", text }], stopReason);
}

export function toolUseEvents(id: string, name: string, input: unknown): SseEvent[] {
  return replyEvents([{ type: "tool_use", id, name, input }], "tool_use");
}

export function withoutCacheControl(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withoutCacheControl);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value)
      .filter(([key]) => key !== "cache_control")
      .map(([key, v]) => [key, withoutCacheControl(v)]),
  );
}

export const anthropicStream = (text: string, stopReason = "end_turn") => sseBody(textReplyEvents(text, stopReason));

export function recordRequests(t: TestContext, reply = "ok"): Array<{ url: string; headers: Headers; body: string }> {
  const requests: Array<{ url: string; headers: Headers; body: string }> = [];
  t.mock.method(globalThis, "fetch", async (url: string | URL | Request, init?: RequestInit) => {
    requests.push({ url: String(url), headers: new Headers(init?.headers), body: String(init?.body ?? "") });
    return new Response(anthropicStream(reply), { headers: SSE_HEADERS });
  });
  return requests;
}

export const contextHeaders = (headers: Headers) =>
  Object.fromEntries([...headers].filter(([name]) => name.startsWith("x-qm-")));

export const gatewayRoutes = (models: Record<string, string>, defaultModelId?: string) =>
  createModelRoutes({
    defaultModelId,
    modelGateway: {
      url: "https://gateway.test",
      apiKey: "k",
      apiKeyHeader: "api-key",
      models,
      actorKey: "test-actor-key",
    },
  });
