import type { AgentMessage } from "@earendil-works/pi-agent-core";
import {
  itemsToMessages,
  messageText,
  type AssistantWork,
  type HistoryApprovalDecision,
  type HistorySystemNote,
  type SubagentMailRef,
} from "./core-bridge.ts";
import { activityItems, isHidden, isNarration, retractedReason, type Item } from "./items.ts";
import { replyVersions } from "./reply-versions.ts";
import { collectReactions } from "./slack-view.ts";
import { slackWireToMarkdown, slackWireToPlain, stripSlackDirectives, wireTokens, splitOnce } from "./slack-text.ts";
import { plainMentions } from "./mention-wire.ts";
import { charForName } from "./emoji-picker.ts";
import { viaSourceText } from "./via-label.ts";
import { workSeconds, workedLabel } from "./work-duration.ts";
import { activityDescription, activityGroupSummary, sessionPresentation } from "./activity-presentation.ts";
import { rowArgs, rowTool, toolBody, toolCategory, toolRowKind, type ToolRowModel } from "./timeline.ts";
import { toolRowText } from "./tool-row-text.ts";
import { approvalRecordText } from "./approval-call.ts";

interface UserRow {
  role: "user" | "user-with-attachments";
  entrySeq?: number;
  attachments?: Array<{ fileName: string; artifactId?: string }>;
  content: string;
  speaker?: string;
  speakerId?: string;
  steered?: boolean;
  ts?: string;
  edited?: boolean;
  deleted?: boolean;
  subagentMail?: SubagentMailRef;
}

type Row = Record<string, unknown> & { kind: string; seq?: number; activity?: number[] };

function mentionLinks(text: string): string {
  let out = "";
  let from = 0;
  for (const { at, end, inner } of wireTokens(text)) {
    if (!inner.startsWith("@")) continue;
    const [id, label] = splitOnce(inner.slice(1), "|");
    if (!id || id.includes(" ")) continue;
    const name = (label?.trim() || id.split("@")[0]!).replace(/[\\[\]]/g, "\\$&");
    out += `${text.slice(from, at)}[@${name}](qm-mention:${encodeURIComponent(id)})`;
    from = end;
  }
  return out + text.slice(from);
}

function display(message: AgentMessage, slack: boolean): { text: string; copy: string } {
  const raw = messageText(message);
  const role = (message as { role?: string }).role;
  if (role === "assistant") {
    const text = slack ? stripSlackDirectives(raw) : raw;
    return { text: mentionLinks(text), copy: slack ? text : plainMentions(text) };
  }
  if (slack) return { text: mentionLinks(slackWireToMarkdown(raw, charForName)), copy: slackWireToPlain(raw) };
  return { text: mentionLinks(raw), copy: plainMentions(raw) };
}

function narrationRow(item: Item, inlined: Set<number>): Row | null {
  if (!isNarration(item) || isHidden(item) || item.body.demoted === true || inlined.has(item.seq)) return null;
  const text = item.text?.trim() ? item.text : "";
  const reason = retractedReason(item);
  if (reason) return { kind: "retracted", seq: item.seq, reason, text };
  if (typeof item.body.prodded === "string" || !text) return null;
  return { kind: "narration", seq: item.seq, text: mentionLinks(text), copy: plainMentions(text) };
}

function workRows(
  work: AssistantWork["work"],
  inlined: Set<number>,
): { rows: Row[]; rest: number[]; seconds?: number } {
  const rows: Row[] = [];
  const calls = new Map<string, number[]>();
  let pending: number[] = [];
  for (const item of activityItems(work?.activity ?? [])) {
    const row = narrationRow(item, inlined);
    const group = item.kind === "ToolResult" && item.callId ? calls.get(item.callId) : undefined;
    if (row?.kind === "narration") {
      rows.push({ ...row, activity: pending });
      pending = [];
    } else if (row) rows.push(row);
    else if (group) group.push(item.seq);
    else {
      pending.push(item.seq);
      if (item.kind === "ToolCall" && item.callId) calls.set(item.callId, pending);
    }
  }
  if (!work || !activityItems(work.activity).length) return { rows, rest: pending };
  const seconds = workSeconds(work);
  const timed = pending.length ? undefined : rows.findLast((row) => row.activity?.length);
  if (timed) timed.seconds = seconds;
  return { rows, rest: pending, ...(timed ? {} : { seconds }) };
}

