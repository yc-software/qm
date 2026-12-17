import type { AgentMessage } from "@earendil-works/pi-agent-core";
import {
  itemsToMessages,
  messageText,
  subagentMailNote,
  type AssistantWork,
  type HistoryApprovalDecision,
  type HistorySystemNote,
  type SubagentMailRef,
} from "./core-bridge.ts";
import { activityItems, EMPTY_COLUMNS, isNarration, retractedReason, type Item } from "./items.ts";
import { replyVersions } from "./reply-versions.ts";
import { collectReactions } from "./slack-view.ts";
import { slackWireToMarkdown, slackWireToPlain, stripSlackDirectives } from "./slack-text.ts";
import { copyableText, mentionName, plainMentions, replaceMentions } from "./mention-wire.ts";
import { charForName } from "./emoji-picker.ts";
import { viaSourceText } from "./via-label.ts";
import { goalWorked, STOPPED_LABEL, stoppedLabel, workSeconds, workedLabel } from "./work-duration.ts";
import { activityGroupSummary, sessionPresentation, thinkingPresentation } from "./activity-presentation.ts";
import { shownNarration, toolBody, toolRowKind, type ToolRowModel } from "./timeline.ts";
import { toolIconName, toolRowText } from "./tool-row-text.ts";
import { approvalRecordText } from "./approval-call.ts";
import { membersChangedText, systemNoteText } from "./system-note-text.ts";
import { brandName } from "./brand-name.ts";
import { playgroundsIn } from "./playground.ts";
import {
  CONNECTOR_LABELS,
  connectorLinksIn,
  connectorService,
  connectorTitle,
  stripConnectorLinks,
  type ConnectorLink,
} from "./connector-link.ts";
import { setupCardsIn } from "./setup-cards.ts";
import { MODEL_BUDGET_SPENT } from "./model-budget.ts";
import {
  goalObjectiveLabel,
  goalStripShown,
  goalStripTitle,
  goalWorkedLabel,
  type GoalStripState,
} from "./goal-strip.ts";
import { workLabels } from "./native-work.ts";
import { installHostURL } from "./native-url.ts";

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
  return replaceMentions(
    text,
    (id, label) => `[@${mentionName(id, label).replace(/[\\[\]]/g, "\\$&")}](qm-mention:${encodeURIComponent(id)})`,
  );
}

interface Viewer {
  slack: boolean;
  readOnly: boolean;
  user?: string;
  origin?: string;
}

function display(message: AgentMessage, viewer: Viewer): { text: string; copy: string; links: ConnectorLink[] } {
  const raw = messageText(message);
  const role = (message as { role?: string }).role ?? "";
  const copy = copyableText(role, raw, viewer.slack);
  if (role !== "assistant")
    return { text: mentionLinks(viewer.slack ? slackWireToMarkdown(raw, charForName) : raw), copy, links: [] };
  const shown = viewer.slack ? stripSlackDirectives(raw) : raw;
  const links = viewer.origin && shown.trim() ? connectorLinksIn(shown, viewer.origin) : [];
  return { text: mentionLinks(links.length ? stripConnectorLinks(shown, links) : shown), copy, links };
}

function cards(links: ConnectorLink[], work: AssistantWork["work"]): Record<string, unknown[]> {
  const slackSetup = (link: ConnectorLink) => link.provider === "slack-bot";
  return {
    connections: links
      .filter((link) => !slackSetup(link))
      .map((link) => ({ service: connectorService(link), title: connectorTitle(link), url: link.url })),
    setups: [
      ...links.filter(slackSetup).map((link) => ({ kind: "add_to_slack", toolkit: "", name: "", callId: link.url })),
      ...setupCardsIn(work?.activity).map((card) => ({
        ...card,
        name: CONNECTOR_LABELS[card.toolkit]?.name ?? card.toolkit,
      })),
    ],
  };
}

function narrationRow(item: Item, inlined: Set<number>): Row | null {
  if (!isNarration(item) || inlined.has(item.seq) || !shownNarration(item)) return null;
  const text = item.text ?? "";
  const reason = retractedReason(item);
  if (reason) return { kind: "retracted", seq: item.seq, reason, text };
  return { kind: "narration", seq: item.seq, text: mentionLinks(text), copy: plainMentions(text) };
}

type WorkHeader = { worked: string } | { stoppedAfter: string };

function workRows(
  work: AssistantWork["work"],
  inlined: Set<number>,
  stopped: boolean,
): { rows: Row[]; rest: number[]; header?: WorkHeader } {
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
  const header = stopped ? { stoppedAfter: stoppedLabel(seconds) } : { worked: workedLabel("Worked", seconds) };
  const timed = pending.length ? undefined : rows.findLast((row) => row.activity?.length);
  if (timed) Object.assign(timed, header);
  return { rows, rest: pending, ...(timed ? {} : { header }) };
}

