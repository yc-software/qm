import { clip, inlineCode } from "./util.ts";
import { escapeSlackText, plainContext } from "./mrkdwn.ts";
import {
  isSystemActor,
  wornOn,
  type Destination,
  type PendingApprovalRecord,
  type Session,
  type TurnRequest,
} from "../types.ts";
import { automationDestination } from "../core/turn-origin.ts";
import { isSubagentThreadRef } from "../sessions/session-syscalls.ts";
import { swallowAs } from "../util/errors.ts";
import { headSlice, singleLine, trimTrailingSlashes } from "../util/text.ts";
import { personaWornBy } from "../personas/persona-service.ts";
import { accountOf } from "../surfaces/contract.ts";
import { principalDestination } from "../reach/reach.ts";
import { parseDeliveryTarget, SLACK_MESSAGE_MAX_BLOCKS, SLACK_TEXT_LIMIT } from "./delivery.ts";
import { screenApprovalText } from "../core/approval-requester.ts";
import { turnSurface } from "../surfaces/turn-flow.ts";
import {
  type ApprovalDecisionRecord,
  type CardButton,
  type PendingApproval,
  type ToolCallView,
  approvalCardValue,
  replayableTurn,
  approvalFields,
  fileApprovalBatch,
  incompleteApprovalInput,
  toolCallView,
} from "../surfaces/approval-cards.ts";

export interface SlackApprovalMessage {
  text: string;
  blocks: Array<Record<string, unknown>>;
}

const APPROVAL_BLOCK_PREFIX = "hilo_approval:";
const ORIGIN_BLOCK_ID = "hilo_origin";
const REVIEW = "Review details";
const NO_REASON = "requires approval";
const SLACK_TEXT_MAX_CHARS = 3_000;
const SLACK_VIEW_MAX_BLOCKS = 100;
const SLACK_VIEW_MAX_BYTES = 250_000;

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

type Block = Record<string, unknown>;

type ShownApproval = Pick<PendingApproval, "command"> & Partial<PendingApproval>;

