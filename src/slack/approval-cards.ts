import { clip, inlineCode } from "./util.ts";
import { escapeSlackText, slackSectionBlocks } from "./mrkdwn.ts";
import { isSystemActor, wornOn, type Destination, type Session, type TurnRequest } from "../types.ts";
import { automationDestination } from "../core/turn-origin.ts";
import { isSubagentThreadRef } from "../sessions/session-syscalls.ts";
import { swallowAs } from "../util/errors.ts";
import { trimTrailingSlashes } from "../util/text.ts";
import { personaWornBy } from "../personas/persona-service.ts";
import { accountOf } from "../surfaces/contract.ts";
import { principalDestination } from "../reach/reach.ts";
import { parseDeliveryTarget } from "./delivery.ts";
import { turnSurface } from "../surfaces/turn-flow.ts";
import { approvalHeading, plainWords, toolWords } from "../../plugins/chassis/src/approval-title.ts";
import {
  type ApprovalDecisionRecord,
  type CardButton,
  type PendingApproval,
  type ToolCallView,
  approvalCardValue,
  replayableTurn,
  argText,
  grantedCoverage,
  toolCallView,
} from "../surfaces/approval-cards.ts";

export interface SlackApprovalMessage {
  text: string;
  blocks: Array<Record<string, unknown>>;
}

const APPROVAL_BLOCK_PREFIX = "hilo_approval:";
const ORIGIN_BLOCK_ID = "hilo_origin";
const SCREEN_HEADING = "My security screen flagged part of this message. Allow it?";
const INLINE_COMMAND_MAX = 1_800;
const COMMAND_SECTIONS_MAX = 6;
const CALL_LINE_MAX = 200;
const CALL_LIST_LINES = 10;
const CONFIRM_TEXT_MAX = 300;
const REVIEW_PAGE_BLOCKS = 45;

export function slackLink(url: string | undefined, words: string): string {
  return url && /^https?:\/\//.test(url) ? `<${url.replaceAll("|", "%7C").replaceAll(">", "%3E")}|${words}>` : words;
}

export function slackButton(b: CardButton): Record<string, unknown> {
  return {
    type: "button",
    text: { type: "plain_text", text: b.label },
    action_id: b.actionId,
    value: b.value,
    ...(b.style ? { style: b.style } : {}),
  };
}

export interface ApprovalRequester {
  actor?: { externalId?: string };
  surfaceOrigin?: { author?: { surface?: string; id?: string } };
}

export function approvalDeliveryRecipient(request: ApprovalRequester | undefined): string | undefined {
  const id = request?.actor?.externalId;
  if (!id || isSystemActor(id)) return undefined;
  const author = request?.surfaceOrigin?.author;
  return author?.surface === "slack" && author.id ? author.id : id;
}

export function slackApprovalCardRoute(request: TurnRequest): Destination | undefined {
  const actorId = request.actor.externalId;
  const recipient = approvalDeliveryRecipient(request);
  if (!actorId || !recipient) return undefined;
  const origin = request.surfaceOrigin;
  const threadTs = request.conversation?.kind === "dm" ? origin?.replyThread : undefined;
  return {
    ...principalDestination(actorId, actorId),
    target: recipient,
    ...(threadTs ? { threadTs } : {}),
    ...(origin ? { account: accountOf(origin) } : {}),
  };
}

export async function slackApprovalCard(
  deps: Parameters<typeof personaWornBy>[0],
  request: TurnRequest,
  session: Pick<Session, "id" | "scopeId"> | null,
): Promise<Destination | undefined> {
  const card = slackApprovalCardRoute(request);
  if (!card || !session) return card;
  const what = `an approval card for session ${session.id}`;
  const persona = await personaWornBy(deps, request.personaId, request.actor.externalId, session.scopeId, what);
  return persona ? wornOn(card, persona) : card;
}

export interface ApprovalAskedIn {
  slack?: { channel: string; ts: string };
  group?: true;
}

