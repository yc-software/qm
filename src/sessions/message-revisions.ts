import type { SessionStore, SessionWriter } from "./session-store.ts";
import { hasRunningRun, type RunStore } from "../runs/run-store.ts";
import { parseSlackThreadRef, slackThreadRefCandidates } from "../slack/message-gating.ts";
import type { IngestEvent, SurfaceCache } from "../surface-cache/types.ts";
import { isoFromTs, speakerAttrs, xmlAttrEscape, xmlEscape } from "../util/message-tag.ts";
import { sleep } from "../util/async.ts";
import { isAgentReply, isHidden, isUserItem, type Item, messageTs } from "./items.ts";

export interface MessageRevisionPayload {
  action: "edited" | "deleted";
  ts?: string;
  targetSeq?: number;
  replaces?: number;
  text?: string;
  name?: string;
  sourceRole?: "agent";
  sideChatId?: string;
  speakerId?: string;
}

export interface MessageVersion {
  seq: number;
  text: string;
  at: number;
}

interface MessageRevisionSource {
  self?: boolean;
  ts: string;
  deleted?: boolean;
  text?: string;
}

export type RevisionSessions = Pick<SessionStore, "append" | "sessionsByThreadRefs" | "getItems">;

export type RevisionRuns = Pick<RunStore, "inFlightForThread">;

interface RevisionSession {
  id: string;
}

export function messageRevision(
  e: Pick<Item, "kind" | "body"> & Partial<Pick<Item, "text" | "targetSeq">>,
): MessageRevisionPayload | null {
  if (e.kind !== "Retraction") return null;
  const p = e.body;
  if (p.action !== "edited" && p.action !== "deleted") return null;
  const targetSeq = e.targetSeq ?? null;
  if (targetSeq === null && (typeof p.ts !== "string" || !p.ts)) return null;
  return {
    ...(p as unknown as MessageRevisionPayload),
    ...(e.text ? { text: e.text } : {}),
    ...(targetSeq !== null ? { targetSeq } : {}),
  };
}

function messageVersions(original: Item, edits: readonly Item[]): MessageVersion[] {
  const versions = [{ seq: original.seq, text: original.text ?? "", at: original.createdAt }];
  for (const e of edits) {
    const revision = messageRevision(e);
    if (revision?.action === "edited" && revision.targetSeq === original.seq && revision.text)
      versions.push({ seq: e.seq, text: revision.text, at: e.createdAt });
  }
  return versions;
}

export async function currentVersions(
  sessions: Pick<SessionStore, "getItems">,
  sessionId: string,
  originals: readonly Item[],
): Promise<Map<number, MessageVersion>> {
  const edits = await sessions.getItems(sessionId, { targetSeqs: originals.map((original) => original.seq) });
  return new Map(originals.map((original) => [original.seq, messageVersions(original, edits).at(-1)!]));
}

export async function appendCopies(
  sessions: Pick<SessionStore, "appendMany">,
  writer: SessionWriter,
  items: readonly Item[],
): Promise<Item[]> {
  const copied: Item[] = [];
  const seqs = new Map<number, number>();
  let batch: Item[] = [];
  const flush = async () => {
    const stored = await sessions.appendMany(
      writer,
      batch.map(({ sessionId: _sessionId, seq: _seq, createdAt: _createdAt, ...item }) => ({
        ...item,
        targetSeq: item.targetSeq === null ? null : seqs.get(item.targetSeq)!,
      })),
    );
    batch.forEach((item, index) => seqs.set(item.seq, stored[index]!.seq));
    copied.push(...stored);
    batch = [];
  };
  for (const item of items) {
    if (item.targetSeq !== null && !seqs.has(item.targetSeq)) {
      await flush();
      if (!seqs.has(item.targetSeq)) continue;
    }
    batch.push(item);
  }
  await flush();
  return copied;
}

export function renderMessageRevision(p: MessageRevisionPayload): string {
  const speaker = speakerAttrs(p.name, p.sourceRole);
  const attrs = [
    ...(p.ts ? [`id="${xmlAttrEscape(p.ts)}"`] : []),
    ...(p.targetSeq !== undefined ? [`seq="${p.targetSeq}"`] : []),
    ...(p.sourceRole ? [`from="${p.sourceRole}"`] : []),
    ...(speaker.author ? [`author="${xmlAttrEscape(speaker.author)}"`] : []),
    ...(speaker.via ? [`via="${xmlAttrEscape(speaker.via)}"`] : []),
    ...(isoFromTs(p.ts) ? [`sent-at="${isoFromTs(p.ts)}"`] : []),
    ...(p.sideChatId ? [`side-chat="${xmlAttrEscape(p.sideChatId)}"`] : []),
  ].join(" ");
  return p.action === "deleted"
    ? `<message-deleted ${attrs}>the author deleted this message</message-deleted>`
    : `<message-edited ${attrs}>${xmlEscape(p.text ?? "")}</message-edited>`;
}

function isRevisionEvent(e: IngestEvent): boolean {
  return Boolean(e.ts) && (e.deleted === true || e.editedAt !== undefined);
}

export function hasRevisionEvents(events: readonly IngestEvent[]): boolean {
  return events.some(isRevisionEvent);
}