function noteRow(note: HistorySystemNote, slack: boolean): Row {
  if (note.note === "message_revision") {
    const who = note.byAgent ? "QM" : (note.speaker ?? "The user");
    const preview = slack ? slackWireToPlain(stripSlackDirectives(note.content)) : note.content;
    return {
      kind: "revision",
      action: note.action,
      ts: note.ts,
      label: `${who} ${note.action} ${note.byAgent ? "its" : "their"} message`,
      text: preview.trim(),
    };
  }
  if (note.note === "goal_cancelled") return { kind: "status", text: `Goal cancelled: ${note.content}` };
  if (note.note === "notice") return { kind: "status", text: note.content };
  const names = new Intl.ListFormat("en", { type: "conjunction" }).format(note.members.map((member) => member.name));
  return { kind: "status", text: `${note.by.name} ${note.action} ${names}` };
}

const NOTE_SOURCES: Record<HistorySystemNote["note"], Item["kind"]> = {
  message_revision: "Retraction",
  goal_cancelled: "Wake",
  members_changed: "Wake",
  notice: "Error",
};

const COLUMNS = {
  turnId: null,
  author: null,
  callId: null,
  elicitId: null,
  wakeCause: null,
  errorCode: null,
  text: null,
  tool: null,
  step: null,
  variant: null,
  isError: null,
  hidden: null,
  externalId: null,
  throughSeq: null,
  targetSeq: null,
  approved: null,
  blobSha: null,
};

const columns = (item: Partial<Item>): Item => ({ ...COLUMNS, ...item, body: item.body ?? {} }) as Item;

const TOOL_ICONS: Record<string, string> = {
  execute: "terminal",
  background: "terminal",
  read: "book-open",
  skill: "book-open",
  write: "pencil",
  publish: "rocket",
  recall: "brain",
  memory: "brain",
  history: "scroll-text",
};

type WireRow = { call: Partial<Item> | null; result: Partial<Item> | null; pending?: boolean };
type Status = NonNullable<AssistantWork["work"]>["status"];

function toolRow({ call, result, pending }: WireRow): ToolRowModel {
  const row = { call: call && columns(call), result: result && columns(result) };
  return pending && toolBody(row.result).blocked === "needs_approval"
    ? { ...row, pending: { requestId: "", command: "" } }
    : row;
}

function toolPresentation(wire: WireRow, status: Status): { label: string; icon: string; state: string } {
  const row = toolRow(wire);
  const session = sessionPresentation(row, status);
  const state = toolRowKind(row, status);
  if (session)
    return { label: [session.label, session.target, session.preview].filter(Boolean).join(" "), icon: "bot", state };
  const icon =
    { search: "search", read: "book-open" }[activityDescription(row).category as string] ??
    TOOL_ICONS[toolCategory(rowTool(row), rowArgs(row))] ??
    "wrench";
  return { label: toolRowText(row, status).visible, icon, state };
}