export function approvalAskedIn(request: Record<string, unknown> | undefined): ApprovalAskedIn | null {
  const turn = request as
    | (Pick<TurnRequest, "origin" | "surfaceTools" | "deliveryTarget"> & {
        surface?: string;
        conversation?: { kind?: string; threadRef?: string };
      })
    | undefined;
  if (!turn) return null;
  const offSlack =
    turnSurface(turn) !== "slack" ||
    Boolean(automationDestination(turn)) ||
    isSubagentThreadRef(turn.conversation?.threadRef ?? "");
  if (offSlack) return {};
  if (turn.conversation?.kind === "dm") return null;
  const { channel, threadTs } = parseDeliveryTarget(turn.deliveryTarget ?? "");
  return {
    ...(channel && threadTs ? { slack: { channel, ts: threadTs } } : {}),
    ...(turn.conversation?.kind === "group" ? { group: true as const } : {}),
  };
}

export async function approvalOriginUrl(
  origin: { slack?: { channel: string; ts: string }; sessionId?: string; seq?: number },
  client: any,
  chatWebUrl?: string,
): Promise<string | undefined> {
  if (origin.slack) {
    const result = await client.chat
      .getPermalink({ channel: origin.slack.channel, message_ts: origin.slack.ts })
      .catch(swallowAs("slack: approval origin link", null));
    if (typeof result?.permalink === "string") return result.permalink;
  }
  if (!chatWebUrl || !origin.sessionId) return undefined;
  const url = new URL(`${trimTrailingSlashes(chatWebUrl)}/s/${encodeURIComponent(origin.sessionId)}`);
  if (origin.seq !== undefined) url.searchParams.set("seq", String(origin.seq));
  return url.toString();
}

export function approvalOriginBlock(asked: ApprovalAskedIn, url: string | undefined): Record<string, unknown> {
  let from = slackLink(url, "a conversation in QM");
  if (asked.slack)
    from = asked.group ? slackLink(url, "a group DM") : `${slackLink(url, "a thread")} in <#${asked.slack.channel}>`;
  return { type: "context", block_id: ORIGIN_BLOCK_ID, elements: [{ type: "mrkdwn", text: `From ${from}` }] };
}

export function withOrigin(
  blocks: Array<Record<string, unknown>>,
  posted: ReadonlyArray<Record<string, unknown>>,
): Array<Record<string, unknown>> {
  const origin = posted.find((block) => block.block_id === ORIGIN_BLOCK_ID);
  if (!origin) return blocks;
  const controls = blocks.findIndex((block) => block.type === "actions");
  return blocks.toSpliced(controls < 0 ? blocks.length : controls, 0, origin);
}

export interface ApprovalCardDestination {
  toDm: boolean;
  channelPointer: string;
}

export function approvalCardDestination(threadOnly: boolean): ApprovalCardDestination {
  return threadOnly
    ? { toDm: true, channelPointer: "I sent you a DM to approve before I run that." }
    : { toDm: false, channelPointer: "" };
}

const DECISION_DETAIL_MAX = 1_500;

type Block = Record<string, unknown>;

type ShownApproval = Pick<PendingApproval, "command"> & Partial<PendingApproval>;

function argLines(args: Record<string, unknown>): string[] {
  return Object.entries(args).map(([key, value]) => {
    const text = argText(value);
    return text.includes("\n")
      ? `${escapeSlackText(key)}:\n\`\`\`${escapeSlackText(text.replaceAll("`", "'"))}\`\`\``
      : `${escapeSlackText(key)}: ${inlineCode(escapeSlackText(text))}`;
  });
}

function toolLine(view: ToolCallView): string {
  return view.tool ? `${view.label} / ${view.tool}` : view.label;
}

function isDescribed(p: ShownApproval, view: ToolCallView | null): boolean {
  return Boolean(view || p.purpose?.trim() || p.summary?.trim());
}

