import type { CalendarMatch } from "../api/meeting-calendar.ts";
import { rosterIds } from "../directory/person.ts";
import { likeContains } from "../persistence/like.ts";
import type { PgPool } from "../persistence/pg-pool.ts";
import type { Tenant } from "../tenants/context.ts";
import { jsonbStringify } from "../util/text.ts";
import type { SessionStore } from "./session-store.ts";

export interface Meeting {
  id: string;
  sessionId: string;
  threadRef: string;
  owner: string;
  app?: string;
  timezone: string;
  startedAt: number;
  lastSeenAt: number;
  endedAt?: number;
  calendar: CalendarMatch;
  startRunId?: string;
  stopRunId?: string;
  notes: Record<string, string>;
  checkInSlot: number;
  sharedAt?: number;
}

export interface HeardLine {
  seq: number;
  externalId: string | null;
  body: { speakerId?: string };
  text: string;
}

export interface MeetingSearch {
  query?: string;
  from?: number;
  to?: number;
  limit: number;
}

export interface FoundMeeting {
  meeting: Meeting;
  matchCount: number;
  matches: HeardLine[];
}

const MATCHES_PER_MEETING = 5;
const OVERHEARD = "i.kind = 'UserMessage' AND i.body->>'overheard' = 'true'";

export type NewMeeting = Pick<
  Meeting,
  "id" | "sessionId" | "owner" | "app" | "timezone" | "startedAt" | "lastSeenAt" | "calendar"
>;

const MEETING_COLUMNS = `m.id, m.session_id, s.thread_ref, m.owner, m.app, m.timezone, m.started_at, m.last_seen_at,
  m.ended_at, m.calendar, m.start_run_id, m.stop_run_id, m.notes, m.check_in_slot, m.shared_at`;
const FROM_MEETINGS =
  "FROM meetings m JOIN sessions s ON s.tenant_id = m.tenant_id AND s.id = m.session_id WHERE m.tenant_id = $1";

function rowToMeeting(r: Record<string, unknown>): Meeting {
  return {
    id: r.id as string,
    sessionId: r.session_id as string,
    threadRef: r.thread_ref as string,
    owner: r.owner as string,
    ...(r.app != null ? { app: r.app as string } : {}),
    timezone: r.timezone as string,
    startedAt: Number(r.started_at),
    lastSeenAt: Number(r.last_seen_at),
    ...(r.ended_at != null ? { endedAt: Number(r.ended_at) } : {}),
    calendar: r.calendar as CalendarMatch,
    ...(r.start_run_id != null ? { startRunId: r.start_run_id as string } : {}),
    ...(r.stop_run_id != null ? { stopRunId: r.stop_run_id as string } : {}),
    notes: r.notes as Record<string, string>,
    checkInSlot: Number(r.check_in_slot),
    ...(r.shared_at != null ? { sharedAt: Number(r.shared_at) } : {}),
  };
}

export function createSessionMeetings(
  db: PgPool,
): Pick<
  SessionStore,
  | "openMeeting"
  | "addMeetingAttendees"
  | "getMeeting"
  | "meetingRan"
  | "meetingSeen"
  | "claimCheckIn"
  | "endMeeting"
  | "saveMeetingNotes"
  | "searchMeetings"
