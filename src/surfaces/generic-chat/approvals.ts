import type { App } from "../../api/app-types.ts";
import { userFacingFailureClause } from "../../../plugins/chassis/src/failure-copy.ts";
import type { KeychainApprovalView, KeychainApprovals } from "../../credentials/keychain-approval.ts";
import { samePerson } from "../../directory/person.ts";
import { automationDestination } from "../../core/turn-origin.ts";
import {
  isSystemActor,
  type ActorAssertion,
  type Delivery,
  type PendingApproval,
  type Destination,
  type TurnRequest,
} from "../../types.ts";
import { errMessage } from "../../util/errors.ts";
import { incompleteApprovalInput, toolCallView } from "../../core/approval-disclosure.ts";
import {
  APPROVAL_ACTION_IDS,
  APPROVAL_DECISION_LABEL,
  APPROVAL_REQUESTER_ONLY,
  AWAITING_APPROVAL,
  KEYCHAIN_ACTION_IDS,
  approvalButtons,
  grantCoverageNote,
  approvalDecision,
  approvalDeliveryKey,
  argText,
  keychainButtons,
  keychainCardWording,
  keychainDecision,
  replayableTurn,
  type ApprovalDecision,
  type CardButton,
} from "../approval-cards.ts";
import type { SurfaceAction } from "../contract.ts";
import { codeFence } from "../../util/markdown.ts";
import type { GenericChatClient } from "./client.ts";
import { deleteGenericChatMessage, editGenericChatMessage, postGenericChatMessage } from "./messages.ts";
import { genericChatUserIds, parseGenericChatAccount, parseGenericChatRef } from "./protocol.ts";

type ApprovalSubject = Pick<
  PendingApproval,
  "command" | "summary" | "kind" | "call" | "completeText" | "strictToolGrant" | "incompleteInput"
>;

interface Card {
  body: string;
  actions: SurfaceAction[];
}

export interface GenericChatCard extends Card {
  key: string;
  resolved?: true;
}

export interface GenericChatActionClick {
  eventId: string;
  account: string;
  kind: "group" | "dm";
  chat: string;
  thread?: string;
  messageId: string;
  actionId: string;
  userId: string;
  actor: ActorAssertion;
}

function surfaceAction(button: CardButton, userIds: string[] | undefined): SurfaceAction {
  return {
    id: `${button.actionId}:${encodeURIComponent(button.value)}`,
    label: button.label,
    style: button.style ?? "default",
    ...(userIds ? { userIds } : {}),
  };
}

function parseAction(id: string): { actionId: string; value: string } | undefined {
  const colon = id.indexOf(":");
  if (colon < 1) return undefined;
  try {
    return { actionId: id.slice(0, colon), value: decodeURIComponent(id.slice(colon + 1)) };
  } catch {
    return undefined;
  }
}

function inline(text: string): string {
  const line = text
    .replaceAll("`", "'")
    .split("\n")
    .map((part) => part.trim())
    .filter(Boolean)
    .join(" ");
  return `\`${line}\``;
}

function block(text: string): string {
  const fence = codeFence(text);
  return `${fence}\n${text}\n${fence}`;
}

function toolTitle(view: ReturnType<typeof toolCallView>): string | undefined {
  if (!view) return undefined;
  return view.tool ? `${view.label} · ${inline(view.tool)}` : inline(view.label);
}

function commandDetail(p: ApprovalSubject, view: ReturnType<typeof toolCallView>): string {
  if (p.kind === "input") return "";
  if (p.completeText === "signoff") return `**Sign-off:**\n${block(p.command)}`;
  if (p.strictToolGrant?.proposedInput)
    return `**One ${inline(p.strictToolGrant.tool)} call with any arguments this turn. Proposed arguments:**\n${block(JSON.stringify(p.strictToolGrant.proposedInput))}`;
  if (!view) return `**Command:**\n${block(p.command)}`;
  const options = view.options ? `Call options:\n${block(JSON.stringify(view.options))}\n` : "";
  return (
    options +
    Object.entries(view.args)
      .map(([key, value]) => {
        const text = argText(value);
        return text.includes("\n") || text.includes("`") || text.trim() !== text
          ? `${key}:\n${block(text)}`
          : `${key}: ${inline(text)}`;
      })
      .join("\n")
  );
}