function cardTitle(p: ShownApproval, view: ToolCallView | null): string {
  return approvalHeading(p, view && { tool: view.tool ?? view.label });
}

function toolNamedApartFrom(title: string, view: ToolCallView): string[] {
  const words = toolWords(view.tool ?? view.label);
  return words.toLowerCase() === plainWords(title).toLowerCase() ? [] : [words];
}

function sentOnOneLine(view: ToolCallView, lead: string[] = []): string | null {
  const sent = Object.entries(view.args).map(([key, value]) => `${plainWords(key)}: ${argText(value) || '""'}`);
  const line = [...lead, ...sent].join(" · ");
  return line && line.length <= CALL_LINE_MAX && !line.includes("\n") ? line : null;
}

function titleBlock(text: string): Block {
  return {
    type: "rich_text",
    elements: [{ type: "rich_text_section", elements: [{ type: "text", text, style: { bold: true } }] }],
  };
}

function numberedBlock(lines: string[]): Block {
  const elements = lines.map((text) => ({ type: "rich_text_section", elements: [{ type: "text", text }] }));
  return { type: "rich_text", elements: [{ type: "rich_text_list", style: "ordered", elements }] };
}

function sectionBlock(text: string): Block {
  return { type: "section", text: { type: "mrkdwn", text } };
}

function contextBlock(text: string): Block {
  return { type: "context", elements: [{ type: "mrkdwn", text }] };
}

function literalContextBlock(text: string): Block {
  return { type: "context", elements: [{ type: "plain_text", text, emoji: false }] };
}

function button(actionId: string, label: string, value: string, more: Block = {}): Block {
  return { type: "button", text: { type: "plain_text", text: label }, action_id: actionId, value, ...more };
}

function withRevoke(line: string, settingsUrl: string | undefined): string {
  return `${line} Revoke in ${settingsUrl ? `<${settingsUrl}|Settings>` : "Settings on the web"}.`;
}

function tooLong(heading: string, originUrl: string | undefined): string {
  return `${heading} too long to show in Slack. Open ${slackLink(originUrl, "this conversation in QM")} on the web to review and approve it.`;
}

interface ShownCall {
  p: ShownApproval;
  view: ToolCallView | null;
  named: string;
  title: string;
  viewArgs: string[];
  shownArgs: boolean;
  longCommand: boolean;
  sections: Block[];
  reviewable: boolean;
}

function shownCall(p: ShownApproval): ShownCall {
  const view = toolCallView(p);
  const named = p.kind === "input" ? SCREEN_HEADING : cardTitle(p, view);
  const viewArgs = view ? argLines(view.args) : [];
  const shownArgs = view !== null && viewArgs.join("\n").length <= INLINE_COMMAND_MAX;
  const longCommand = p.kind !== "input" && !shownArgs && (view !== null || p.command.length > INLINE_COMMAND_MAX);
  const longText = view ? JSON.stringify(view.args, null, 2) : p.command;
  const sections = longCommand ? slackSectionBlocks(longText, { code: true }) : [];
  return {
    p,
    view,
    named,
    title: clip(named, 400).replaceAll("\n", " "),
    viewArgs,
    shownArgs,
    longCommand,
    sections,
    reviewable: sections.length <= COMMAND_SECTIONS_MAX,
  };
}

function sharedBy(calls: readonly ShownCall[], pick: (call: ShownCall) => string | undefined): string | null {
  const values = new Set(calls.map((call) => pick(call)?.trim() ?? ""));
  const [only] = values;
  return values.size === 1 && only ? only : null;
}

function batchNames(calls: readonly ShownCall[]): { title: string; tool: string[] } {
  const purpose = sharedBy(calls, ({ p }) => p.purpose);
  const tool = sharedBy(calls, ({ view }) => view?.tool ?? view?.label);
  const words = tool ? toolWords(tool) : null;
  const title = purpose ? clip(purpose, 400).replaceAll("\n", " ") : (words ?? "Run these calls");
  return { title, tool: words && words.toLowerCase() !== plainWords(title).toLowerCase() ? [words] : [] };
}

