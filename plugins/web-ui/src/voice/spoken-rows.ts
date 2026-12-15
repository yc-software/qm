import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { placeholderAssistant, type AssistantWork } from "../core-bridge.ts";
import type { Item } from "../items.ts";
import { messageEntrySeqs } from "../message-link.ts";
import type { SpokenView, VoiceCaption } from "./spoken.ts";

type Row = AssistantWork & { entrySeqs?: number[] };

const captionRows = new WeakMap<VoiceCaption, AgentMessage>();

function spokenRow(text: string, at: number, seq: number | null, spokenTo?: string): AgentMessage {
  const row: Row = {
    ...placeholderAssistant(),
    ...(seq === null ? {} : { entrySeqs: [seq] }),
    ...(spokenTo ? { spokenTo } : {}),
    spoken: true,
    content: [{ type: "text", text }],
    timestamp: at,
  };
  return row as AgentMessage;
}

function repliesTo(run: unknown): (row: AgentMessage) => boolean {
  return (row) => {
    const { role, runId } = row as AssistantWork;
    return typeof run === "string" && role === "assistant" && runId === run;
  };
}

function placeBefore(rows: AgentMessage[], row: AgentMessage, run: unknown): void {
  const reply = rows.findIndex(repliesTo(run));
  rows.splice(reply < 0 ? rows.length : reply, 0, row);
}

export function spokenWords(item: Item): string | null {
  const { action, text } = item.body;
  return item.kind === "Retraction" && action === "spoken" && typeof text === "string" && text ? text : null;
}

export function applySpoken(rows: AgentMessage[], item: Item): boolean {
  const text = spokenWords(item);
  if (text === null) return false;
  const { runId, before, speakerId } = item.body;
  const spokenTo = typeof speakerId === "string" && speakerId ? speakerId : undefined;
  const voiced = rows.findLast(repliesTo(runId)) as Row | undefined;
  if (voiced && !voiced.spoken && voiced === rows.at(-1)) {
    voiced.content = [{ type: "text", text }];
    voiced.spoken = true;
    if (spokenTo) voiced.spokenTo = spokenTo;
    voiced.entrySeqs = [...(voiced.entrySeqs ?? []), item.seq];
    return true;
  }
  if (voiced && !voiced.spoken) voiced.content = [];
  placeBefore(rows, spokenRow(text, item.createdAt, item.seq, spokenTo), before);
  return true;
}

export function withCaptions(messages: AgentMessage[], view: SpokenView | null): AgentMessage[] {
  const captions = view?.captions() ?? [];
  if (!captions.length) return messages;
  const recorded = new Set(messages.flatMap(messageEntrySeqs));
  const rows = [...messages];
  for (const caption of captions) {
    if (caption.seq !== null && recorded.has(caption.seq)) continue;
    let row = captionRows.get(caption);
    if (!row) {
      row = spokenRow(caption.text, caption.at, caption.seq);
      captionRows.set(caption, row);
    }
    placeBefore(rows, row, caption.before);
  }
  return rows;
}

export function voicedAloud(message: AgentMessage, view: SpokenView | null): boolean {
  const reply = message as AssistantWork;
  const run = reply.role === "assistant" && !reply.spoken && reply.runId;
  return Boolean(run && view?.mutes(run));
}
