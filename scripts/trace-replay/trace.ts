import { readFileSync } from "node:fs";
import type { Message } from "@earendil-works/pi-ai";
import type { Item } from "../../src/sessions/items.ts";
import { forModelContext } from "../../src/agent/context-compaction.ts";
import {
  OMITTED_IMAGE_TEXT,
  reconstructMessagesFromHistory,
  recordedToolArguments,
  type PiReplayMessage,
} from "../../src/agent/replay.ts";

export interface TraceTool {
  name: string;
  description: string;
  input_schema: Record<string, unknown>;
}

export interface Trace {
  version: 1;
  sessionId: string;
  turnSeq: number;
  model: string;
  system: string;
  tools: TraceTool[];
  items: Item[];
}

export interface RecordedCall {
  tool: string;
  args: Record<string, unknown>;
  output: string;
  isError: boolean;
}

export interface TurnSplit {
  startMessages: Message[];
  originalTurn: Item[];
}

export function readTrace(path: string): Trace {
  const trace = JSON.parse(readFileSync(path, "utf8")) as Trace;
  if (trace.version !== 1) throw new Error(`${path}: expected a trace file with "version": 1`);
  return trace;
}

export function splitTurn(trace: Trace): TurnSplit {
  const opening = trace.items.find((item) => item.seq === trace.turnSeq);
  if (!opening) throw new Error(`trace has no item with seq ${trace.turnSeq} (the turn's opening message)`);
  const before = trace.items.filter((item) => item.seq <= trace.turnSeq);
  const originalTurn = trace.items.filter((item) => item.seq > trace.turnSeq && item.turnId === opening.turnId);
  return { startMessages: reconstructMessagesFromHistory(forModelContext(before)).map(withoutImages), originalTurn };
}

function withoutImages(message: PiReplayMessage): Message {
  if (message.role === "assistant" || typeof message.content === "string") return message;
  const content = message.content.map((block) =>
    block.type === "image" ? { type: "text" as const, text: OMITTED_IMAGE_TEXT } : block,
  );
  return { ...message, content } as Message;
}

export function recordedCalls(items: readonly Item[]): RecordedCall[] {
  const results = new Map(items.filter((item) => item.kind === "ToolResult").map((item) => [item.callId, item]));
  return items.flatMap((call) => {
    const result = call.kind === "ToolCall" ? results.get(call.callId) : undefined;
    if (!call.tool || !result) return [];
    return [
      {
        tool: call.tool,
        args: recordedToolArguments(call),
        output: result.text ?? "",
        isError: result.isError === true,
      },
    ];
  });
}

export function turnDate(trace: Trace): string {
  const opening = trace.items.find((item) => item.seq === trace.turnSeq);
  return new Date(opening?.createdAt ?? Date.now()).toString();
}

export function originalReply(originalTurn: readonly Item[]): string {
  return originalTurn
    .filter((item) => item.kind === "AgentMessage")
    .map((item) => item.text ?? "")
    .join("\n\n");
}