function transcriptRows(wire: Array<Partial<Item>>, slack: boolean): Row[] {
  const items = wire.map(columns);
  const messages = itemsToMessages(items);
  const sources = new Map(items.map((item) => [`${item.kind}:${item.createdAt}`, item.seq]));
  const versions = replyVersions(messages);
  const reactions = slack
    ? collectReactions(messages, (message) => messageText(message))
    : { onMessage: new Map<AgentMessage, Map<string, string[]>>(), reactionRows: new Set<AgentMessage>() };
  const rows: Row[] = [];
  for (const message of messages) {
    if (versions.superseded.has(message) || versions.absorbed.has(message) || reactions.reactionRows.has(message))
      continue;
    const role = (message as { role: string }).role;
    const timestamp = (message as { timestamp?: number }).timestamp;
    const tally = reactions.onMessage.get(message);
    const reacted = tally
      ? [...tally].map(([emoji, people]) => ({ emoji: charForName(emoji) ?? `:${emoji}:`, people }))
      : [];
    if (role === "user" || role === "user-with-attachments") {
      const user = message as unknown as UserRow;
      if (user.subagentMail) {
        rows.push({ kind: "subagent", seq: user.entrySeq, mail: user.subagentMail });
        continue;
      }
      rows.push({
        kind: "user",
        seq: user.entrySeq,
        ...display(message, slack),
        speaker: user.speaker,
        speakerId: user.speakerId,
        steered: user.steered === true,
        ts: user.ts,
        edited: user.edited === true,
        deleted: user.deleted === true,
        files: (user.attachments ?? []).map((file) => ({ name: file.fileName, artifactId: file.artifactId })),
        reactions: reacted,
        timestamp,
      });
    } else if (role === "assistant") {
      const reply = message as AssistantWork & {
        entrySeqs?: number[];
        stopReason?: string;
        errorMessage?: string;
        deliveredFiles?: unknown[];
      };
      const seqs = reply.entrySeqs ?? [];
      const activity = new Set(
        activityItems(reply.work?.activity ?? []).flatMap((item) => (item.body.demoted === true ? [] : [item.seq])),
      );
      const work = workRows(reply.work, versions.inlined);
      rows.push(...work.rows);
      if (reply.stopReason === "error") {
        rows.push({ kind: "error", seq: sources.get(`Error:${timestamp}`), text: reply.errorMessage ?? "", timestamp });
        continue;
      }
      rows.push({
        kind: "assistant",
        activity: work.rest,
        seconds: work.seconds,
        seq: seqs.find((seq) => !activity.has(seq)),
        at: seqs.length ? Math.max(...seqs) : undefined,
        ...display(message, slack),
        files: reply.deliveredFiles ?? [],
        stopped: reply.stopReason === "aborted",
        continuing: reply.continuing,
        via: reply.via ? viaSourceText(reply.via, reply.viaTitle) : undefined,
        earlier: (versions.earlier.get(message) ?? []).map((version) => display(version as AgentMessage, slack).text),
        reactions: reacted,
        timestamp,
      });
    } else if (role === "approval-decision") {
      const decision = message as unknown as HistoryApprovalDecision;
      const { verdict, what, expired, covers } = approvalRecordText(decision);
      rows.push({
        kind: "approval",
        seq: decision.entrySeq,
        approved: decision.approved,
        verdict,
        what,
        expired,
        covers,
        timestamp,
      });
    } else if (role === "system-note") {
      const note = message as unknown as HistorySystemNote;
      rows.push({ ...noteRow(note, slack), seq: sources.get(`${NOTE_SOURCES[note.note]}:${timestamp}`), timestamp });
    }
  }
  return rows;
}

Object.assign(globalThis, {
  transcript: {
    rows: (json: string, slack: boolean) =>
      JSON.stringify(transcriptRows(JSON.parse(json) as Array<Partial<Item>>, slack)),
    worked: (seconds: number) => workedLabel("Worked", seconds),
    slackPlain: slackWireToPlain,
    tool: (json: string, status: Status) => JSON.stringify(toolPresentation(JSON.parse(json) as WireRow, status)),
    summary: (json: string, status: Status) =>
      activityGroupSummary(
        (JSON.parse(json) as WireRow[]).map((row) => ({ kind: "tool" as const, row: toolRow(row) })),
        status,
      ).label,
  },
});
