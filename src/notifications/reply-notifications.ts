import { personKey, samePerson } from "../directory/person.ts";
import { afterPgCommit } from "../persistence/pg-pool.ts";
import { MAX_NOTIFY_PAYLOAD_BYTES } from "../persistence/postgres-notify-bus.ts";
import type { SessionStateBus, SessionStateEvent } from "../runs/session-state-bus.ts";
import type { Item } from "../sessions/items.ts";
import { plainMentions } from "../sessions/mention-text.ts";
import type { SessionStore } from "../sessions/session-store.ts";
import type { FeatureFlagStore } from "../feature-flags.ts";
import { scopeId } from "../types.ts";
import { reportFailure } from "../util/errors.ts";

export interface ReplyNotice {
  sessionId: string;
  title: string;
  body: string;
  seq?: number;
}

export interface AddressedReplyNotice {
  principalId: string;
  threadRef: string;
  notice: ReplyNotice;
  highSignal?: true;
}

export type SendNotices = (notices: readonly AddressedReplyNotice[]) => Promise<void>;

const LONG_WORK_MS = 30 * 60_000;
const SESSION_EVENT_ENVELOPE_BYTES = 1_024;
const REPLY_NOTICE_MAX_BYTES = MAX_NOTIFY_PAYLOAD_BYTES - SESSION_EVENT_ENVELOPE_BYTES;
const UNTITLED = "New reply";

const noticeBytes = (notice: ReplyNotice): number => Buffer.byteLength(JSON.stringify(notice), "utf8");

export function fitReplyNotice(notice: ReplyNotice, maxBytes = REPLY_NOTICE_MAX_BYTES): ReplyNotice {
  if (noticeBytes(notice) <= maxBytes) return notice;
  let room = maxBytes - noticeBytes({ ...notice, body: "…" });
  let body = "";
  for (const char of notice.body) {
    room -= Buffer.byteLength(JSON.stringify(char), "utf8") - 2;
    if (room < 0) break;
    body += char;
  }
  return { ...notice, body: `${body}…` };
}

export async function webNotificationsOn(
  deps: { featureFlags?: Pick<FeatureFlagStore, "enabled"> },
  person: string,
): Promise<boolean> {
  return (await deps.featureFlags?.enabled("web_notifications", scopeId("personal", person))) === true;
}

export function createNoticeSender(deps: {
  bus: SessionStateBus;
  desktop: () => Promise<readonly string[] | "everyone">;
  push?: SendNotices;
}): SendNotices {
  return async (notices) => {
    const desktop = await deps.desktop();
    for (const { principalId, threadRef, notice } of notices)
      if (desktop === "everyone" || desktop.some((id) => samePerson(id, principalId)))
        deps.bus.emit({
          threadRef,
          sessionId: notice.sessionId,
          participants: [principalId],
          state: "notify",
          notice: fitReplyNotice(notice),
          at: Date.now(),
        });
    await deps
      .push?.(notices)
      .catch((error: unknown) =>
        reportFailure("notifications: push notices", error, `session=${notices[0]?.notice.sessionId}`),
      );
  };
}

export function watchReplyNotices(deps: {
  bus: SessionStateBus;
  sessions: Pick<SessionStore, "claimReplyNotifications">;
  send: SendNotices;
}): () => void {
  const notify = async (event: SessionStateEvent): Promise<void> => {
    if ((event.state !== "idle" && event.state !== "awaiting_approval") || !event.sessionId) return;
    const sessionId = event.sessionId;
    const claims = await deps.sessions.claimReplyNotifications(sessionId, event.state === "idle" ? LONG_WORK_MS : 0);
    if (!claims.length) return;
    await deps.send(
      claims.map((claim) => ({
        principalId: claim.principalId,
        threadRef: event.threadRef,
        notice: { sessionId, title: claim.title?.trim() || UNTITLED, body: plainMentions(claim.text).trim() },
        ...(event.state === "awaiting_approval" ? { highSignal: true as const } : {}),
      })),
    );
  };
  return deps.bus.subscribe((event) =>
    notify(event).catch((error: unknown) =>
      reportFailure("notifications: claim reply notices", error, `session=${event.sessionId ?? event.threadRef}`),
    ),
  );
}

async function notifyMentions(
  deps: { sessions: Pick<SessionStore, "get" | "participantsOf">; send: SendNotices },
  sessionId: string,
  items: readonly Pick<Item, "seq" | "text" | "author" | "body">[],
): Promise<void> {
  const [session, participants] = await Promise.all([
    deps.sessions.get(sessionId),
    deps.sessions.participantsOf(sessionId),
  ]);
  if (!session || session.parentSessionId) return;
  const chat = session.title?.trim();
  await deps.send(
    items.flatMap((item) => {
      const mentioned = Array.isArray(item.body.mentions) ? item.body.mentions : [];
      const sender = typeof item.body.name === "string" ? item.body.name : (item.author?.split("@")[0] ?? "Someone");
      const notice = {
        sessionId,
        title: chat ? `${sender} in ${chat}` : sender,
        body: plainMentions(item.text ?? "").trim(),
        seq: item.seq,
      };
      return participants
        .filter((principalId) => mentioned.includes(personKey(principalId)))
        .map((principalId) => ({ principalId, threadRef: session.threadRef, notice, highSignal: true as const }));
    }),
  );
}

export function withMentionNotices(sessions: SessionStore, send: SendNotices): SessionStore {
  return {
    ...sessions,
    async appendMany(writer, items) {
      const appended = await sessions.appendMany(writer, items);
      const mentioning = appended.filter((item) => Array.isArray(item.body.mentions));
      if (mentioning.length)
        afterPgCommit(
          () =>
            void notifyMentions({ sessions, send }, writer.sessionId, mentioning).catch((error: unknown) =>
              reportFailure("notifications: mention", error, `session=${writer.sessionId}`),
            ),
        );
      return appended;
    },
  };
}