function callList(calls: readonly ShownCall[]): string[] {
  const purposed = calls.every(({ p }) => p.purpose?.trim()) && !sharedBy(calls, ({ p }) => p.purpose);
  const lines = calls.map(({ view, title }) => (purposed ? title : view && sentOnOneLine(view)));
  const whole = lines.every((line): line is string => typeof line === "string" && line.length <= CALL_LINE_MAX);
  return whole && lines.length <= CALL_LIST_LINES ? lines : [];
}

function reviewLabel(calls: readonly ShownCall[]): string {
  const tool = sharedBy(calls, ({ view }) => view?.tool ?? view?.label);
  const words = tool ? plainWords(tool).toLowerCase().split(" ") : [];
  if (!words.includes("send") || !words.includes("message")) return "Review details";
  return calls.length > 1 ? "Review messages" : "Review message";
}

export function alwaysConfirm(calls: readonly ShownApproval[]): Block | null {
  const [first] = calls;
  const covers = first?.grantCovers;
  if (!covers) return null;
  const caution = first.grantCaution;
  const alike = calls.every(
    (p) => p.grantCovers === covers && p.grantCaution === caution && p.grantModes?.always !== false,
  );
  const these = calls.length > 1 ? `these ${calls.length} calls` : "this one";
  const text = `${covers} won't ask again in any conversation: ${these} and every later one go ahead without your approval.${caution ? ` ${caution}` : ""} Revoke in Settings on the web.`;
  if (!alike || text.length > CONFIRM_TEXT_MAX) return null;
  return {
    title: { type: "plain_text", text: "Allow always?" },
    text: { type: "plain_text", text },
    confirm: { type: "plain_text", text: "Allow always" },
    deny: { type: "plain_text", text: "Cancel" },
    style: caution ? "danger" : "primary",
  };
}

function controls(cardId: string, calls: readonly ShownCall[], reviewable: boolean): Block {
  const value = approvalCardValue(
    cardId,
    calls.map(({ p }) => p.requestId ?? ""),
  );
  const confirm = reviewable ? alwaysConfirm(calls.map(({ p }) => p)) : null;
  const more = reviewable && (calls.length > 1 || calls[0]?.view);
  return {
    type: "actions",
    block_id: `${APPROVAL_BLOCK_PREFIX}${cardId || "unknown"}`.slice(0, 255),
    elements: [
      ...(reviewable ? [button("hilo_allow_once", "Allow", value, { style: "primary" })] : []),
      ...(confirm ? [button("hilo_allow_always", "Allow always", value, { confirm })] : []),
      button("hilo_deny", "Decline", value),
      ...(more ? [button("hilo_review", reviewLabel(calls), value)] : []),
    ],
  };
}

function oneCallCard(call: ShownCall, cardId: string): SlackApprovalMessage {
  const { p, view, title, reviewable } = call;
  let notice = `Approval needed before I can run ${inlineCode(p.command)}.`;
  if (p.kind === "input") notice = title;
  else if (isDescribed(p, view)) notice = `Approval needed: ${escapeSlackText(title)}`;
  const oneLine = view && reviewable ? sentOnOneLine(view, toolNamedApartFrom(title, view)) : null;
  const commandHeading = view ? "*Arguments:*" : "*Command:*";
  const reason = clip(p.reason ?? "requires approval", 200);
  const detail: string[] = [];
  if (!reviewable) detail.push(tooLong(commandHeading, p.originUrl));
  else if (call.shownArgs) detail.push(...(oneLine === null ? call.viewArgs : []));
  else if (call.longCommand) detail.push(commandHeading);
  else if (p.kind !== "input") detail.push(inlineCode(p.command));
  if (view && !reviewable) detail.push(`*Flagged as:* ${reason}`);
  const lines = [...(p.summary && !view && p.summary.trim() !== call.named ? [clip(p.summary, 400)] : []), ...detail];
  const callLine = view && (oneLine ?? toolNamedApartFrom(title, view)[0]);
  const blocks = [titleBlock(title)];
  if (callLine) blocks.push(literalContextBlock(callLine));
  if (lines.length) blocks.push(sectionBlock(clip(lines.join("\n"), 2900)));
  if (reviewable) blocks.push(...call.sections);
  if (!view) blocks.push(contextBlock(`Flagged as: ${reason}`));
  blocks.push(controls(cardId, [call], reviewable));
  return { text: notice, blocks };
}

