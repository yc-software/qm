const EVENTS_URL = "https://www.googleapis.com/calendar/v3/calendars/primary/events";
const SOON_MS = 15 * 60_000;
const TIMEOUT_MS = 5_000;
const DESCRIPTION_CHARS = 2_000;
const NOT_MEETINGS = new Set(["workingLocation", "outOfOffice", "focusTime"]);

export interface MeetingAttendee {
  email: string;
  name?: string;
  self?: boolean;
  response?: string;
  member?: string;
}

interface MeetingEvent {
  title: string;
  start: number;
  end: number;
  description?: string;
  attendees: MeetingAttendee[];
}

export type CalendarMatch =
  { calendar: "not_connected" } | { calendar: "none" } | { calendar: "found"; event: MeetingEvent };

interface GoogleEvent {
  status?: string;
  summary?: string;
  description?: string;
  eventType?: string;
  start?: { dateTime?: string };
  end?: { dateTime?: string };
  attendees?: { email?: string; displayName?: string; self?: boolean; resource?: boolean; responseStatus?: string }[];
}

function meetingEvent(item: GoogleEvent): MeetingEvent | null {
  const start = Date.parse(item.start?.dateTime ?? "");
  const end = Date.parse(item.end?.dateTime ?? "");
  if (item.status === "cancelled" || NOT_MEETINGS.has(item.eventType ?? "") || !start || !end) return null;
  const people = (item.attendees ?? []).filter((a) => a.email && !a.resource);
  if (people.some((a) => a.self && a.responseStatus === "declined")) return null;
  const description = item.description?.trim().slice(0, DESCRIPTION_CHARS);
  return {
    title: item.summary?.trim() || "Untitled event",
    start,
    end,
    ...(description ? { description } : {}),
    attendees: people.map((a) => ({
      email: a.email!.toLowerCase(),
      ...(a.displayName?.trim() ? { name: a.displayName.trim() } : {}),
      ...(a.self ? { self: true } : {}),
      ...(a.responseStatus ? { response: a.responseStatus } : {}),
    })),
  };
}

export async function calendarEventAt(
  token: string | null,
  at: number,
  fetchImpl: typeof fetch = fetch,
): Promise<CalendarMatch> {
  if (!token) return { calendar: "not_connected" };
  const url = new URL(EVENTS_URL);
  url.search = new URLSearchParams({
    singleEvents: "true",
    orderBy: "startTime",
    timeMin: new Date(at).toISOString(),
    timeMax: new Date(at + SOON_MS).toISOString(),
    maxResults: "50",
  }).toString();
  const res = await fetchImpl(url, {
    headers: { authorization: `Bearer ${token}`, accept: "application/json" },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (res.status === 401 || res.status === 403) return { calendar: "not_connected" };
  if (!res.ok) throw new Error(`Google Calendar answered ${res.status}: ${(await res.text()).slice(0, 200)}`);
  const { items = [] } = (await res.json()) as { items?: GoogleEvent[] };
  const rank = (e: MeetingEvent) => (e.attendees.some((a) => !a.self) ? 0 : 2) + (e.start <= at ? 0 : 1);
  const [event] = items
    .map(meetingEvent)
    .filter((e): e is MeetingEvent => e !== null && e.end > at && e.start <= at + SOON_MS)
    .sort((a, b) => rank(a) - rank(b) || Math.abs(a.start - at) - Math.abs(b.start - at));
  return event ? { calendar: "found", event } : { calendar: "none" };
}
