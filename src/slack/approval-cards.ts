import { clip, inlineCode } from "./util.ts";
import { escapeSlackText, slackSectionBlocks } from "./mrkdwn.ts";
import { isSystemActor, wornOn, type Destination, type Session, type TurnRequest } from "../types.ts";
import { personaWornBy } from "../personas/persona-service.ts";
import { accountOf } from "../surfaces/contract.ts";
import { principalDestination } from "../reach/reach.ts";
import { parseDeliveryTarget } from "./delivery.ts";
import { turnSurface } from "../surfaces/turn-flow.ts";
import {
  APPROVAL_DECISION_LABEL,
  type ApprovalDecisionRecord,
  type CardButton,
  type PendingApproval,
  type ToolCallView,
  approvalButtons,
  replayableTurn,
  argText,
  toolCallView,
} from "../surfaces/approval-cards.ts";

export interface SlackApprovalMessage {
  text: string;
  blocks: Array<Record<string, unknown>>;
}

const APPROVAL_BLOCK_PREFIX = "hilo_approval:";
const INLINE_COMMAND_MAX = 1_800;
const SECTION_TEXT_MAX = 2_900;
const COMMAND_SECTIONS_MAX = 6;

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

export interface ApprovalCardDestination {
  toDm: boolean;
  channelPointer: string;
}

export function approvalCardDestination(threadOnly: boolean): ApprovalCardDestination {
  return threadOnly
    ? { toDm: true, channelPointer: "I sent you a DM to approve before I run that." }
    : { toDm: false, channelPointer: "" };
}

const ARG_VALUE_MAX = 500;
const DECISION_DETAIL_MAX = 1_500;

function argLines(args: Record<string, unknown>): string[] {
  return Object.entries(args).map(([key, value]) => {
    const text = clip(argText(value), ARG_VALUE_MAX);
    return text.includes("\n")
      ? `${escapeSlackText(key)}:\n\`\`\`${escapeSlackText(text.replaceAll("`", "'"))}\`\`\``
      : `${escapeSlackText(key)}: ${inlineCode(escapeSlackText(text))}`;
  });
}

function toolTitle(view: ToolCallView): string {
  return view.tool
    ? `${escapeSlackText(view.label)} · ${inlineCode(escapeSlackText(view.tool))}`
    : inlineCode(escapeSlackText(view.label));
}

export function approvalMessage(approvals: readonly PendingApproval[]): SlackApprovalMessage {
  const items = approvals.length
    ? approvals
    : [{ requestId: "", command: "unknown command", reason: "requires approval" }];
  const describe = (p: (typeof items)[number]): string => {
    if (p.kind === "input") return "My security screen flagged part of this message. Allow it?";
    if (p.purpose) return `Approval needed: ${escapeSlackText(clip(p.purpose, 400))}`;
    const view = toolCallView(p);
    if (view) return `Approval needed: ${toolTitle(view)}`;
    return `Approval needed before I can run ${inlineCode(p.command)}.`;
  };
  const text = items.map(describe).join("\n");
  const blocks: Array<Record<string, unknown>> = [];
  for (const p of items) {
    const view = toolCallView(p);
    const viewArgs = view ? argLines(view.args) : [];
    let heading = view ? `:lock: *Approval needed:* ${toolTitle(view)}` : ":lock: *Approval needed.*";
    if (p.kind === "input") heading = ":lock: *My security screen flagged part of this message. Allow it?*";
    const lines = [heading];
    if (p.summary && !view) lines.push(clip(p.summary, 400));
    if (p.purpose) lines.push(`*Why:* ${escapeSlackText(clip(p.purpose, 400))}`);
    const flagLine = `*Flagged as:* ${clip(p.reason, 200)}`;
    const detailText = view && p.summaryDetail ? escapeSlackText(p.summaryDetail) : "";
    const inlineDetail = Boolean(detailText) && [...lines, detailText, flagLine].join("\n").length <= SECTION_TEXT_MAX;
    if (inlineDetail) lines.push(detailText);
    const detailSections = detailText && !inlineDetail ? slackSectionBlocks(detailText) : [];
    const argOverflow =
      view !== null && Object.values(view.args).some((value) => argText(value).length > ARG_VALUE_MAX);
    const shownArgs =
      view !== null &&
      !argOverflow &&
      !detailSections.length &&
      viewArgs.join("\n").length <= INLINE_COMMAND_MAX &&
      [...lines, ...viewArgs, flagLine].join("\n").length <= SECTION_TEXT_MAX;
    const longText = view ? JSON.stringify(view.args, null, 2) : p.command;
    const longCommand =
      p.kind !== "input" &&
      !shownArgs &&
      (argOverflow || view !== null || detailSections.length > 0 || p.command.length > INLINE_COMMAND_MAX);
    const commandSections = longCommand ? slackSectionBlocks(longText, { code: true }) : [];
    const extraSections = [...detailSections, ...commandSections];
    const shown = extraSections.length <= COMMAND_SECTIONS_MAX;
    const commandHeading = view ? "*Arguments:*" : "*Command:*";
    const webLink =
      p.originUrl && /^https?:\/\//.test(p.originUrl)
        ? `<${p.originUrl.replaceAll("|", "%7C").replaceAll(">", "%3E")}|this conversation in QM>`
        : "this conversation in QM";
    if (shownArgs) lines.push(...viewArgs);
    else if (longCommand || detailSections.length)
      lines.push(
        shown
          ? commandHeading
          : `${commandHeading} too long to show in Slack. Open ${webLink} on the web to review and approve it.`,
      );
    else if (p.kind !== "input") lines.push(`*Command:* ${inlineCode(p.command)}`);
    lines.push(flagLine);
    blocks.push({
      type: "section",
      text: { type: "mrkdwn", text: clip(lines.join("\n"), SECTION_TEXT_MAX) },
    });
    if (extraSections.length && shown) blocks.push(...extraSections);
    blocks.push({
      type: "actions",
      block_id: `${APPROVAL_BLOCK_PREFIX}${p.requestId || "unknown"}`.slice(0, 255),
      elements: approvalButtons(p, (!longCommand && !detailSections.length) || shown).map(slackButton),
    });
  }
  return { text, blocks };
}