function batchCard(calls: readonly ShownCall[], cardId: string): SlackApprovalMessage {
  const { title, tool } = batchNames(calls);
  const count = `${calls.length} calls`;
  const reviewable = calls.every((call) => call.reviewable);
  const listed = reviewable ? callList(calls) : [];
  const blocks = [titleBlock(title), literalContextBlock([count, ...tool].join(" · "))];
  if (!reviewable) blocks.push(sectionBlock(tooLong("*Arguments:*", calls[0]?.p.originUrl)));
  if (listed.length) blocks.push(numberedBlock(listed));
  blocks.push(controls(cardId, calls, reviewable));
  return { text: `Approval needed: ${escapeSlackText(title)} (${count})`, blocks };
}

export function approvalMessage(
  approvals: readonly PendingApproval[],
  cardId: string = approvals.at(-1)?.requestId ?? "",
): SlackApprovalMessage {
  const calls = (
    approvals.length ? approvals : [{ requestId: "", command: "unknown command", reason: "requires approval" }]
  ).map(shownCall);
  return calls.length > 1 ? batchCard(calls, cardId) : oneCallCard(calls[0]!, cardId);
}

function reviewBlocks(call: ShownCall, index: number, total: number): Block[] {
  const { p, view } = call;
  const blocks = [titleBlock(total > 1 ? `${index + 1}. ${call.title}` : call.title)];
  if (view) blocks.push(literalContextBlock(toolLine(view)));
  if (!call.reviewable) blocks.push(sectionBlock(tooLong(view ? "*Arguments:*" : "*Command:*", p.originUrl)));
  else if (call.longCommand) blocks.push(...call.sections);
  else if (call.viewArgs.length) blocks.push(sectionBlock(call.viewArgs.join("\n")));
  else if (!view && p.kind !== "input") blocks.push(sectionBlock(inlineCode(p.command)));
  blocks.push(contextBlock(`Flagged as: ${clip(p.reason ?? "requires approval", 200)}`));
  return blocks;
}

function reviewPages(calls: readonly ShownCall[]): Block[][] {
  const pages: Block[][] = [[]];
  calls.forEach((call, index) => {
    const blocks = reviewBlocks(call, index, calls.length);
    let page = pages.at(-1)!;
    if (page.length && page.length + blocks.length >= REVIEW_PAGE_BLOCKS) pages.push((page = []));
    page.push(...(page.length ? [{ type: "divider" }] : []), ...blocks);
  });
  return pages;
}

export interface ApprovalReviewAt {
  card: string;
  channel: string;
  threadTs?: string;
  page: number;
}

function reviewModal(title: string, at: ApprovalReviewAt, blocks: Block[]): Block {
  return {
    type: "modal",
    callback_id: "hilo_review",
    title: { type: "plain_text", text: title },
    close: { type: "plain_text", text: "Close" },
    private_metadata: JSON.stringify(at),
    blocks,
  };
}

export function approvalReviewNotice(at: ApprovalReviewAt, text: string): Block {
  return reviewModal("Review details", at, [sectionBlock(text)]);
}

