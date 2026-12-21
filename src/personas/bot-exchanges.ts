import { dateStr } from "../memory/facts.ts";
import { isHidden, isOverheard, isShownReply, isUserItem, typedBy, type Item } from "../sessions/items.ts";
import { messageRevision } from "../sessions/message-revisions.ts";
import type { GetItemsOptions, SessionStore } from "../sessions/session-store.ts";
import { scopeId } from "../types.ts";
import { botPageRole } from "./bot-memory.ts";
import type { PersonaService } from "./persona-service.ts";

const BOT_REPLY_CHARS = 280;

export interface Exchange {
  seq: number;
  at: number;
  speakerId: string | null;
  speaker: string;
  text: string;
}

export interface ExchangeWindow {
  exchanges: Exchange[];
  throughSeq: number;
  complete: boolean;
}

export interface ExchangeDeps {
  sessions: Pick<SessionStore, "get" | "getItems">;
  personas: Pick<PersonaService, "role">;
}

export type BotSession = NonNullable<Awaited<ReturnType<SessionStore["get"]>>>;

const speakerName = (item: Item) =>
  typeof item.body.name === "string" && item.body.name.trim() ? item.body.name.trim() : "A member";

async function conversation(
  deps: ExchangeDeps,
  personaId: string,
  session: BotSession,
  items: readonly Item[],
  deleted: ReadonlySet<number>,
): Promise<Exchange[]> {
  const roles = new Map<string, Promise<boolean>>();
  const editor = (speakerId: string) => {
    let held = roles.get(speakerId);
    if (!held) {
      held = botPageRole(deps.personas, speakerId, personaId, session.scopeId).then(
        (role) => role === "owner" || role === "write",
      );
      roles.set(speakerId, held);
    }
    return held;
  };
  const kept: Exchange[] = [];
  let answering = false;
  for (const item of items) {
    if (isUserItem(item)) {
      const speakerId = typedBy(item);
      answering =
        item.body.botMemoryScope === scopeId("persona", personaId) &&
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
    } else if (answering && isShownReply(item) && item.body.personaId === personaId && !isHidden(item))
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
  return session && !session.ephemeral && !session.parentSessionId ? session : undefined;
}

export async function exchangeWindow(
  deps: ExchangeDeps,
  personaId: string,
  session: BotSession,
  read: Pick<GetItemsOptions, "sinceSeq" | "limit">,
  budgetChars: number,
): Promise<ExchangeWindow> {
  const fresh = await deps.sessions.getItems(session.id, { ...read, messagesOnly: "chat" });
  const taken: Item[] = [];
  let used = 0;
  for (const item of fresh) {
    used += (item.text ?? "").length;
    if (taken.length && used > budgetChars) break;
    taken.push(item);
  }
  const said = taken.filter(isUserItem).map((item) => item.seq);
  const revisions = said.length ? await deps.sessions.getItems(session.id, { targetSeqs: said }) : [];
  const deleted = new Set<number>();
  const edited = new Map<number, string>();
  for (const revision of revisions.flatMap((item) => messageRevision(item) ?? [])) {
    if (revision.targetSeq === undefined) continue;
    if (revision.action === "deleted") deleted.add(revision.targetSeq);
    else if (revision.text) edited.set(revision.targetSeq, revision.text);
  }
  const live = taken.map((item) => (edited.has(item.seq) ? ({ ...item, text: edited.get(item.seq)! } as Item) : item));
  return {
    exchanges: await conversation(deps, personaId, session, live, deleted),
    throughSeq: taken.at(-1)?.seq ?? 0,
    complete: taken.length === fresh.length,
  };
}

const minuteStr = (at: number) => `${dateStr(at)} ${new Date(at).toISOString().slice(11, 16)} UTC`;

function line(ex: Exchange): string {
  const who = ex.speakerId === null ? ex.speaker : `#${ex.seq} ${ex.speaker}`;
  return `[${who}, ${minuteStr(ex.at)}] ${ex.text}`;
}

export const renderExchanges = (exchanges: readonly Exchange[]) => exchanges.map(line).join("\n\n");

export const personTurns = (exchanges: readonly Exchange[]) => exchanges.filter((ex) => ex.speakerId !== null);