function commandApprovalCard(p: PendingApproval, userIds: string[] | undefined): Card {
  const view = toolCallView(p);
  const problem = incompleteApprovalInput(p, view);
  const title = toolTitle(view);
  const status = problem ? "Deny only" : "Approval needed";
  const heading = title ? `🔒 **${status}:** ${title}` : `🔒 **${status}.**`;
  const includesSummary =
    p.kind !== "input" && (p.completeText === "signoff" || (p.incompleteInput && p.summary === p.command));
  const lines = [
    heading,
    p.summary && p.summary !== view?.label && !p.strictToolGrant && !includesSummary ? p.summary : "",
    p.purpose ? `**Why:** ${p.purpose}` : "",
    commandDetail(p, view),
    `**Flagged as:** ${p.reason}`,
    problem ?? grantCoverageNote(p, inline),
  ];
  return {
    body: lines.filter(Boolean).join("\n\n"),
    actions: approvalButtons(p)
      .filter((b) => !problem || b.actionId === "hilo_deny")
      .map((b) => surfaceAction(b, userIds)),
  };
}

function commandDecisionBody(p: ApprovalSubject, decision: ApprovalDecision, by?: string): string {
  const view = toolCallView(p);
  let subject: string;
  if (p.kind === "input") subject = "flagged message";
  else if (incompleteApprovalInput(p, view)) subject = toolTitle(view) ?? "incomplete request";
  else if (p.completeText === "signoff") subject = inline(p.summary || "sign-off");
  else if (p.strictToolGrant) subject = inline(p.strictToolGrant.tool);
  else subject = toolTitle(view) ?? inline(p.command);
  const who = by ? ` by ${by}` : "";
  return `${decision === "deny" ? "" : "✅ "}${APPROVAL_DECISION_LABEL[decision]}${who} · ${subject}`;
}

function keychainCard(surface: string, view: KeychainApprovalView, account: string | undefined): Card {
  const { pending, duration, status } = keychainCardWording(view);
  const summary = `Use your **${view.service}** credential in ${view.conversation}${duration}.`;
  return {
    body: `${pending ? "🔒 **Approval needed.**" : `**${status}**`}\n\n${summary}`,
    actions: pending
      ? keychainButtons(view.ask).map((b) =>
          surfaceAction(b, account ? genericChatUserIds(surface, view.ask.ownerSurfaceUser, account) : undefined),
        )
      : [],
  };
}

export function genericChatApprovalCardRoute(
  host: Pick<GenericChatClient, "surface" | "cardsInDmsOnly">,
  request: TurnRequest,
): Destination | undefined {
  if (isSystemActor(request.actor.externalId)) return undefined;
  const { surface } = host;
  const dmOnly = host.cardsInDmsOnly === true;
  const dest = automationDestination(request);
  if (dest?.type === surface) {
    if (dmOnly && parseGenericChatRef(surface, dest.target)?.kind !== "dm") return undefined;
    return dest;
  }
  const ref = request.deliveryTarget ? parseGenericChatRef(surface, request.deliveryTarget) : null;
  if (!ref || (dmOnly && ref.kind !== "dm") || !request.liveReplies) return undefined;
  return {
    type: surface,
    target: request.deliveryTarget!,
    account: { id: ref.account, workspace: ref.account },
  };
}

export async function genericChatCard(
  surface: string,
  deps: { app: Pick<App, "getApproval">; keychainApprovals?: Pick<KeychainApprovals, "card"> },
  d: Pick<Delivery, "destination" | "idempotencyKey">,
): Promise<GenericChatCard | null | undefined> {
  const { commandApprovalId, keychainAskId } = d.destination;
  const account = parseGenericChatRef(surface, d.destination.target)?.account;
  if (commandApprovalId) {
    const record = await deps.app.getApproval(commandApprovalId);
    if (!record || d.idempotencyKey !== approvalDeliveryKey(commandApprovalId, record)) return null;
    const userIds = account ? genericChatUserIds(surface, record.request?.surfaceOrigin?.author, account) : undefined;
    return {
      ...commandApprovalCard(
        { ...record, requestId: commandApprovalId, reason: record.reason ?? "Approval required" },
        userIds,
      ),
      key: d.idempotencyKey,
    };
  }
  if (keychainAskId) {
    const view = await deps.keychainApprovals?.card(keychainAskId);
    if (!view) return null;
    const key = `ask:${keychainAskId}:notice`;
    return {
      ...keychainCard(surface, view, account),
      key,
      ...(d.idempotencyKey === key ? {} : { resolved: true as const }),
    };
  }
  return undefined;
}