export function approvalReviewView(approvals: readonly PendingApproval[], at: ApprovalReviewAt): Block {
  const calls = approvals.map(shownCall);
  const pages = reviewPages(calls);
  const page = Math.min(Math.max(at.page, 0), pages.length - 1);
  const turn = [
    ...(page > 0 ? [button("hilo_review_prev", "Previous", at.card)] : []),
    ...(page < pages.length - 1 ? [button("hilo_review_next", "Next", at.card)] : []),
  ];
  return reviewModal(reviewLabel(calls), { ...at, page }, [
    ...pages[page]!,
    ...(turn.length
      ? [
          contextBlock(`Page ${page + 1} of ${pages.length} · ${calls.length} calls`),
          { type: "actions", elements: turn },
        ]
      : []),
  ]);
}

export function parseApprovalReviewAt(raw: string | undefined): ApprovalReviewAt | null {
  try {
    const at = JSON.parse(raw ?? "") as Partial<ApprovalReviewAt> | null;
    if (typeof at?.card !== "string" || typeof at.channel !== "string" || !Number.isInteger(at.page)) return null;
    const threadTs = typeof at.threadTs === "string" ? { threadTs: at.threadTs } : {};
    return { card: at.card, channel: at.channel, ...threadTs, page: at.page as number };
  } catch {
    return null;
  }
}

const DECIDING_LABEL: Record<ApprovalDecisionRecord["decision"], string> = {
  deny: "Declining",
  once: "Allowing",
  session: "Allowing for this conversation",
  always: "Allowing always",
};

const DECIDED_LABEL: Record<ApprovalDecisionRecord["decision"], string> = {
  deny: "Declined",
  once: "Allowed",
  session: "Allowed for this conversation",
  always: "Allowed always",
};

function decidedNames(approvals: readonly ShownApproval[]): string[] {
  const calls = approvals.map(shownCall);
  const [only] = calls;
  if (!only) return ["unknown command"];
  if (calls.length > 1) {
    const { title, tool } = batchNames(calls);
    return [title, `${calls.length} calls`, ...tool];
  }
  if (only.p.kind === "input") return ["flagged message"];
  const subject = clip(isDescribed(only.p, only.view) ? only.named : only.p.command.trim(), DECISION_DETAIL_MAX);
  return [subject, ...(only.view ? toolNamedApartFrom(subject, only.view) : [])];
}

function approvalDecisionLine(approvals: readonly ShownApproval[], record: ApprovalDecisionRecord): string {
  const what = ` · ${decidedNames(approvals).join(" · ").replaceAll("\n", " ")}`;
  if (record.state === "inactive") return `No longer active${what}`;
  if (record.state === "pending") return `⏳ ${DECIDING_LABEL[record.decision]}${what}…`;
  const label = `${DECIDED_LABEL[record.decision]}${what}`;
  return record.decision === "deny" ? label : `✅ ${label}`;
}

export function approvalDecisionMessage(
  approvals: readonly ShownApproval[],
  record: ApprovalDecisionRecord,
  extra: string[] = [],
  settingsUrl?: string,
): SlackApprovalMessage {
  const line = approvalDecisionLine(approvals, record);
  const standing = record.decision === "session" || record.decision === "always" ? record.decision : null;
  const covers = approvals[0]?.grantCovers;
  let coverage: string[] = [];
  if (standing && covers && record.state === "done") {
    const granted = grantedCoverage(standing, inlineCode(escapeSlackText(covers)));
    coverage = [standing === "always" ? withRevoke(granted, settingsUrl) : granted];
  }
  return {
    text: [escapeSlackText(line), ...coverage, ...extra].join("\n"),
    blocks: [
      literalContextBlock(line),
      ...coverage.map(contextBlock),
      ...(extra.length ? [sectionBlock(clip(extra.join("\n"), 2900))] : []),
    ],
  };
}

export interface StoredApproval {
  requestId: string;
  command: string;
  reason?: string;
  purpose?: string;
  summary?: string;
  kind?: "approval" | "input";
  grantModes?: { session: boolean; always: boolean };
  grantCovers?: string;
  grantCaution?: string;
  call?: PendingApproval["call"];
  request?: Record<string, unknown>;
  batch?: PendingApproval[];
}

