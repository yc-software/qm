import type { TestContext } from "node:test";

type SseEvent = Record<string, unknown>;

export const sseBody = (events: SseEvent[]) =>
  events.map((event) => `event: ${event.type as string}\ndata: ${JSON.stringify(event)}\n\n`).join("");

export const sse = (events: SseEvent[]) =>
  new Response(sseBody(events), { status: 200, headers: { "content-type": "text/event-stream" } });

export function textReplyEvents(text: string, { thinking = "", stopReason = "end_turn" } = {}): SseEvent[] {
  const at = thinking ? 1 : 0;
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
    ...(thinking
      ? [
          { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "" } },
          { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking } },
          { type: "content_block_stop", index: 0 },
        ]
      : []),
    { type: "content_block_start", index: at, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index: at, delta: { type: "text_delta", text } },
    { type: "content_block_stop", index: at },
    { type: "message_delta", delta: { stop_reason: stopReason }, usage: { output_tokens: 3 } },
    { type: "message_stop" },
  ];
}

export const anthropicStream = (text: string, stopReason = "end_turn") =>
  sseBody(textReplyEvents(text, { stopReason }));

export function recordRequests(t: TestContext, reply = "ok"): Array<{ url: string; headers: Headers; body: string }> {
  const requests: Array<{ url: string; headers: Headers; body: string }> = [];
  const originalFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
  });
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    requests.push({ url: String(url), headers: new Headers(init?.headers), body: String(init?.body ?? "") });
    return new Response(anthropicStream(reply), { headers: { "content-type": "text/event-stream" } });
  }) as typeof fetch;
  return requests;
}

export const contextHeaders = (headers: Headers) =>
  Object.fromEntries([...headers].filter(([name]) => name.startsWith("x-qm-")));
