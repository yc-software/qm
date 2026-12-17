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
import { plainWords } from "../../plugins/chassis/src/approval-title.ts";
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
const ASK_MAX = 600;
const COMMAND_ON_CARD_MAX = 150;
const FACTS_MAX = 1_500;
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

function plainBlock(text: string, bold = false): Block {
  const said = { type: "text", text, ...(bold ? { style: { bold: true } } : {}) };
  return { type: "rich_text", elements: [{ type: "rich_text_section", elements: [said] }] };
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

function oneLine(text: string | undefined, max: number): string {
  return clip((text ?? "").replace(/\s+/g, " ").trim(), max);
}

interface ShownCall {
  p: ShownApproval;
  view: ToolCallView | null;
  ask: string;
  name: string;
  viewArgs: string[];
  longCommand: boolean;
  sections: Block[];
  reviewable: boolean;
}

function shownCall(p: ShownApproval): ShownCall {
  const view = toolCallView(p);
  const viewArgs = view ? argLines(view.args) : [];
  const shownArgs = view !== null && viewArgs.join("\n").length <= INLINE_COMMAND_MAX;
  const longCommand = p.kind !== "input" && !shownArgs && (view !== null || p.command.length > INLINE_COMMAND_MAX);
  const longText = view ? JSON.stringify(view.args, null, 2) : p.command;
  const sections = longCommand ? slackSectionBlocks(longText, { code: true }) : [];
  let name = p.command.trim();
  if (p.kind === "input") name = "flagged message";
  else if (view) name = p.grantCovers ?? toolLine(view);
  let ask = oneLine(p.purpose, ASK_MAX) || (view ? "" : oneLine(p.summary, ASK_MAX));
  if (p.kind === "input") ask = SCREEN_HEADING;
  return { p, view, ask, name, viewArgs, longCommand, sections, reviewable: sections.length <= COMMAND_SECTIONS_MAX };
}

function counted(names: readonly string[]): string {
  const counts = Map.groupBy(names, (name) => name);
  return [...counts].map(([name, same]) => (same.length > 1 ? `${name} × ${same.length}` : name)).join(" · ");
}

function commandOnCard(command: string): string {
  return oneLine(command.split("\n")[0], COMMAND_ON_CARD_MAX);
}

function facts({ p, view, name, ask }: ShownCall): string {
  if (view) return escapeSlackText(name);
  const flagged = `Flagged as: ${escapeSlackText(clip(p.reason ?? "requires approval", 200))}`;
  if (p.kind === "input") return flagged;
  const summary = oneLine(p.summary, 400);
  const read = summary && summary !== ask ? `${escapeSlackText(summary)}\n` : "";
  return `${read}${inlineCode(escapeSlackText(commandOnCard(name)))} · ${flagged}`;
}

function reviewLabel(calls: readonly ShownCall[]): string {
  const tools = new Set(calls.map(({ view }) => view && (view.tool ?? view.label)));
  const [tool] = tools;
  const words = tools.size === 1 && tool ? plainWords(tool).toLowerCase().split(" ") : [];
  if (!words.includes("send") || !words.includes("message")) return "Review details";
  return calls.length > 1 ? "Review messages" : "Review message";
}

export function alwaysCovers(calls: readonly ShownApproval[]): { covers: string; caution?: string } | null {
  const [first] = calls;
  const covers = first?.grantCovers;
  if (!covers) return null;
  const caution = first.grantCaution;
  const alike = calls.every(
    (p) => p.grantCovers === covers && p.grantCaution === caution && p.grantModes?.always !== false,
  );
  return alike ? { covers, ...(caution ? { caution } : {}) } : null;
}

function controls(cardId: string, calls: readonly ShownCall[], reviewable: boolean, always: boolean): Block {
  const value = approvalCardValue(
    cardId,
    calls.map(({ p }) => p.requestId ?? ""),
  );
  const whole = calls.every(({ p, view, name }) => !view && (p.kind === "input" || commandOnCard(name) === name));
  return {
    type: "actions",
    block_id: `${APPROVAL_BLOCK_PREFIX}${cardId || "unknown"}`.slice(0, 255),
    elements: [
      ...(reviewable ? [button("hilo_allow_once", "Allow", value, { style: "primary" })] : []),
      ...(always ? [button("hilo_allow_always", "Always allow", value)] : []),
      button("hilo_deny", "Decline", value),
      ...(reviewable && !whole ? [button("hilo_review", reviewLabel(calls), value)] : []),
    ],
  };
}

export function approvalMessage(
  approvals: readonly PendingApproval[],
  cardId: string = approvals.at(-1)?.requestId ?? "",
): SlackApprovalMessage {
  const calls = (
    approvals.length ? approvals : [{ requestId: "", command: "unknown command", reason: "requires approval" }]
  ).map(shownCall);
  const reviewable = calls.every((call) => call.reviewable);
  const asked = clip([...new Set(calls.flatMap(({ ask }) => ask || []))].join("\n"), 2900);
  const shown = clip(counted(calls.map(facts)), FACTS_MAX);
  const grant = reviewable ? alwaysCovers(calls.map(({ p }) => p)) : null;
  const blocks: Block[] = [...(asked ? [plainBlock(asked)] : []), contextBlock(shown)];
  if (!reviewable)
    blocks.push(sectionBlock(tooLong(calls[0]?.view ? "*Arguments:*" : "*Command:*", calls[0]?.p.originUrl)));
  const named = calls.every(({ view }) => view);
  if (grant && (grant.caution || !named)) {
    const covers = named ? "every later one too" : escapeSlackText(clip(grant.covers, 400));
    blocks.push(
      contextBlock(`Always allow covers ${covers}.${grant.caution ? ` ${escapeSlackText(grant.caution)}` : ""}`),
    );
  }
  blocks.push(controls(cardId, calls, reviewable, grant !== null));
  return { text: asked ? escapeSlackText(asked) : shown, blocks };
}

function reviewBlocks(call: ShownCall, index: number, total: number, said: boolean): Block[] {
  const { p, view } = call;
  const heading = view ? call.name : call.ask || "Command";
  const blocks = [plainBlock(total > 1 ? `${index + 1}. ${heading}` : heading, true)];
  if (view && said && call.ask) blocks.push(literalContextBlock(call.ask));
  if (!call.reviewable) blocks.push(sectionBlock(tooLong(view ? "*Arguments:*" : "*Command:*", p.originUrl)));
  else if (call.longCommand) blocks.push(...call.sections);
  else if (call.viewArgs.length) blocks.push(sectionBlock(call.viewArgs.join("\n")));
  else if (!view && p.kind !== "input") blocks.push(sectionBlock(inlineCode(p.command)));
  if (!view) blocks.push(contextBlock(`Flagged as: ${escapeSlackText(clip(p.reason ?? "requires approval", 200))}`));
  return blocks;
}

function reviewPages(calls: readonly ShownCall[]): Block[][] {
  const said = new Set(calls.map(({ ask }) => ask)).size > 1;
  const pages: Block[][] = [[]];
  calls.forEach((call, index) => {
    const blocks = reviewBlocks(call, index, calls.length, said);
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
  always: "Always allowing",
};

const DECIDED_LABEL: Record<ApprovalDecisionRecord["decision"], string> = {
  deny: "Declined",
  once: "Allowed",
  session: "Allowed for this conversation",
  always: "Always allowed",
};

function decidedNames(approvals: readonly ShownApproval[]): string {
  const calls = approvals.map(shownCall);
  if (!calls.length) return "unknown command";
  const asked = new Set(calls.flatMap(({ p, ask }) => (p.kind === "input" || !ask ? [] : [ask])));
  const named = counted(calls.flatMap(({ p, view, ask, name }) => (view || p.kind === "input" || !ask ? [name] : [])));
  return clip([...asked, ...(named ? [named] : [])].join(" · "), DECISION_DETAIL_MAX);
}

function approvalDecisionLine(approvals: readonly ShownApproval[], record: ApprovalDecisionRecord): string {
  const what = ` · ${decidedNames(approvals).replaceAll("\n", " ")}`;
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
