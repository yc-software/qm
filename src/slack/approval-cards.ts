import { clip, inlineCode } from "./util.ts";
import { safeChunks } from "./safe-cut.ts";
import { escapeSlackText, plainContext, slackSectionBlocks } from "./mrkdwn.ts";
import {
  isSystemActor,
  wornOn,
  type Destination,
  type PendingApproval,
  type Session,
  type TurnRequest,
} from "../types.ts";
import { automationDestination } from "../core/turn-origin.ts";
import { isSubagentThreadRef } from "../sessions/session-syscalls.ts";
import { swallowAs } from "../util/errors.ts";
import { singleLine, trimTrailingSlashes } from "../util/text.ts";
import { personaWornBy } from "../personas/persona-service.ts";
import { accountOf } from "../surfaces/contract.ts";
import { principalDestination } from "../reach/reach.ts";
import { parseDeliveryTarget } from "./delivery.ts";
import { turnSurface } from "../surfaces/turn-flow.ts";
import {
  type ApprovalDecisionRecord,
  type CardButton,
  type ToolCallView,
  approvalCardValue,
  replayableTurn,
  argText,
  toolCallView,
} from "../surfaces/approval-cards.ts";

export interface SlackApprovalMessage {
  text: string;
  blocks: Array<Record<string, unknown>>;
}

const APPROVAL_BLOCK_PREFIX = "hilo_approval:";
const ORIGIN_BLOCK_ID = "hilo_origin";
const SCREEN_HEADING = "My security screen flagged part of this message. Allow it?";
const REVIEW = "Review details";
const NO_REASON = "requires approval";
const INLINE_COMMAND_MAX = 1_800;
const SLACK_TEXT_MAX_CHARS = 3_000;
const SLACK_VIEW_MAX_BLOCKS = 100;
const SLACK_VIEW_MAX_BYTES = 250_000;

export function slackLink(url: string | undefined, words: string): string {
  const parsed = url ? URL.parse(url) : null;
  if (parsed?.protocol !== "http:" && parsed?.protocol !== "https:") return words;
  return `<${parsed.href.replaceAll("|", "%7C").replaceAll(">", "%3E")}|${words}>`;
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
  read: string;
  name: string;
  sent: Block[];
}

function sentBlocks(p: ShownApproval, view: ToolCallView | null): Block[] {
  if (p.kind === "input") return [];
  if (!view) return slackSectionBlocks(p.command, { code: true });
  const args = argLines(view.args).join("\n");
  if (args.length > INLINE_COMMAND_MAX) return slackSectionBlocks(JSON.stringify(view.args, null, 2), { code: true });
  return args ? [sectionBlock(args)] : [];
}

function shownCall(p: ShownApproval): ShownCall {
  const view = toolCallView(p);
  let name = p.command.trim();
  if (p.kind === "input") name = "flagged message";
  else if (view) name = p.grantCovers ?? toolLine(view);
  const said = singleLine(p.purpose ?? "").trim();
  const read = view ? "" : singleLine(p.summary ?? "").trim();
  const ask = p.kind === "input" ? SCREEN_HEADING : said || read;
  return { p, view, ask, read: said ? read : "", name, sent: sentBlocks(p, view) };
}

function withinSlackText(text: string): string {
  return clip(text, SLACK_TEXT_MAX_CHARS - 2);
}

function withinSlackMrkdwn(text: string): string {
  const cut = withinSlackText(text);
  const insideCode = cut !== text && cut.split("`").length % 2 === 0;
  return insideCode ? `${cut}\`` : cut;
}

function counted(names: readonly string[]): string {
  const counts = Map.groupBy(names, (name) => name);
  return [...counts].map(([name, same]) => (same.length > 1 ? `${name} × ${same.length}` : name)).join(" · ");
}

function commandOnCard(command: string): string {
  const first = singleLine(command.split("\n")[0]!).trim();
  return first === command ? first : `${first} …`;
}

function flaggedAs(p: ShownApproval): string {
  return `Flagged as: ${escapeSlackText(p.reason ?? NO_REASON)}`;
}

