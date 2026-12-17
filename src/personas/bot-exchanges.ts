import { dateStr } from "../memory/notebook.ts";
import { isHidden, isOverheard, isShownReply, isUserItem, typedBy, type Item } from "../sessions/items.ts";
import type { ItemKind } from "../sessions/items-schema.ts";
import { messageRevision } from "../sessions/message-revisions.ts";
import type { SessionStore } from "../sessions/session-store.ts";
import type { BotMemoryCursor } from "./bot-memory-job-store.ts";
import type { PersonaService } from "./persona-service.ts";

const MESSAGE_KINDS: readonly ItemKind[] = ["UserMessage", "SteeringMessage", "AgentMessage"];
const BOT_REPLY_CHARS = 280;

export interface Exchange {
  seq: number;
  at: number;
  speakerId: string | null;
  speaker: string;
  text: string;
  change?: "edited" | "deleted";
}

export interface ExchangeWindow {
  exchanges: Exchange[];
  throughSeq: number;
}

export interface ExchangeDeps {
  sessions: Pick<SessionStore, "get" | "getItems">;
  personas: Pick<PersonaService, "role">;
}

export type BotSession = NonNullable<Awaited<ReturnType<SessionStore["get"]>>>;

const speakerName = (item: Item) =>
  typeof item.body.name === "string" && item.body.name.trim() ? item.body.name.trim() : "A member";

function editors(deps: ExchangeDeps, personaId: string, session: BotSession) {
  const roles = new Map<string, Promise<boolean>>();
  return (speakerId: string) => {
    let held = roles.get(speakerId);
    if (!held) {
      held = deps.personas
        .role(speakerId, personaId, session.scopeId)
        .then((role) => role === "owner" || role === "write");
      roles.set(speakerId, held);
    }
    return held;
  };
}

async function conversation(
  items: readonly Item[],
  enqueued: ReadonlySet<number>,
  editor: (speakerId: string) => Promise<boolean>,
  deleted: ReadonlySet<number> = new Set(),
): Promise<Exchange[]> {
  const kept: Exchange[] = [];
  let answering = false;
  for (const item of items) {
    if (isUserItem(item)) {
      const speakerId = typedBy(item);
      answering =
        enqueued.has(item.seq) &&
        !deleted.has(item.seq) &&
        !isHidden(item) &&
        !isOverheard(item) &&
        !!speakerId &&
        (await editor(speakerId));
      if (answering && item.text?.trim())
        kept.push({
          seq: item.seq,
          at: item.createdAt,
          speakerId: speakerId!,
          speaker: speakerName(item),
          text: item.text,
        });
    } else if (answering && isShownReply(item) && !isHidden(item))
      kept.push({
        seq: item.seq,
        at: item.createdAt,
        speakerId: null,
        speaker: "Bot",
        text: item.text!.length > BOT_REPLY_CHARS ? `${item.text!.slice(0, BOT_REPLY_CHARS)}…` : item.text!,
      });
  }
  return kept;
}

export async function botSession(
  sessions: ExchangeDeps["sessions"],
  sessionId: string,
): Promise<BotSession | undefined> {
  const session = await sessions.get(sessionId);
  return session && session.type === "dm" && !session.ephemeral && !session.parentSessionId ? session : undefined;
}

export async function exchangeWindow(
  deps: ExchangeDeps,
  personaId: string,
  session: BotSession,
  cursor: Pick<BotMemoryCursor, "reviewedSeq" | "notedSeq" | "eligibleSeqs">,
  budgetChars: number,
  sinceAt = 0,
): Promise<ExchangeWindow> {
  const enqueued = new Set(cursor.eligibleSeqs);
  const editor = editors(deps, personaId, session);
  const since = { sinceSeq: cursor.reviewedSeq + 1 };
  const [fresh, retractions] = await Promise.all([
    deps.sessions.getItems(session.id, { ...since, kinds: MESSAGE_KINDS }),
    deps.sessions.getItems(session.id, { ...since, kinds: ["Retraction"] }),
  ]);
  const taken: Item[] = [];
  let used = 0;
  for (const item of fresh) {
    used += (item.text ?? "").length;
    if (taken.length && used > budgetChars) break;
    taken.push(item);
  }
  const throughSeq =
    taken.length === fresh.length
      ? Math.max(cursor.notedSeq, taken.at(-1)?.seq ?? cursor.reviewedSeq, retractions.at(-1)?.seq ?? 0)
      : taken.at(-1)!.seq;
  const revisions = retractions.flatMap((item) => messageRevision(item) ?? []);
  const byTs = revisions.some((r) => !r.targetSeq)
    ? await deps.sessions.getItems(session.id, { seqs: cursor.eligibleSeqs })
    : [];
  const seqOfTs = new Map(byTs.flatMap((item) => (item.externalId ? [[item.externalId, item.seq] as const] : [])));
  const target = (r: (typeof revisions)[number]) => r.targetSeq ?? (r.ts ? seqOfTs.get(r.ts) : undefined);
  const deleted = new Set(revisions.flatMap((r) => (r.action === "deleted" ? (target(r) ?? []) : [])));
  const edited = new Map(
    revisions.flatMap((r) => (r.action === "edited" && r.text && target(r) ? [[target(r)!, r.text] as const] : [])),
  );
  const current = taken.flatMap((item) => {
    if (item.createdAt < sinceAt) return [];
    const text = edited.get(item.seq);
    return text === undefined ? [item] : [{ ...item, text } as Item];
  });
  const earlierTargets = [...new Set([...deleted, ...edited.keys()])].filter(
    (seq) => seq <= cursor.reviewedSeq && enqueued.has(seq),
  );
  const earlier = earlierTargets.length ? await deps.sessions.getItems(session.id, { seqs: earlierTargets }) : [];
  const revised = (await conversation(earlier, enqueued, editor)).map((ex): Exchange =>
    deleted.has(ex.seq) ? { ...ex, change: "deleted" } : { ...ex, text: edited.get(ex.seq)!, change: "edited" },
  );
  return { exchanges: [...revised, ...(await conversation(current, enqueued, editor, deleted))], throughSeq };
}

export const minuteStr = (at: number) => `${dateStr(at)} ${new Date(at).toISOString().slice(11, 16)} UTC`;

function line(ex: Exchange): string {
  const when = minuteStr(ex.at);
  const who = ex.speakerId === null ? ex.speaker : `#${ex.seq} ${ex.speaker}`;
  if (ex.change === "deleted")
    return `[${who}, ${when}, DELETED this earlier message; drop anything recorded only from it] ${ex.text}`;
  if (ex.change === "edited") return `[${who}, ${when}, EDITED an earlier message to read] ${ex.text}`;
  return `[${who}, ${when}] ${ex.text}`;
}

export const renderExchanges = (exchanges: readonly Exchange[]) => exchanges.map(line).join("\n\n");

export const personTurns = (exchanges: readonly Exchange[]) => exchanges.filter((ex) => ex.speakerId !== null);
