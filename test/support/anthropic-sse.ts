type StreamEvent = Record<string, unknown>;

const frame = (event: StreamEvent): string => `event: ${event.type as string}\ndata: ${JSON.stringify(event)}\n\n`;
const SSE_HEADERS = { "content-type": "text/event-stream" };

export function sse(events: StreamEvent[]): Response {
  return new Response(events.map(frame).join(""), { status: 200, headers: SSE_HEADERS });
}

export function gatedSse(events: StreamEvent[], gate: Promise<void>): Response {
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

export function textReplyEvents(text: string): StreamEvent[] {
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
    { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 3 } },
    { type: "message_stop" },
  ];
}

export function toolUseEvents(id: string, name: string, input: unknown): StreamEvent[] {
  const events = textReplyEvents("");
  events[1] = { type: "content_block_start", index: 0, content_block: { type: "tool_use", id, name, input: {} } };
  events[2] = {
    type: "content_block_delta",
    index: 0,
    delta: { type: "input_json_delta", partial_json: JSON.stringify(input) },
  };
  events[4] = { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 3 } };
  return events;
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