function noteRow(note: HistorySystemNote, viewer: Viewer): Row {
  if (note.note !== "members_changed") {
    const { label, preview } = systemNoteText(note, brandName());
    if (note.note === "message_revision")
      return { kind: "revision", action: note.action, ts: note.ts, label, text: preview };
    return { kind: "status", text: [label, preview].filter(Boolean).join(" ") };
  }
  return { kind: "status", text: membersChangedText(note, viewer.user) };
}

const columns = (item: Partial<Item>): Item => ({ ...EMPTY_COLUMNS, ...item, body: item.body ?? {} }) as Item;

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
  const icon = toolIconName(row, Boolean(session));
  if (session)
    return { label: [session.label, session.target, session.preview].filter(Boolean).join(" "), icon, state };
  return { label: toolRowText(row, status).visible, icon, state };
}

function transcriptRows(wire: Array<Partial<Item>>, viewer: Viewer): Row[] {
  const messages = itemsToMessages(wire.map(columns));
  const versions = replyVersions(messages);
  const latest = messages.findLast((message) => (message as { role?: string }).role !== "system-note");
  const reactions = viewer.slack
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
        const { title, sessionId, kind } = user.subagentMail;
        rows.push({ kind: "subagent", seq: user.entrySeq, mail: { title, sessionId, note: subagentMailNote(kind) } });
        continue;
      }
      const { text, copy } = display(message, viewer);
      rows.push({
        kind: "user",
        seq: user.entrySeq,
        text,
        copy,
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
      const reply = message as AssistantWork & { stopReason?: string; errorMessage?: string };
      const seqs = reply.entrySeqs ?? [];
      const activity = new Set(
        activityItems(reply.work?.activity ?? []).flatMap((item) => (item.body.demoted === true ? [] : [item.seq])),
      );
      const stopped = reply.stopReason === "aborted";
      const work = workRows(reply.work, versions.inlined, stopped);
      rows.push(...work.rows);
      if (reply.stopReason === "error") {
        const modelConnect = reply.setupCard === "model_connect";
        rows.push({
          kind: "error",
          seq: reply.entrySeqs?.[0],
          text: modelConnect ? `${MODEL_BUDGET_SPENT}.` : (reply.errorMessage ?? ""),
          ...(modelConnect ? { modelConnect: !viewer.readOnly && message === latest } : {}),
          timestamp,
        });
        continue;
      }
      const { text, copy, links } = display(message, viewer);
      rows.push({
        kind: "assistant",
        activity: work.rest,
        ...work.header,
        seq: seqs.find((seq) => !activity.has(seq)),
        at: seqs.length ? Math.max(...seqs) : undefined,
        text,
        copy,
        ...cards(links, reply.work),
        files: reply.deliveredFiles ?? [],
        playgrounds: playgroundsIn(reply.work?.activity),
        stopped: stopped && !activityItems(reply.work?.activity ?? []).length ? STOPPED_LABEL : undefined,
        continuing: reply.continuing,
        via: reply.via ? viaSourceText(reply.via, reply.viaTitle) : undefined,
        earlier: (versions.earlier.get(message) ?? []).map((version) => display(version as AgentMessage, viewer).text),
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
      rows.push({ ...noteRow(note, viewer), seq: note.entrySeq, timestamp });
    }
  }
  return rows;
}

function goalStrip(
  wire: Array<Partial<Item>>,
  goal: GoalStripState,
  streaming: boolean,
): { title: string; objective: string; worked: string; paused: boolean } | null {
  if (!goalStripShown(goal)) return null;
  return {
    title: goalStripTitle(goal, streaming),
    objective: goalObjectiveLabel(goal.objective),
    worked: goalWorkedLabel(goalWorked(itemsToMessages(wire.map(columns)), goal), goal.floor),
    paused: goal.status === "paused",
  };
}

installHostURL();

Object.assign(globalThis, {
  transcript: {
    ...workLabels,
    rows: (json: string, viewer: string) =>
      JSON.stringify(transcriptRows(JSON.parse(json) as Array<Partial<Item>>, JSON.parse(viewer) as Viewer)),
    goalStrip: (json: string, goal: string, streaming: boolean) =>
      JSON.stringify(
        goalStrip(JSON.parse(json) as Array<Partial<Item>>, JSON.parse(goal) as GoalStripState, streaming),
      ),
    worked: (seconds: number) => workedLabel("Worked", seconds),
    slackPlain: slackWireToPlain,
    thinking: (text: string, live: boolean) => JSON.stringify(thinkingPresentation(text, live)),
    tool: (json: string, status: Status) => JSON.stringify(toolPresentation(JSON.parse(json) as WireRow, status)),
    summary: (json: string, status: Status) =>
      activityGroupSummary(
        (JSON.parse(json) as WireRow[]).map((row) => ({ kind: "tool" as const, row: toolRow(row) })),
        status,
      ).label,
  },
});
