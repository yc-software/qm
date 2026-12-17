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
  APPROVAL_DECISION_LABEL,
  APPROVAL_SCOPE_ACTION_ID,
  type ApprovalDecisionRecord,
  type CardButton,
  type GrantScope,
  type PendingApproval,
  type ToolCallView,
  confirmButton,
  denyButton,
  offeredScopes,
  replayableTurn,
  argText,
  grantedCoverage,
  scopeChoiceValue,
  scopeCoverage,
  toolCallView,
} from "../surfaces/approval-cards.ts";

export interface SlackApprovalMessage {
  text: string;
  blocks: Array<Record<string, unknown>>;
}

const APPROVAL_BLOCK_PREFIX = "hilo_approval:";
const ORIGIN_BLOCK_ID = "hilo_origin";
const SCOPE_CHOICE: Record<GrantScope, string> = {
  once: "Just this once",
  session: "For this conversation",
  always: "Always",
};
const SCREEN_HEADING = "My security screen flagged part of this message. Allow it?";
const INLINE_COMMAND_MAX = 1_800;
const COMMAND_SECTIONS_MAX = 6;
const CALL_LINE_MAX = 200;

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

interface TitledApproval {
  command: string;
  purpose?: string;
  summary?: string;
  kind?: string;
  call?: PendingApproval["call"];
}

function isDescribed(p: TitledApproval, view: ToolCallView | null): boolean {
  return Boolean(view || p.purpose?.trim() || p.summary?.trim());
}

function cardTitle(p: TitledApproval, view: ToolCallView | null): string {
  return approvalHeading(p, view && { tool: view.tool ?? view.label });
}

function toolNamedApartFrom(title: string, view: ToolCallView): string[] {
  const words = toolWords(view.tool ?? view.label);
  return words.toLowerCase() === plainWords(title).toLowerCase() ? [] : [words];
}

function callOnOneLine(view: ToolCallView, title: string): string | null {
  const sent = Object.entries(view.args).map(([key, value]) => `${plainWords(key)}: ${argText(value) || '""'}`);
  const line = [...toolNamedApartFrom(title, view), ...sent].join(" · ");
  return line.length <= CALL_LINE_MAX && !line.includes("\n") ? line : null;
}

function titleBlock(text: string): Record<string, unknown> {
  return {
    type: "rich_text",
    elements: [{ type: "rich_text_section", elements: [{ type: "text", text, style: { bold: true } }] }],
  };
}

function contextBlock(text: string): Record<string, unknown> {
  return { type: "context", elements: [{ type: "mrkdwn", text }] };
}

function literalContextBlock(text: string): Record<string, unknown> {
  return { type: "context", elements: [{ type: "plain_text", text, emoji: false }] };
}

function moreButton(requestId: string): CardButton {
  return { actionId: APPROVAL_SCOPE_ACTION_ID, value: scopeChoiceValue(requestId, "once"), label: "More options" };
}

function withRevoke(scope: GrantScope, line: string, settingsUrl: string | undefined): string {
  if (scope !== "always") return line;
  return `${line} Revoke in ${settingsUrl ? `<${settingsUrl}|Settings>` : "Settings on the web"}.`;
}

function coverageLine(
  scope: GrantScope,
  covers: string,
  caution: string | undefined,
  settingsUrl: string | undefined,
): string {
  const line = scopeCoverage(scope, inlineCode(escapeSlackText(covers)));
  const warned = scope === "always" && caution ? `⚠️ ${line} ${escapeSlackText(caution)}` : line;
  return withRevoke(scope, warned, settingsUrl);
}

function scopePicker(
  p: PendingApproval,
  selected: GrantScope,
  offered: GrantScope[],
  settingsUrl: string | undefined,
): Array<Record<string, unknown>> {
  if (offered.length < 2 || !p.grantCovers) return [];
  const option = (scope: GrantScope) => ({
    text: { type: "plain_text", text: SCOPE_CHOICE[scope] },
    value: scopeChoiceValue(p.requestId, scope),
  });
  return [
    {
      type: "actions",
      block_id: `${APPROVAL_SCOPE_ACTION_ID}:${selected}:${p.requestId}`.slice(0, 255),
      elements: [
        {
          type: "radio_buttons",
          action_id: APPROVAL_SCOPE_ACTION_ID,
          options: offered.map(option),
          initial_option: option(selected),
        },
      ],
    },
    contextBlock(coverageLine(selected, p.grantCovers, p.grantCaution, settingsUrl)),
  ];
}

interface OpenApprovalCard {
  scope: GrantScope;
  settingsUrl?: string | undefined;
}