> {
  const getMeeting = async (tenant: Tenant, id: string): Promise<Meeting | null> => {
    const rows = await db
      .forTenant(tenant)
      .q(`SELECT ${MEETING_COLUMNS} ${FROM_MEETINGS} AND m.id = $2`, [tenant.id, id]);
    return rows[0] ? rowToMeeting(rows[0]) : null;
  };
  return {
    async addMeetingAttendees(tenant, sessionId, principalIds) {
      if (!principalIds.length) return;
      await db.forTenant(tenant).q(
        `WITH shared AS (
           UPDATE meetings SET shared_at = COALESCE(shared_at, $4)
           WHERE tenant_id = $1 AND session_id = $2 RETURNING tenant_id, session_id
         )
         INSERT INTO participants(tenant_id, session_id, principal_id)
         SELECT shared.tenant_id, shared.session_id, candidates.principal_id
         FROM shared CROSS JOIN unnest($3::text[]) AS candidates(principal_id)
         ON CONFLICT (tenant_id, session_id, principal_id) DO NOTHING`,
        [tenant.id, sessionId, [...new Set(principalIds)], Date.now()],
      );
    },
    async openMeeting(tenant, meeting) {
      await db.forTenant(tenant).q(
        `INSERT INTO meetings(tenant_id, id, session_id, owner, app, timezone, started_at, last_seen_at, calendar)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb) ON CONFLICT (tenant_id, id) DO NOTHING`,
        [
          tenant.id,
          meeting.id,
          meeting.sessionId,
          meeting.owner,
          meeting.app ?? null,
          meeting.timezone,
          meeting.startedAt,
          meeting.lastSeenAt,
          jsonbStringify(meeting.calendar),
        ],
      );
      return (await getMeeting(tenant, meeting.id))!;
    },

    getMeeting,

    async searchMeetings(tenant, person, search) {
      const pattern = search.query?.trim() ? likeContains(search.query.trim()) : null;
      const q = db.forTenant(tenant).q;
      const rows = await q(
        `SELECT ${MEETING_COLUMNS} ${FROM_MEETINGS}
           AND (m.owner = ANY($2::text[]) OR EXISTS (
             SELECT 1 FROM participants p
              WHERE p.tenant_id = m.tenant_id AND p.session_id = m.session_id AND p.principal_id = ANY($2::text[])))
           AND ($3::bigint IS NULL OR m.started_at >= $3)
           AND ($4::bigint IS NULL OR m.started_at < $4)
           AND ($5::text IS NULL
             OR m.calendar->'event'->>'title' ILIKE $5
             OR EXISTS (
               SELECT 1 FROM jsonb_array_elements(COALESCE(m.calendar->'event'->'attendees', '[]'::jsonb)) a
                WHERE a->>'name' ILIKE $5 OR a->>'email' ILIKE $5)
             OR EXISTS (
               SELECT 1 FROM items i
                WHERE i.tenant_id = m.tenant_id AND i.session_id = m.session_id AND ${OVERHEARD} AND i.text ILIKE $5))
         ORDER BY m.started_at DESC, m.id LIMIT $6`,
        [tenant.id, rosterIds(person), search.from ?? null, search.to ?? null, pattern, search.limit],
      );
      const meetings = rows.map(rowToMeeting);
      const lines = new Map<string, { count: number; matches: HeardLine[] }>();
      if (pattern && meetings.length) {
        const heard = await q(
          `SELECT session_id, seq, external_id, body->>'speakerId' AS speaker_id, text, total FROM (
             SELECT i.session_id, i.seq, i.external_id, i.body, i.text,
                    row_number() OVER (PARTITION BY i.session_id ORDER BY i.seq) AS n,
                    count(*) OVER (PARTITION BY i.session_id) AS total
               FROM items i
              WHERE i.tenant_id = $1 AND i.session_id = ANY($2::text[]) AND ${OVERHEARD} AND i.text ILIKE $3
           ) hits WHERE n <= $4 ORDER BY session_id, seq`,
          [tenant.id, meetings.map((m) => m.sessionId), pattern, MATCHES_PER_MEETING],
        );
        for (const r of heard) {
          const id = r.session_id as string;
          const entry = lines.get(id) ?? { count: Number(r.total), matches: [] };
          entry.matches.push({
            seq: Number(r.seq),
            externalId: (r.external_id as string | null) ?? null,
            body: r.speaker_id != null ? { speakerId: r.speaker_id as string } : {},
            text: (r.text as string | null) ?? "",
          });
          lines.set(id, entry);
        }
      }
      return meetings.map((meeting) => ({
        meeting,
        matchCount: lines.get(meeting.sessionId)?.count ?? 0,
        matches: lines.get(meeting.sessionId)?.matches ?? [],
      }));
    },

    async meetingRan(tenant, id, step, runId) {
      const column = step === "start" ? "start_run_id" : "stop_run_id";
      await db
        .forTenant(tenant)
        .q(`UPDATE meetings SET ${column} = COALESCE(${column}, $3) WHERE tenant_id = $1 AND id = $2`, [
          tenant.id,
          id,
          runId,
        ]);
    },

    async meetingSeen(tenant, id, at) {
      const rows = await db
        .forTenant(tenant)
        .q(
          "UPDATE meetings SET last_seen_at = GREATEST(last_seen_at, $3) WHERE tenant_id = $1 AND id = $2 AND ended_at IS NULL RETURNING id",
          [tenant.id, id, at],
        );
      return rows.length > 0;
    },

    async claimCheckIn(tenant, id, slot) {
      const rows = await db
        .forTenant(tenant)
        .q(
          "UPDATE meetings SET check_in_slot = $3 WHERE tenant_id = $1 AND id = $2 AND ended_at IS NULL AND check_in_slot < $3 RETURNING id",
          [tenant.id, id, slot],
        );
      return rows.length > 0;
    },

    async endMeeting(tenant, id, endedAt) {
      const rows = await db
        .forTenant(tenant)
        .q(
          "UPDATE meetings SET ended_at = COALESCE(ended_at, $3) WHERE tenant_id = $1 AND id = $2 RETURNING ended_at",
          [tenant.id, id, endedAt],
        );
      return Number(rows[0]?.ended_at ?? endedAt);
    },

    async saveMeetingNotes(tenant, id, person, notes) {
      await db.forTenant(tenant).q(
        `UPDATE meetings
            SET notes = CASE WHEN $4::text = '' THEN notes - $3::text ELSE notes || jsonb_build_object($3::text, $4::text) END
          WHERE tenant_id = $1 AND id = $2`,
        [tenant.id, id, person, notes],
      );
    },
  };
}