interface OriginalMessage {
  text: string;
  name?: string;
  sourceRole?: "agent";
}

function findOriginal(items: readonly Item[], ts: string): OriginalMessage | null {
  let found: OriginalMessage | null = null;
  for (const e of items) {
    if (!isUserItem(e) || messageTs(e) !== ts) continue;
    if (isHidden(e)) return null;
    const { name, sourceRole } = e.body;
    found = {
      text: e.text ?? "",
      ...(sourceRole === "agent" ? { sourceRole: "agent" as const } : {}),
      ...(typeof name === "string" && name.trim() ? { name: name.trim() } : {}),
    };
  }
  return found;
}

function revisionToRecord(entries: readonly Item[], source: MessageRevisionSource): MessageRevisionPayload | null {
  const original = findOriginal(entries, source.ts);
  if (!original || (source.self && original.sourceRole !== "agent")) return null;
  let last: MessageRevisionPayload | null = null;
  for (const e of entries) {
    const r = messageRevision(e);
    if (r && r.ts === source.ts) last = r;
  }
  const named = {
    ...(original.name ? { name: original.name } : {}),
    ...(original.sourceRole ? { sourceRole: original.sourceRole } : {}),
  };
  if (source.deleted) {
    if (last?.action === "deleted") return null;
    return { action: "deleted", ts: source.ts, ...named };
  }
  const text = String(source.text ?? "");
  const effective = last?.action === "deleted" ? null : (last?.text ?? original.text);
  if (!text.trim() || text === effective) return null;
  return { action: "edited", ts: source.ts, text, ...named };
}

async function recordRevision(
  sessions: Pick<SessionStore, "append">,
  writer: SessionWriter,
  items: readonly Item[],
  source: MessageRevisionSource,
): Promise<boolean> {
  const revision = revisionToRecord(items, source);
  if (!revision) return false;
  const { text, ...body } = revision;
  await sessions.append(writer, { kind: "Retraction", ...(text ? { text } : {}), body: { ...body } });
  return true;
}

export interface IdleRetry {
  attempts: number;
  retryMs: number;
}

const DEFAULT_IDLE_RETRY: IdleRetry = { attempts: 4, retryMs: 3_000 };

async function recordWhenIdle(
  sessions: RevisionSessions,
  runs: RevisionRuns,
  session: RevisionSession & { threadRef: string },
  source: MessageRevisionSource,
  retry: IdleRetry,
): Promise<void> {
  if (!revisionToRecord(await sessions.getItems(session.id), source)) return;
  for (let attempt = 0; attempt < retry.attempts; attempt++) {
    if (attempt > 0) await sleep(retry.retryMs, { unref: true });
    if (await hasRunningRun(runs, session.threadRef)) continue;
    await recordRevision(sessions, { sessionId: session.id }, await sessions.getItems(session.id), source);
    return;
  }
}

export async function recordMessageRevisions(
  sessions: RevisionSessions,
  runs: RevisionRuns,
  events: readonly IngestEvent[],
  retry: IdleRetry = DEFAULT_IDLE_RETRY,
): Promise<void> {
  for (const event of events.filter(isRevisionEvent)) {
    const refs = await sessions.sessionsByThreadRefs(
      slackThreadRefCandidates(event.container, event.ts, event.sub ?? undefined),
    );
    for (const ref of refs) await recordWhenIdle(sessions, runs, ref, event, retry);
  }
}

const ANCHOR_WALK_BACK = 8;

export async function revisionAnchorAt(
  sessions: Pick<SessionStore, "latestItemSeq" | "getItem">,
  sessionId: string,
): Promise<number | undefined> {
  let seq = await sessions.latestItemSeq(sessionId);
  for (let steps = 0; seq >= 0 && steps < ANCHOR_WALK_BACK; steps++, seq--) {
    const item = await sessions.getItem(sessionId, seq);
    if (!item) return undefined;
    if (isUserItem(item) || isAgentReply(item)) return item.createdAt;
  }
  return undefined;
}

export function slackTsToMs(ts: string | undefined): number | undefined {
  const seconds = Number(ts);
  return Number.isFinite(seconds) && seconds > 0 ? Math.floor(seconds * 1000) : undefined;
}

export async function reconcileMessageRevisions(opts: {
  sessions: Pick<SessionStore, "append" | "getItems">;
  surfaceCache: Pick<SurfaceCache, "revisedSince">;
  writer: SessionWriter;
  session: RevisionSession & { threadRef: string };
  anchorAt: number | undefined;
  fallbackSince: number;
  triggerTs?: string;
}): Promise<number> {
  const ref = parseSlackThreadRef(opts.session.threadRef);
  if (!ref) return 0;
  const since = Math.max(1, Math.min(opts.anchorAt ?? opts.fallbackSince, slackTsToMs(opts.triggerTs) ?? Infinity));
  const revised = await opts.surfaceCache.revisedSince(ref.container, since, ref.root ? { thread: ref.root } : {});
  if (!revised.length) return 0;
  const items = await opts.sessions.getItems(opts.session.id);
  let recorded = 0;
  for (const row of revised) {
    if (await recordRevision(opts.sessions, opts.writer, items, row)) recorded++;
  }
  return recorded;
}
