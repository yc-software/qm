import { dateStr } from "../memory/facts.ts";
import { isHidden, isOverheard, isShownReply, isUserItem, typedBy, type Item } from "../sessions/items.ts";
import { messageRevision } from "../sessions/message-revisions.ts";
import type { SessionStore } from "../sessions/session-store.ts";
import { scopeId } from "../types.ts";
import { botPageRole } from "./bot-memory.ts";
import type { PersonaService } from "./persona-service.ts";

export interface Exchange {
  seq: number;
  at: number;
  speakerId: string | null;
  speaker: string;
  text: string;
}

export interface ExchangeDeps {
  sessions: Pick<SessionStore, "getMany" | "getItems">;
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
  roles: Map<string, Promise<boolean>>,
): Promise<Exchange[]> {
  const editor = (speakerId: string) => {
    const key = JSON.stringify([session.scopeId, speakerId]);
    let held = roles.get(key);
    if (!held) {
      held = botPageRole(deps.personas, speakerId, personaId, session.scopeId).then(
        (role) => role === "owner" || role === "write",
      );
      roles.set(key, held);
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
        text: item.text!,
      });
  }
  return kept;
}

export async function botSessions(sessions: ExchangeDeps["sessions"], ids: string[]) {
  const rows = await sessions.getMany({ ids, threadRefs: [] });
  return new Map(rows.filter((s) => !s.ephemeral && !s.parentSessionId).map((s) => [s.id, s]));
}

export async function exchangeWindow(
  deps: ExchangeDeps,
  personaId: string,
  session: BotSession,
  sinceSeq: number,
  roles = new Map<string, Promise<boolean>>(),
): Promise<Exchange[][]> {
  const taken = await deps.sessions.getItems(session.id, { sinceSeq, messagesOnly: "chat" });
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
  const turns: Exchange[][] = [];
  for (const ex of await conversation(deps, personaId, session, live, deleted, roles)) {
    if (ex.speakerId !== null) turns.push([ex]);
    else turns.at(-1)?.push(ex);
  }
  return turns;
}

const minuteStr = (at: number) => `${dateStr(at)} ${new Date(at).toISOString().slice(11, 16)} UTC`;

function line(ex: Exchange): string {
  const who = ex.speakerId === null ? ex.speaker : `#${ex.seq} ${ex.speaker}`;
  return `[${who}, ${minuteStr(ex.at)}] ${ex.text}`;
}

export const renderExchanges = (exchanges: readonly Exchange[]) => exchanges.map(line).join("\n\n");