export function createGenericChatApprovals(deps: {
  client: GenericChatClient;
  app: Pick<App, "turn" | "getApproval" | "ingestSurfaceEvents" | "readSurfaceMessages">;
  keychainApprovals?: Pick<KeychainApprovals, "decide">;
}) {
  const { surface } = deps.client;
  async function invoke(click: GenericChatActionClick): Promise<void> {
    const parsed = parseAction(click.actionId);
    if (!parsed) return;
    const eventId = parseGenericChatAccount(click.account)?.origin
      ? `${click.account}:${click.eventId}`
      : click.eventId;
    const where = {
      surface,
      account: click.account,
      kind: click.kind,
      chat: click.chat,
      ...(click.thread ? { thread: click.thread } : {}),
    };
    const settle = (card: Card): Promise<void> =>
      editGenericChatMessage(deps, where, click.messageId, card.body, card.actions);
    const tell = async (text: string): Promise<void> => {
      await postGenericChatMessage(deps, where, {
        text,
        idempotencyKey: `action:${eventId}`,
        recipientUserId: click.userId,
      });
    };

    const command = APPROVAL_ACTION_IDS.find((id) => id === parsed.actionId);
    if (command) {
      const record = await deps.app.getApproval(parsed.value);
      const request = record?.request;
      const dest = request ? automationDestination(request) : undefined;
      const target = request?.deliveryTarget ?? (dest?.type === surface ? dest.target : undefined);
      const ref = target ? parseGenericChatRef(surface, target) : null;
      if (!record || !request || ref?.account !== click.account || ref.chat !== click.chat)
        return deleteGenericChatMessage(deps, where, click.messageId);
      if (!samePerson(request.actor.externalId, click.actor.externalId)) return tell(APPROVAL_REQUESTER_ONLY);
      const decision = approvalDecision(command);
      if (decision !== "deny") {
        const problem = incompleteApprovalInput(record, toolCallView(record));
        if (problem) return tell(problem);
      }
      const { clientSurface: _client, ...replayed } = replayableTurn(request);
      const queued = await deps.app.turn({
        ...replayed,
        surface: request.surface,
        actor: click.actor,
        approval: {
          requestId: parsed.value,
          approved: decision !== "deny",
          ...(decision !== "deny" ? { scope: decision } : {}),
        },
        async: true,
        idempotencyKey: `${surface}:action:${eventId}`,
      });
      if (!queued.runId && queued.status === "pending_approval")
        return tell(
          `${queued.reason ?? AWAITING_APPROVAL} This approval stays pending; try again once the conversation is unblocked.`,
        );
      const line = commandDecisionBody(record, decision, click.actor.displayName);
      return settle({
        body:
          queued.runId || queued.status === "queued"
            ? line
            : `${line}\n\nI can't continue — ${userFacingFailureClause(queued)}.`,
        actions: [],
      });
    }

    const keychain = KEYCHAIN_ACTION_IDS.find((id) => id === parsed.actionId);
    if (!keychain) return;
    if (!deps.keychainApprovals)
      return tell("Couldn't complete this approval: approvals aren't available right now. Try again shortly.");
    let view: KeychainApprovalView;
    try {
      view = await deps.keychainApprovals.decide(parsed.value, click.actor, keychainDecision(keychain));
    } catch (error) {
      return tell(`Couldn't complete this approval: ${errMessage(error)} You can try the button again.`);
    }
    return settle(keychainCard(surface, view, click.account));
  }

  return { invoke };
}
