import type { Run } from "../runs/run-store.ts";
import type { TurnOrigin } from "../types.ts";

export interface Incoming {
  origin: TurnOrigin["kind"];
  person: boolean;
  text: string;
  hasFiles: boolean;
  actorId: string;
  modelAccount?: string;
  dedupKey?: string;
  routed: boolean;
  bot?: boolean;
}

export interface LiveTurn {
  origin: TurnOrigin["kind"];
  actorId: string;
  modelAccount?: string;
  dedupKey?: string | null;
  handlesThisMessage: boolean;
  bot?: boolean;
}

export interface IncomingPrefs {
  midTurn?: "steer" | "queue";
}

type TurnReason =
  | "not-mid-turn"
  | "nothing-live"
  | "duplicate"
  | "account"
  | "automation-live"
  | "unprompted-live"
  | "queue-preference"
  | "bot-message"
  | "bot-turn";

export type IncomingRoute =
  { kind: "turn"; reason: TurnReason } | { kind: "steer" } | { kind: "drop"; reason: "empty" };

export function mayMeetLiveTurn(message: Incoming): boolean {
  return !message.routed && (message.origin === "human" || message.origin === "ambient");
}

export function liveTurnOf(run: Run, handlesThisMessage = false): LiveTurn {
  return {
    origin: run.request.origin.kind,
    actorId: run.request.actor.id,
    modelAccount: run.request.modelAccount ?? "company",
    dedupKey: run.dedupKey ?? null,
    handlesThisMessage,
    ...(run.request.botActor ? { bot: true } : {}),
  };
}

export function routeIncoming(message: Incoming, live: LiveTurn | null, prefs: IncomingPrefs): IncomingRoute {
  if (!mayMeetLiveTurn(message)) return { kind: "turn", reason: "not-mid-turn" };
  if (!live) return { kind: "turn", reason: "nothing-live" };
  if (message.dedupKey && message.dedupKey === live.dedupKey) return { kind: "turn", reason: "duplicate" };
  if (!message.text.trim() && !message.hasFiles) return { kind: "drop", reason: "empty" };
  if (live.bot && message.person && !message.bot && !live.handlesThisMessage)
    return { kind: "turn", reason: "bot-turn" };
  const sameAccount =
    message.modelAccount !== undefined &&
    message.modelAccount === live.modelAccount &&
    (message.modelAccount === "company" || message.actorId === live.actorId);
  if (!sameAccount) return { kind: "turn", reason: "account" };
  if (message.bot && !live.bot) return { kind: "turn", reason: "bot-message" };
  if (!live.handlesThisMessage) {
    if (live.origin === "automation" && message.person && prefs.midTurn !== "steer")
      return { kind: "turn", reason: "automation-live" };
    if (live.origin === "ambient" && message.origin === "human") return { kind: "turn", reason: "unprompted-live" };
    if (prefs.midTurn === "queue") return { kind: "turn", reason: "queue-preference" };
  }
  return { kind: "steer" };
}