export function approvalMessage(approvals: readonly PendingApproval[], open?: OpenApprovalCard): SlackApprovalMessage {
  const items = approvals.length
    ? approvals
    : [{ requestId: "", command: "unknown command", reason: "requires approval" }];
  const text: string[] = [];
  const blocks: Array<Record<string, unknown>> = [];
  for (const p of items) {
    const view = toolCallView(p);
    const named = p.kind === "input" ? SCREEN_HEADING : cardTitle(p, view);
    const title = clip(named, 400).replaceAll("\n", " ");
    let notice = `Approval needed before I can run ${inlineCode(p.command)}.`;
    if (p.kind === "input") notice = title;
    else if (isDescribed(p, view)) notice = `Approval needed: ${escapeSlackText(title)}`;
    text.push(notice);
    const viewArgs = view ? argLines(view.args) : [];
    const shownArgs = view !== null && viewArgs.join("\n").length <= INLINE_COMMAND_MAX;
    const longText = view ? JSON.stringify(view.args, null, 2) : p.command;
    const longCommand = p.kind !== "input" && !shownArgs && (view !== null || p.command.length > INLINE_COMMAND_MAX);
    const sections = longCommand ? slackSectionBlocks(longText, { code: true }) : [];
    const reviewable = sections.length <= COMMAND_SECTIONS_MAX;
    const offered = reviewable ? offeredScopes(p) : [];
    const selected = open && offered.includes(open.scope) ? open.scope : "once";
    const oneLine = view && reviewable && !open ? callOnOneLine(view, title) : null;
    const commandHeading = view ? "*Arguments:*" : "*Command:*";
    const detail: string[] = [];
    if (!reviewable)
      detail.push(
        `${commandHeading} too long to show in Slack. Open ${slackLink(p.originUrl, "this conversation in QM")} on the web to review and approve it.`,
      );
    else if (shownArgs) detail.push(...(oneLine === null ? viewArgs : []));
    else if (longCommand) detail.push(commandHeading);
    else if (p.kind !== "input") detail.push(inlineCode(p.command));
    if (view && (open || !reviewable)) detail.push(`*Flagged as:* ${clip(p.reason, 200)}`);
    const lines = [...(p.summary && !view && p.summary.trim() !== named ? [clip(p.summary, 400)] : []), ...detail];
    const callLine = view && (open ? toolLine(view) : (oneLine ?? toolNamedApartFrom(title, view)[0]));
    blocks.push(titleBlock(title));
    if (callLine) blocks.push(literalContextBlock(callLine));
    if (lines.length) blocks.push({ type: "section", text: { type: "mrkdwn", text: clip(lines.join("\n"), 2900) } });
    if (reviewable) blocks.push(...sections);
    if (!view) blocks.push(contextBlock(`Flagged as: ${clip(p.reason, 200)}`));
    if (open) blocks.push(...scopePicker(p, selected, offered, open.settingsUrl));
    blocks.push({
      type: "actions",
      block_id: `${APPROVAL_BLOCK_PREFIX}${p.requestId || "unknown"}`.slice(0, 255),
      elements: [
        ...(reviewable ? [confirmButton(p.requestId, selected)] : []),
        denyButton(p.requestId),
        ...(!open && reviewable && (view || offered.length > 1) ? [moreButton(p.requestId)] : []),
      ].map(slackButton),
    });
  }
  return { text: text.join("\n"), blocks };
}

const DECIDING_LABEL: Record<ApprovalDecisionRecord["decision"], string> = {
  deny: "Denying",
  once: "Allowing once",
  session: "Allowing for this conversation",
  always: "Allowing always",
};

interface DecidedApproval extends TitledApproval {
  grantCovers?: string;
}

function decidedSubject(p: TitledApproval, view: ToolCallView | null): string {
  if (p.kind === "input") return "flagged message";
  return clip(isDescribed(p, view) ? cardTitle(p, view) : p.command.trim(), DECISION_DETAIL_MAX);
}

function approvalDecisionLine(p: DecidedApproval, record: ApprovalDecisionRecord): string {
  const view = toolCallView(p);
  const subject = decidedSubject(p, view);
  const what = ` · ${[subject, ...(view ? toolNamedApartFrom(subject, view) : [])].join(" · ").replaceAll("\n", " ")}`;
  if (record.state === "inactive") return `No longer active${what}`;
  if (record.state === "pending") return `⏳ ${DECIDING_LABEL[record.decision]}${what}…`;
  const label = `${APPROVAL_DECISION_LABEL[record.decision]}${what}`;
  return record.decision === "deny" ? label : `✅ ${label}`;
}

export function approvalDecisionMessage(
  p: DecidedApproval,
  record: ApprovalDecisionRecord,
  extra: string[] = [],
  settingsUrl?: string,
): SlackApprovalMessage {
  const line = approvalDecisionLine(p, record);
  const standing = record.decision === "session" || record.decision === "always" ? record.decision : null;
  const coverage =
    standing && p.grantCovers && record.state === "done"
      ? [withRevoke(standing, grantedCoverage(standing, inlineCode(escapeSlackText(p.grantCovers))), settingsUrl)]
      : [];
  return {
    text: [escapeSlackText(line), ...coverage, ...extra].join("\n"),
    blocks: [
      literalContextBlock(line),
      ...coverage.map(contextBlock),
      ...(extra.length ? [{ type: "section", text: { type: "mrkdwn", text: clip(extra.join("\n"), 2900) } }] : []),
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