function approvalDecisionStatus(kind: string | undefined, record: ApprovalDecisionRecord): string {
  const what = kind === "input" ? " · flagged message" : "";
  const label = `${APPROVAL_DECISION_LABEL[record.decision]}${what}`;
  if (record.state === "pending") return record.decision === "deny" ? `⏳ Denying${what}…` : `⏳ ${label} — running…`;
  return record.decision === "deny" ? label : `✅ ${label}`;
}

function approvalDecisionSubject(p: { command: string; summary?: string; kind?: string }): string {
  if (p.kind === "input") return "";
  const view = toolCallView(p);
  if (!view) return clip(p.command.trim(), DECISION_DETAIL_MAX);
  return view.tool ? `${view.label} · ${view.tool}` : view.label;
}

function approvalDecisionDetail(p: { command: string; summary?: string; kind?: string }): string | null {
  const entries = Object.entries(toolCallView(p)?.args ?? {});
  if (!entries.length) return null;
  return clip(
    entries.map(([key, value]) => `${escapeSlackText(key)}: ${escapeSlackText(argText(value))}`).join(" · "),
    DECISION_DETAIL_MAX,
  );
}

export function approvalDecisionMessage(
  p: { command: string; summary?: string; kind?: string },
  record: ApprovalDecisionRecord,
  extra: string[] = [],
): SlackApprovalMessage {
  const status = approvalDecisionStatus(p.kind, record);
  const subject = approvalDecisionSubject(p);
  const detail = approvalDecisionDetail(p);
  const quoted = subject ? subject.split("\n").map((line) => `> ${escapeSlackText(line)}`) : [];
  return {
    text: [status, ...quoted, ...extra].join("\n"),
    blocks: [
      {
        type: "rich_text",
        elements: [
          { type: "rich_text_section", elements: [{ type: "text", text: status }] },
          ...(subject ? [{ type: "rich_text_quote", elements: [{ type: "text", text: subject }] }] : []),
        ],
      },
      ...(extra.length ? [{ type: "section", text: { type: "mrkdwn", text: clip(extra.join("\n"), 2900) } }] : []),
      ...(detail ? [{ type: "context", elements: [{ type: "mrkdwn", text: detail }] }] : []),
    ],
  };
}

export interface StoredApproval {
  requestId: string;
  command: string;
  reason?: string;
  purpose?: string;
  summary?: string;
  summaryDetail?: string;
  kind?: "approval" | "input";
  grantModes?: { session: boolean; always: boolean };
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
  summaryDetail?: string;
  kind?: "approval" | "input";
  grantModes?: { session: boolean; always: boolean };
  turn: Record<string, unknown>;
}

export function recoveredApprovalContext(
  stored: Pick<
    StoredApproval,
    "command" | "reason" | "purpose" | "summary" | "summaryDetail" | "kind" | "grantModes" | "request"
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
  const turn = replayableTurn(req);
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
    ...(stored.summaryDetail ? { summaryDetail: stored.summaryDetail } : {}),
    ...(stored.kind ? { kind: stored.kind } : {}),
    ...(stored.grantModes ? { grantModes: stored.grantModes } : {}),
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
