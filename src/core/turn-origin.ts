import { randomBytes } from "node:crypto";
import {
  personalScope,
  type Conversation,
  type Destination,
  type ScopeId,
  type TurnOrigin,
  type TurnRequest,
} from "../types.ts";
export type { TurnOrigin } from "../types.ts";

export function isPersonAuthored(kind: TurnOrigin["kind"]): boolean {
  return kind === "human" || kind === "direct";
}

export function spokenByPerson(origin: TurnOrigin): boolean {
  return origin.kind === "human" || (origin.kind === "ambient" && origin.live === true);
}

export function fromWebhook(origin: TurnOrigin | undefined): boolean {
  return origin?.kind === "automation" && origin.webhookOrigin === true;
}

export function asWebhookWork(origin: TurnOrigin | undefined): Extract<TurnOrigin, { kind: "automation" }> {
  return { ...(origin?.kind === "automation" ? origin : { kind: "automation" }), webhookOrigin: true };
}

export function webhookMark(caller: { origin?: string; webhookOrigin?: true } | null | undefined): {
  webhookOrigin?: true;
} {
  return caller?.webhookOrigin || caller?.origin === "webhook" ? { webhookOrigin: true } : {};
}

export function webhookEditMark(
  caller: Parameters<typeof webhookMark>[0],
  { enabled, archived, state, ...content }: { enabled?: boolean; archived?: boolean; state?: string },
): ReturnType<typeof webhookMark> {
  const stops = enabled === false || archived === true || (state !== undefined && state !== "enabled");
  return stops && Object.keys(content).length === 0 ? {} : webhookMark(caller);
}

function sentViaToken(origin: TurnOrigin): boolean {
  return origin.kind === "human" && origin.viaToken === true;
}

export function isOwnWork(turn: {
  actorId: string;
  scopeId: ScopeId;
  typed: boolean;
  botActor?: boolean;
  personaId?: string;
}): boolean {
  return !turn.botActor && (turn.typed || (!turn.personaId && turn.scopeId === personalScope(turn.actorId)));
}

export function withMessageId(origin: TurnOrigin, sessionTurn: boolean, fresh = false): TurnOrigin {
  if (origin.kind === "automation" || sessionTurn || (origin.id && !fresh)) return origin;
  return { ...origin, id: randomBytes(8).toString("hex") };
}

export function personSpokeTurn(
  input: { origin: TurnOrigin } & Pick<TurnRequest, "sessionSenderId" | "delegatingRunId">,
  conversationKind: Conversation["kind"],
): boolean {
  const { origin } = input;
  const heardLive = origin.kind === "ambient" && origin.live === true && conversationKind !== "dm";
  return !isSessionTurn(input) && (origin.kind === "human" || heardLive);
}

export function typedText(
  input: Pick<TurnRequest, "envelopeWrapped" | "displayText"> & { text: string | null },
): string {
  return (input.envelopeWrapped ? input.displayText : input.text) ?? "";
}

export function answersPersonInChat(
  input: { origin: TurnOrigin; surface?: string } & Pick<
    TurnRequest,
    | "sessionSenderId"
    | "delegatingRunId"
    | "botActor"
    | "approval"
    | "proactiveOpener"
    | "envelopeWrapped"
    | "displayText"
    | "typedOn"
  >,
  conversationKind: Conversation["kind"],
): boolean {
  return (
    (input.surface === "web" || input.surface === "slack") &&
    personSpokeTurn(input, conversationKind) &&
    !sentViaToken(input.origin) &&
    !input.botActor &&
    !input.approval &&
    !input.proactiveOpener &&
    (!input.envelopeWrapped || (!!input.typedOn && !!input.displayText?.trim()))
  );
}

export function isSessionTurn(input: Pick<TurnRequest, "sessionSenderId" | "delegatingRunId">): boolean {
  return !!input.sessionSenderId || !!input.delegatingRunId;
}

export function runStarter(
  input: Pick<TurnRequest, "origin" | "sessionSenderId" | "delegatingRunId">,
  sentByParent: boolean,
): "person" | "subagent" | "wake" | undefined {
  if (sentByParent) return "subagent";
  if (isSessionTurn(input)) return "wake";
  return input.origin && (isPersonAuthored(input.origin.kind) || spokenByPerson(input.origin)) ? "person" : undefined;
}

export function midTurnSessionMessage(message: string, fromParent: boolean): string {
  const sender = fromParent ? "your parent session" : "another session";
  return `A message from ${sender} arrived while you were working. Address it as you continue this turn; it is not a new task.\n${message}`;
}

export function sessionTurnOrigin(origin: TurnOrigin | undefined, text: string): TurnOrigin {
  if (!origin) return { kind: "automation", screenData: text };
  if (origin.kind === "automation") {
    const { fire: _fire, ...relayed } = origin;
    return { ...relayed, screenData: text };
  }
  if (origin.kind === "human") return { kind: "human", ...(origin.viaToken ? { viaToken: true } : {}) };
  if (origin.kind === "ambient") return { kind: "ambient", ...(origin.live ? { live: true } : {}) };
  return { kind: "direct" };
}

export function mayDriveDesktop(
  input: Pick<TurnRequest, "origin" | "botActor" | "proactiveOpener" | "surfaceOrigin">,
): boolean {
  return (
    input.origin?.kind === "human" &&
    !sentViaToken(input.origin) &&
    !input.botActor &&
    !input.proactiveOpener &&
    input.surfaceOrigin?.audience !== "external"
  );
}

export function desktopClientForTurn(
  input: Partial<
    Pick<
      TurnRequest,
      "origin" | "surface" | "desktopClientId" | "proactiveOpener" | "spawned" | "botActor" | "surfaceOrigin"
    >
  > & { attempt?: number },
): string | undefined {
  return mayDriveDesktop(input) && input.surface === "web" && !input.spawned && (input.attempt ?? 1) <= 1
    ? input.desktopClientId
    : undefined;
}

export function introducesUser(
  origin: TurnOrigin,
  input: Pick<TurnRequest, "sessionSenderId" | "delegatingRunId" | "surfaceOrigin">,
): boolean {
  return (
    (isPersonAuthored(origin.kind) || spokenByPerson(origin)) &&
    !isSessionTurn(input) &&
    input.surfaceOrigin?.audience !== "external"
  );
}

export function automationDestination(request: Pick<TurnRequest, "origin" | "surfaceTools">): Destination | undefined {
  return request.origin?.kind === "automation" && !request.surfaceTools ? request.origin.destination : undefined;
}