export function storedApprovalCalls(stored: StoredApproval): PendingApproval[] {
  const { batch, request: _request, ...own } = stored;
  return batch && batch.length > 1 ? batch : [{ ...own, reason: own.reason ?? "Approval required" }];
}

export interface RecoveredApprovalContext {
  requesterId: string;
  channel: string;
  replyThreadTs?: string;
  threadOnly: boolean;
  approvalChannel: string;
  command: string;
  reason: string;
  purpose?: string;
  summary?: string;
  kind?: "approval" | "input";
  grantModes?: { session: boolean; always: boolean };
  grantCovers?: string;
  grantCaution?: string;
  call?: PendingApproval["call"];
  turn: Record<string, unknown>;
}

export function recoveredApprovalContext(
  stored: Pick<
    StoredApproval,
    | "command"
    | "reason"
    | "purpose"
    | "summary"
    | "kind"
    | "grantModes"
    | "grantCovers"
    | "grantCaution"
    | "call"
    | "request"
  >,
  click: { channel: string; threadTs?: string },
): RecoveredApprovalContext | null {
  const req = stored.request as
    | (Record<string, unknown> & {
        actor?: { externalId?: unknown };
        conversation?: { kind?: unknown };
        deliveryTarget?: unknown;
        surface?: string;
      })
    | undefined;
  if (!req || typeof req.actor?.externalId !== "string" || typeof req.text !== "string") return null;
  const kind = req.conversation?.kind;
  if (kind !== "dm" && kind !== "channel" && kind !== "group") return null;
  const { clientSurface: _client, ...turn } = replayableTurn(req);
  const origin =
    typeof req.deliveryTarget === "string" && req.deliveryTarget && turnSurface(req) === "slack"
      ? parseDeliveryTarget(req.deliveryTarget)
      : { channel: click.channel, ...(click.threadTs ? { threadTs: click.threadTs } : {}) };
  return {
    requesterId: approvalDeliveryRecipient(req as ApprovalRequester) ?? req.actor.externalId,
    channel: origin.channel,
    ...(origin.threadTs ? { replyThreadTs: origin.threadTs } : {}),
    threadOnly: kind === "channel",
    approvalChannel: click.channel,
    command: stored.command,
    reason: stored.reason ?? "requires approval",
    ...(stored.purpose ? { purpose: stored.purpose } : {}),
    ...(stored.summary ? { summary: stored.summary } : {}),
    ...(stored.kind ? { kind: stored.kind } : {}),
    ...(stored.grantModes ? { grantModes: stored.grantModes } : {}),
    ...(stored.grantCovers ? { grantCovers: stored.grantCovers } : {}),
    ...(stored.grantCaution ? { grantCaution: stored.grantCaution } : {}),
    ...(stored.call ? { call: stored.call } : {}),
    turn,
  };
}

type ApprovalBegin<T> = { state: "missing" } | { state: "busy" } | { state: "ready"; ctx: T };

export interface ApprovalRegistry<T> {
  remember(id: string, ctx: T): void;
  get(id: string): T | undefined;
  busy(id: string): boolean;
  begin(id: string): ApprovalBegin<T>;
  settle(id: string): void;
  release(id: string): void;
}

export function createApprovalRegistry<T>(): ApprovalRegistry<T> {
  const pending = new Map<string, { ctx: T; inFlight: boolean }>();
  return {
    remember(id, ctx) {
      pending.set(id, { ctx, inFlight: false });
    },
    get(id) {
      return pending.get(id)?.ctx;
    },
    busy(id) {
      return pending.get(id)?.inFlight === true;
    },
    begin(id) {
      const entry = pending.get(id);
      if (!entry) return { state: "missing" };
      if (entry.inFlight) return { state: "busy" };
      entry.inFlight = true;
      return { state: "ready", ctx: entry.ctx };
    },
    settle(id) {
      pending.delete(id);
    },
    release(id) {
      const entry = pending.get(id);
      if (entry) entry.inFlight = false;
    },
  };
}
