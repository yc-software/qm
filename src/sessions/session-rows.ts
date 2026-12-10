import type { ScopeId, Session, SessionType } from "../types.ts";
import type { SessionOrigin } from "./session-store.ts";
import { isWebThread } from "./session-store.ts";
import { UNLISTED_SESSION_SURFACES } from "../../plugins/chassis/src/session-surfaces.ts";
import { readMessageSource } from "../../plugins/chassis/src/client-surface.ts";

const MEETING_ID =
  "(SELECT m.id FROM meetings m WHERE m.tenant_id = s.tenant_id AND m.session_id = s.id) AS meeting_id";
export const LIST_COLUMNS = `s.id, s.type, s.scope_id, s.thread_ref, s.surface, s.created_at, s.title, s.channel_name,
  s.forked_from_session_id, s.forked_from_title, s.fork_boundary_seq, s.parent_session_id, s.origin, s.side_chat, s.persona_id, s.fire_and_forget,
  ${MEETING_ID}`;
export const PARTICIPANT_SESSION_COLUMNS = `s.*, ${MEETING_ID}`;
const UNLISTED_SURFACES = `(${[...UNLISTED_SESSION_SURFACES].map((s) => `'${s}'`).join(", ")})`;
export const NOT_AUTOMATION_SURFACE = (s: string): string =>
  `(${s}.surface IS NULL OR ${s}.surface NOT IN ${UNLISTED_SURFACES})`;
export const OWN_CHAT = (s: string): string =>
  `${s}.parent_session_id IS NULL AND NOT ${s}.ephemeral AND ${NOT_AUTOMATION_SURFACE(s)}`;
export const USER_ACTIVITY = "COALESCE(s.last_user_activity, s.created_at)";
export const BOT_VISIBLE = (botActor: boolean | undefined): string => (botActor === true ? " AND s.bot_work" : "");
const PRIVATE_ROOM_SURFACES = ["web", "swarm"] as const;
const PRIVATE_ROOM_SURFACE_SET: ReadonlySet<string> = new Set(PRIVATE_ROOM_SURFACES);
export const SUBAGENT_THREAD_PREFIX = "agent:main:subagent:";
export const NOT_SUBAGENT_THREAD_SQL = (s: string): string => `${s}.thread_ref NOT LIKE '${SUBAGENT_THREAD_PREFIX}%'`;
export const SHARED_ROOM_SESSION_SQL = (s: string): string =>
  `(${s}.thread_ref NOT LIKE 'web:%' AND ${NOT_SUBAGENT_THREAD_SQL(s)} AND (${s}.surface IS NULL OR ${s}.surface NOT IN (${PRIVATE_ROOM_SURFACES.map((v) => `'${v}'`).join(", ")})))`;
export function isSharedRoomSession(session: Pick<Session, "threadRef" | "surface">): boolean {
  return (
    !session.threadRef.startsWith("web:") &&
    !session.threadRef.startsWith(SUBAGENT_THREAD_PREFIX) &&
    (session.surface === undefined || !PRIVATE_ROOM_SURFACE_SET.has(session.surface))
  );
}

export function sessionVisibleTo(viewer: { botActor?: boolean }, session: Pick<Session, "botWork">): boolean {
  return viewer.botActor !== true || session.botWork === true;
}

export function rowToSession(r: Record<string, unknown>): Session {
  const firstUserSource = readMessageSource(r.first_user_source);
  return {
    id: r.id as string,
    type: r.type as SessionType,
    scopeId: r.scope_id as ScopeId,
    threadRef: r.thread_ref as string,
    ...(r.surface != null ? { surface: r.surface as string } : {}),
    ...(firstUserSource ? { firstUserSource } : {}),
    createdAt: Number(r.created_at),
    ...(r.title != null ? { title: r.title as string } : {}),
    ...(r.channel_name != null ? { channelName: r.channel_name as string } : {}),
    ...(r.side_chat ? { sideChat: r.side_chat as Session["sideChat"] } : {}),
    ...(r.forked_from_session_id != null && r.fork_boundary_seq != null
      ? {
          forkedFrom: {
            sessionId: r.forked_from_session_id as string,
            ...(r.forked_from_title != null ? { title: r.forked_from_title as string } : {}),
          },
          forkBoundarySeq: Number(r.fork_boundary_seq),
        }
      : {}),
    ...(r.parent_session_id != null ? { parentSessionId: r.parent_session_id as string } : {}),
    ...(r.origin != null ? { origin: r.origin as SessionOrigin } : {}),
    ...(r.spawn_meta != null ? { spawnMeta: JSON.parse(r.spawn_meta as string) as Session["spawnMeta"] } : {}),
    ...(r.bot_work === true ? { botWork: true as const } : {}),
    ...(r.ephemeral === true ? { ephemeral: true as const } : {}),
    ...(r.fire_and_forget === true ? { fireAndForget: true as const } : {}),
    ...((r.slack_binding as { author?: unknown } | null)?.author
      ? { surfaceBinding: r.slack_binding as Session["surfaceBinding"] }
      : {}),
    ...(r.runtime != null ? { runtime: r.runtime as Session["runtime"] } : {}),
    ...(r.persona_id != null ? { personaId: r.persona_id as string } : {}),
    ...(r.meeting_id != null ? { meetingId: r.meeting_id as string } : {}),
  };
}

export function rowToParticipantSession(r: Record<string, unknown>): Session {
  const s = rowToSession(r);
  if (r.p_title != null) s.title = r.p_title as string;
  if (r.p_archived) s.archived = true;
  if (r.p_pinned) s.pinned = true;
  if (r.p_color != null) s.color = r.p_color as string;
  if (r.agent_last_reply != null && Number(r.agent_last_reply) > Number(r.p_read_at ?? 0) && isWebThread(s.threadRef))
    s.unread = true;
  if (Number(r.p_mentions ?? 0) > 0) {
    s.mentions = Number(r.p_mentions);
    s.unread = true;
  }
  if (r.user_last_activity != null) s.lastActivityAt = Number(r.user_last_activity);
  if (r.has_entries != null) s.hasEntries = Boolean(r.has_entries);
  return s;
}