function literalChunks(text: string): string[] {
  const chunks: string[] = [];
  while (text) {
    const chunk = headSlice(text, SLACK_TEXT_MAX_CHARS);
    chunks.push(chunk);
    text = text.slice(chunk.length);
  }
  return chunks;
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

export function contextBlock(text: string): Block {
  return { type: "context", elements: [{ type: "mrkdwn", text }] };
}

function literalContextBlock(text: string): Block {
  return { type: "context", elements: [plainContext(text)] };
}

function withRevoke(line: string, settingsUrl: string | undefined): string {
  return `${line} Revoke in ${settingsUrl ? `<${settingsUrl}|Settings>` : "Settings on the web"}.`;
}

interface ShownCall {
  p: ShownApproval;
  view: ToolCallView | null;
  ask: string;
}

function shownCall(p: ShownApproval): ShownCall {
  const view = toolCallView(p);
  const said = singleLine(p.purpose ?? "").trim();
  return { p, view, ask: said ? `Agent purpose: ${said}` : "" };
}

function withinSlackText(text: string): string {
  return clip(text, SLACK_TEXT_MAX_CHARS - 2);
}

function counted(names: readonly string[]): string {
  const counts = Map.groupBy(names, (name) => name);
  return [...counts].map(([name, same]) => (same.length > 1 ? `${name} × ${same.length}` : name)).join(" · ");
}

function decisionDetails({ p, view }: ShownCall): string {
  const lines: string[] = [];
  if (view) {
    lines.push(`Tool: ${toolLine(view)}`);
    if (view.options) lines.push(`Call options: ${JSON.stringify(view.options)}`);
    for (const [key, value] of Object.entries(view.args)) lines.push(`${key}: ${JSON.stringify(value)}`);
  } else if (p.strictToolGrant) {
    const { tool, proposedInput } = p.strictToolGrant;
    lines.push(`Allow permits one ${tool} call with any arguments this turn, not just the proposal below.`);
    lines.push(`Proposed arguments: ${JSON.stringify(proposedInput)}`);
  } else {
    lines.push(`${p.completeText === "signoff" ? "Sign-off" : "Command"}: ${p.command}`);
  }
  lines.push(`Flagged as: ${p.reason || NO_REASON}`);
  return lines.join("\n");
}

function alwaysCovers(calls: readonly PendingApproval[]): string {
  const [first] = calls;
  if (!first?.grantCovers?.trim()) return "";
  const { grantCovers, grantCaution } = first;
  const alike = calls.every(
    (p) =>
      Boolean(p.call) === Boolean(first.call) &&
      Boolean(p.strictToolGrant) === Boolean(first.strictToolGrant) &&
      p.grantCovers === grantCovers &&
      p.grantCaution === grantCaution &&
      p.grantModes?.always !== false,
  );
  if (!alike) return "";
  const scope = first.call || first.strictToolGrant ? `${grantCovers} with any arguments` : grantCovers;
  return `Always allow covers ${scope} in every conversation.${grantCaution ? ` ${grantCaution}` : ""}`;
}

export function slackApprovalBatches(calls: readonly PendingApproval[]): string[][] {
  const batches: string[][] = [];
  const incomplete: string[] = [];
  let current: string[] = [];
  let length = 0;
  for (const p of calls) {
    const call = shownCall(p);
    if (incompleteApprovalInput(p, call.view)) {
      incomplete.push(p.requestId);
      continue;
    }
    const size = escapeSlackText(decisionDetails(call)).length;
    if (!current.length || length + size > SLACK_TEXT_LIMIT) {
      current = [];
      batches.push(current);
      length = 0;
    }
    current.push(p.requestId);
    length += size + "\n\n".length;
  }
  if (incomplete.length) batches.push(incomplete);
  return batches;
}

export function planSlackApprovalCards(
  group: readonly string[],
  records: ReadonlyMap<string, PendingApprovalRecord>,
  views: ReadonlyMap<string, PendingApproval>,
) {
  const batches = slackApprovalBatches(group.map((key) => views.get(key)!));
  if (batches.length < 2) return;
  for (const key of group) {
    const record = records.get(key)!;
    record.grantModes = { session: false, always: false };
    views.get(key)!.grantModes = record.grantModes;
  }
  for (const members of batches) fileApprovalBatch(records, members);
}

export function approvalOffer(approvals: readonly PendingApproval[]) {
  const refuse = (reason: string) => {
    const scope = approvals.length > 1 ? `Decline all ${approvals.length} requests. ` : "";
    const unavailable = " Approval is unavailable here.";
    const full = scope + reason + unavailable;
    let refusal = full;
    if (escapeSlackText(full).length > SLACK_TEXT_LIMIT) {
      const suffix = `… [reason truncated]${unavailable}`;
      let remaining = SLACK_TEXT_LIMIT - suffix.length;
      let end = 0;
      for (const char of refusal) {
        remaining -= escapeSlackText(char).length;
        if (remaining < 0) break;
        end += char.length;
      }
      refusal = refusal.slice(0, end) + suffix;
    }
    return {
      refusal,
      text: escapeSlackText(refusal),
      shown: [refusal],
      reviewLines: [full],
      coverage: "",
      review: full !== refusal,
      always: false,
    };
  };
  const screened = approvals.find((p) => p.kind === "input");
  if (screened) {
    const reason = screenApprovalText(screened.reason || NO_REASON);
    const refusal = `${incompleteApprovalInput(screened, null)} Flagged as: ${reason}`;
    return refuse(refusal);
  }
  const missing = approvals.find((p) => !p.requestId || !p.command?.trim());
  if (!approvals.length || missing) return refuse("The approval request is missing its ID or command.");
  const calls = approvals.map(shownCall);
  for (const call of calls) {
    const reason = incompleteApprovalInput(call.p, call.view);
    if (reason) {
      const { p } = call;
      const label = !p.call && !p.strictToolGrant && p.incompleteInput && p.summary;
      return refuse(label ? `${reason}\nAction: ${label}` : reason);
    }
  }
  const shared = calls.every(({ ask }) => ask === calls[0]?.ask) ? calls[0]?.ask : "";
  const coverage = alwaysCovers(approvals);
  const suffix = coverage ? `\n\n${escapeSlackText(coverage)}` : "";
  const operations = calls.map(decisionDetails);
  const lines = calls.map(({ p, view, ask }, i) => {
    const summary =
      !view && !p.strictToolGrant && p.completeText !== "signoff" && p.summary ? `Summary: ${p.summary}` : "";
    return [shared ? "" : ask, summary, operations[i]].filter(Boolean).join("\n");
  });
  if (shared) lines.unshift(shared);
  const required = escapeSlackText(operations.join("\n\n"));
  if (required.length > SLACK_TEXT_LIMIT)
    return { ...refuse("The request exceeds Slack's message text limit."), review: true, reviewLines: lines, coverage };
  const always = !!coverage && required.length + suffix.length <= SLACK_TEXT_LIMIT;
  const scope = always ? suffix : "";
  const full =
    shared || lines.some((line, i) => line !== operations[i]) ? escapeSlackText(lines.join("\n\n")) : required;
  const review = full.length + scope.length > SLACK_TEXT_LIMIT;
  return {
    shown: review ? operations : lines,
    reviewLines: lines,
    coverage,
    text: (review ? required : full) + scope,
    refusal: "",
    review,
    always,
  };
}

function controls(
  cardId: string,
  calls: readonly PendingApproval[],
  complete: boolean,
  always: boolean,
  review: boolean,
): Block {
  const value = approvalCardValue(cardId, calls);
  const batch = calls.length > 1;
  return {
    type: "actions",
    block_id: `${APPROVAL_BLOCK_PREFIX}${cardId || "unknown"}`.slice(0, 255),
    elements: [
      ...(complete
        ? [{ actionId: "hilo_allow_once", label: batch ? "Allow all" : "Allow", value, style: "primary" as const }]
        : []),
      ...(always ? [{ actionId: "hilo_allow_always", label: "Always allow", value }] : []),
      { actionId: "hilo_deny", label: batch ? "Decline all" : "Decline", value },
      ...(review ? [{ actionId: "hilo_review", label: REVIEW, value }] : []),
    ].map(slackButton),
  };
}

export function approvalMessage(
  approvals: readonly PendingApproval[],
  cardId: string = approvals.at(-1)?.requestId ?? "",
): SlackApprovalMessage {
  const { text, shown, refusal, coverage, review, always } = approvalOffer(approvals);
  const scope = literalChunks(always ? coverage : "");
  const originNoticeAndControls = 3;
  let details = shown.flatMap(literalChunks);
  if (details.length + scope.length + originNoticeAndControls > SLACK_MESSAGE_MAX_BLOCKS)
    details = literalChunks(shown.join("\n\n"));
  const blocks = details.map((detail) => plainBlock(detail));
  for (const chunk of scope) blocks.push(plainBlock(chunk, true));
  blocks.push(controls(cardId, approvals, !refusal, always, review));
  return { text, blocks };
}

function pageTurn(at: ApprovalReviewAt, pages: number, calls: number): Block[] {
  if (pages < 2) return [];
  return [
    contextBlock(`Page ${at.page + 1} of ${pages}${calls > 1 ? ` · ${calls} calls` : ""}`),
    {
      type: "actions",
      elements: [
        ...(at.page > 0 ? [{ actionId: "hilo_review_prev", label: "Previous", value: at.card }] : []),
        ...(at.page < pages - 1 ? [{ actionId: "hilo_review_next", label: "Next", value: at.card }] : []),
      ].map(slackButton),
    },
  ];
}

function viewBytes(blocks: readonly Block[]): number {
  return blocks.reduce((sum: number, block) => sum + Buffer.byteLength(JSON.stringify(block)) + 1, 0);
}

function reviewPages(blocks: Block[], count: number, at: ApprovalReviewAt): Block[][] {
  const most = blocks.length;
  const turn = pageTurn({ ...at, page: most }, most + 2, count);
  const frame = viewBytes([reviewModal({ ...at, page: most }, turn)]);
  const pages: Block[][] = [];
  let page: Block[] = [];
  let bytes = frame;
  for (const block of blocks) {
    const size = viewBytes([block]);
    if (page.length + turn.length >= SLACK_VIEW_MAX_BLOCKS || bytes + size > SLACK_VIEW_MAX_BYTES) {
      pages.push(page);
      page = [];
      bytes = frame;
    }
    page.push(block);
    bytes += size;
  }
  pages.push(page);
  return pages;
}

export interface ApprovalReviewAt {
  card: string;
  channel: string;
  threadTs?: string;
  page: number;
}

function reviewModal(at: ApprovalReviewAt, blocks: Block[]): Block {
  return {
    type: "modal",
    callback_id: "hilo_review",
    title: { type: "plain_text", text: REVIEW },
    close: { type: "plain_text", text: "Close" },
    private_metadata: JSON.stringify(at),
    blocks,
  };
}

export function approvalReviewNotice(at: ApprovalReviewAt, text: string): Block {
  return reviewModal(at, [sectionBlock(text)]);
}

export function approvalReviewView(approvals: readonly PendingApproval[], at: ApprovalReviewAt): Block {
  const { reviewLines, coverage, always } = approvalOffer(approvals);
  const details = reviewLines.flatMap(literalChunks);
  const scope = literalChunks(coverage && !always ? `Not offered on this card: ${coverage}` : coverage);
  const pages = reviewPages(
    [...details.map((text) => plainBlock(text)), ...scope.map((text) => plainBlock(text, true))],
    approvals.length,
    at,
  );
  const here = { ...at, page: Math.min(Math.max(at.page, 0), pages.length - 1) };
  return reviewModal(here, [...pages[here.page]!, ...pageTurn(here, pages.length, approvals.length)]);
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
  always: "Always allowing",
};

const DECIDED_LABEL: Record<ApprovalDecisionRecord["decision"], string> = {
  deny: "Declined",
  once: "Allowed",
  always: "Always allowed",
};

function decidedNames(approvals: readonly ShownApproval[]): string {
  const calls = approvals.map((p) => {
    const call = shownCall(p);
    if (p.kind !== "input" && incompleteApprovalInput(p, call.view)) {
      const name = p.call?.tool || p.strictToolGrant?.tool || "incomplete request";
      return { p, keepName: true, name, ask: "" };
    }
    const { view } = call;
    let name = p.strictToolGrant?.tool ?? p.command.trim();
    if (p.kind === "input") name = "flagged message";
    else if (view) name = toolLine(view);
    else if (p.completeText === "signoff") name = p.summary || "sign-off";
    const keepName = Boolean(view || p.strictToolGrant || p.completeText === "signoff" || p.kind === "input");
    const ask = singleLine(p.purpose ?? "").trim() || (keepName ? "" : singleLine(p.summary ?? "").trim());
    return { p, keepName, name, ask };
  });
  if (!calls.length) return "unknown command";
  const asks = new Set(calls.flatMap(({ p, ask }) => (p.kind === "input" || !ask ? [] : [ask])));
  const said = asks.size === 1 ? [...asks] : [];
  const named = calls.flatMap(({ keepName, name }) => (keepName || !said.length ? [name] : []));
  return [counted(named), ...said].filter(Boolean).join(" · ");
}

export function decisionLine(record: ApprovalDecisionRecord, decided: string): string {
  const what = ` · ${decided}`;
  let line = `${DECIDED_LABEL[record.decision]}${what}`;
  if (record.state === "inactive") line = `No longer active${what}`;
  else if (record.state === "pending") line = `⏳ ${DECIDING_LABEL[record.decision]}${what}…`;
  else if (record.decision !== "deny") line = `✅ ${line}`;
  return withinSlackText(line);
}

export function approvalDecisionMessage(
  approvals: readonly ShownApproval[],
  record: ApprovalDecisionRecord,
  extra: string[] = [],
  settingsUrl?: string,
): SlackApprovalMessage {
  const line = decisionLine(record, decidedNames(approvals).replaceAll("\n", " "));
  const covers = approvals[0]?.grantCovers;
  const covering = (what: string) => withRevoke(`Covers ${inlineCode(what)} in every conversation.`, settingsUrl);
  const coverage =
    record.decision === "always" && covers && record.state === "done"
      ? [covering(clip(escapeSlackText(covers), SLACK_TEXT_MAX_CHARS - covering("…").length))]
      : [];
  return {
    text: [escapeSlackText(line), ...coverage, ...extra].join("\n"),
    blocks: [
      literalContextBlock(line),
      ...coverage.map(contextBlock),
      ...(extra.length ? [sectionBlock(withinSlackText(extra.join("\n")))] : []),
    ],
  };
}

export interface StoredApproval extends Omit<PendingApproval, "reason"> {
  reason?: string;
  request?: Record<string, unknown>;
  batch?: PendingApproval[];
}

export function storedApprovalCalls(stored: StoredApproval): PendingApproval[] {
  const { batch, requestId } = stored;
  return batch && batch.length > 1 ? batch : [{ requestId, ...approvalFields(stored) }];
}

export interface RecoveredApprovalContext extends Omit<PendingApproval, "requestId"> {
  requesterId: string;
  channel: string;
  replyThreadTs?: string;
  threadOnly: boolean;
  approvalChannel: string;
  turn: Record<string, unknown>;
}

export function recoveredApprovalContext(
  stored: Omit<StoredApproval, "requestId" | "batch">,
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
    ...approvalFields(stored),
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
  };
}