function facts({ p, view, name, read }: ShownCall): string {
  if (view) return escapeSlackText(name);
  if (p.kind === "input") return flaggedAs(p);
  return `${read ? `${escapeSlackText(read)}\n` : ""}${inlineCode(escapeSlackText(commandOnCard(name)))} · ${flaggedAs(p)}`;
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

function controls(cardId: string, calls: readonly ShownCall[], whole: boolean, always: boolean): Block {
  const value = approvalCardValue(
    cardId,
    calls.map(({ p }) => p.requestId ?? ""),
  );
  return {
    type: "actions",
    block_id: `${APPROVAL_BLOCK_PREFIX}${cardId || "unknown"}`.slice(0, 255),
    elements: [
      { actionId: "hilo_allow_once", label: "Allow", value, style: "primary" as const },
      ...(always ? [{ actionId: "hilo_allow_always", label: "Always allow", value }] : []),
      { actionId: "hilo_deny", label: "Decline", value },
      ...(whole ? [] : [{ actionId: "hilo_review", label: REVIEW, value }]),
    ].map(slackButton),
  };
}

export function approvalMessage(
  approvals: readonly PendingApproval[],
  cardId: string = approvals.at(-1)?.requestId ?? "",
): SlackApprovalMessage {
  const calls = (approvals.length ? approvals : [{ requestId: "", command: "unknown command", reason: NO_REASON }]).map(
    shownCall,
  );
  const said = [...new Set(calls.flatMap(({ ask }) => ask || []))].join("\n");
  const known = counted(calls.map(facts));
  const asked = withinSlackText(said);
  const shown = withinSlackMrkdwn(known);
  const whole =
    asked === said &&
    shown === known &&
    calls.every(({ p, view, name }) => !view && (p.kind === "input" || commandOnCard(name) === name));
  const grant = alwaysCovers(calls.map(({ p }) => p));
  const blocks: Block[] = [...(asked ? [plainBlock(asked)] : []), contextBlock(shown)];
  const named = calls.every(({ view }) => view);
  if (grant && (grant.caution || !named)) {
    const covers = `Always allow covers ${named ? "every later one too" : escapeSlackText(grant.covers)}.`;
    const line = grant.caution ? `${covers} ${escapeSlackText(grant.caution)}` : covers;
    blocks.push(contextBlock(withinSlackText(line)));
  }
  blocks.push(controls(cardId, calls, whole, grant !== null));
  return { text: asked ? escapeSlackText(asked) : shown, blocks };
}

function reviewBlocks(call: ShownCall, index: number, total: number, said: boolean): Block[] {
  const { p, view } = call;
  const heading = view ? call.name : call.ask || "Command";
  const whole = (text: string) => safeChunks(text, SLACK_TEXT_MAX_CHARS);
  return [
    ...whole(total > 1 ? `${index + 1}. ${heading}` : heading).map((chunk) => plainBlock(chunk, true)),
    ...(view && said && call.ask ? whole(call.ask).map(literalContextBlock) : []),
    ...call.sent,
    ...(view ? [] : whole(flaggedAs(p)).map(contextBlock)),
  ];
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

function reviewPages(calls: readonly ShownCall[], at: ApprovalReviewAt): Block[][] {
  const differ = new Set(calls.map(({ ask }) => ask)).size > 1;
  const cut = calls.some(({ ask }) => withinSlackText(ask) !== ask);
  const perCall = calls.map((call, index) => reviewBlocks(call, index, calls.length, differ || (cut && index === 0)));
  const most = perCall.flat().length;
  const turn = pageTurn({ ...at, page: most }, most + 2, calls.length);
  const frame = viewBytes([reviewModal({ ...at, page: most }, turn)]);
  const pages: Block[][] = [];
  let page: Block[] = [];
  let bytes = frame;
  const fits = (blocks: readonly Block[]) =>
    page.length + blocks.length + turn.length <= SLACK_VIEW_MAX_BLOCKS &&
    bytes + viewBytes(blocks) <= SLACK_VIEW_MAX_BYTES;
  const add = (blocks: readonly Block[]) => {
    page.push(...blocks);
    bytes += viewBytes(blocks);
  };
  const next = () => {
    pages.push(page);
    page = [];
    bytes = frame;
  };
  for (const blocks of perCall) {
    const after = page.length ? [{ type: "divider" }, ...blocks] : blocks;
    if (fits(after)) {
      add(after);
      continue;
    }
    if (page.length) next();
    for (const block of blocks) {
      if (page.length && !fits([block])) next();
      add([block]);
    }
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
  const calls = approvals.map(shownCall);
  const pages = reviewPages(calls, at);
  const here = { ...at, page: Math.min(Math.max(at.page, 0), pages.length - 1) };
  return reviewModal(here, [...pages[here.page]!, ...pageTurn(here, pages.length, calls.length)]);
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
  const calls = approvals.map(shownCall);
  if (!calls.length) return "unknown command";
  const asks = new Set(calls.flatMap(({ p, ask }) => (p.kind === "input" || !ask ? [] : [ask])));
  const said = asks.size === 1 ? [...asks] : [];
  const named = calls.flatMap(({ p, view, name }) => (view || p.kind === "input" || !said.length ? [name] : []));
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
  return batch && batch.length > 1 ? batch : [{ ...own, reason: own.reason ?? NO_REASON }];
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
    reason: stored.reason ?? NO_REASON,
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
