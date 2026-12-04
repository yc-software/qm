const EVENTS_URL = "https://www.googleapis.com/calendar/v3/calendars/primary/events";
const UPCOMING_WITHIN_MS = 15 * 60_000;
const NOT_MEETINGS = new Set(["workingLocation", "outOfOffice", "focusTime"]);
const JOINABLE_AFTER_START_MS = 5 * 60_000;
const VIDEO_HOSTS = [
  "zoom.us",
  "meet.google.com",
  "teams.microsoft.com",
  "teams.live.com",
  "webex.com",
  "whereby.com",
  "around.co",
];

function videoLocation(location: string | undefined): boolean {
  const link = location?.trim();
  if (!link || !URL.canParse(link)) return false;
  const host = new URL(link).hostname;
  return VIDEO_HOSTS.some((video) => host === video || host.endsWith(`.${video}`));
}

export interface MeetingAttendee {
  email: string;
  name?: string;
  self?: boolean;
  response?: string;
  member?: string;
}

interface MeetingEvent {
  id?: string;
  title: string;
  start: number;
  end: number;
  description?: string;
  attendees: MeetingAttendee[];
  video?: boolean;
}

export interface UpcomingMeeting {
  id: string;
  title: string;
  start: number;
}

export type CalendarMatch =
  { calendar: "not_connected" } | { calendar: "none" } | { calendar: "found"; event: MeetingEvent };

interface GoogleEvent {
  id?: string;
  status?: string;
  location?: string;
  hangoutLink?: string;
  conferenceData?: unknown;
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
  const description = item.description?.trim();
  const video = Boolean(item.hangoutLink || item.conferenceData || videoLocation(item.location));
  return {
    ...(item.id ? { id: item.id } : {}),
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
    ...(video ? { video } : {}),
  };
}

const withOthers = (e: MeetingEvent) => e.attendees.some((a) => !a.self);

export function upcomingMeeting(events: readonly MeetingEvent[], at: number): UpcomingMeeting | null {
  const [next] = events
    .filter(
      (e) =>
        e.id &&
        (withOthers(e) || e.video) &&
        e.start > at - JOINABLE_AFTER_START_MS &&
        e.start <= at + UPCOMING_WITHIN_MS,
    )
    .sort((a, b) => a.start - b.start);
  return next ? { id: next.id!, title: next.title, start: next.start } : null;
}

async function calendarItems(
  token: string | null,
  from: number,
  until: number,
  fetchImpl: typeof fetch,
): Promise<GoogleEvent[] | null> {
  if (!token) return null;
  const url = new URL(EVENTS_URL);
  url.search = new URLSearchParams({
    singleEvents: "true",
    orderBy: "startTime",
    timeMin: new Date(from).toISOString(),
    timeMax: new Date(until).toISOString(),
  }).toString();
  const res = await fetchImpl(url, {
    headers: { authorization: `Bearer ${token}`, accept: "application/json" },
  });
  if (res.status === 401 || res.status === 403) return null;
  if (!res.ok) throw new Error(`Google Calendar answered ${res.status}: ${await res.text()}`);
  return ((await res.json()) as { items?: GoogleEvent[] }).items ?? [];
}

const LINK_ENDS = new Set([" ", "\n", "\t", '"', "'", "<", ">"]);

function linksIn(text = ""): string[] {
  return text
    .split("https://")
    .slice(1)
    .map((rest) => {
      const end = [...rest].findIndex((char) => LINK_ENDS.has(char));
      return `https://${end < 0 ? rest : rest.slice(0, end)}`;
    });
}

function joinLink(item: GoogleEvent): string | undefined {
  const entries = (item.conferenceData as { entryPoints?: { entryPointType?: string; uri?: string }[] } | undefined)
    ?.entryPoints;
  const links = [
    entries?.find((entry) => entry.entryPointType === "video")?.uri,
    item.hangoutLink,
    item.location,
    ...linksIn(item.description),
  ];
  return links.map((link) => link?.trim()).find((link) => link && videoLocation(link));
}

interface AgendaEvent {
  id: string;
  title: string;
  start: number;
  end: number;
  join?: string;
}

export type Agenda = { calendar: "not_connected" } | { calendar: "connected"; events: AgendaEvent[] };

export async function calendarAgenda(
  token: string | null,
  at: number,
  until: number,
  fetchImpl: typeof fetch = fetch,
): Promise<Agenda> {
  const items = await calendarItems(token, at, until, fetchImpl);
  if (!items) return { calendar: "not_connected" };
  const events = items.flatMap((item) => {
    const event = meetingEvent(item);
    const join = joinLink(item);
    if (!event?.id || event.end <= at || !(withOthers(event) || event.video || join)) return [];
    return [{ id: event.id, title: event.title, start: event.start, end: event.end, ...(join ? { join } : {}) }];
  });
  return { calendar: "connected", events };
}

export interface CalendarLookup {
  match: CalendarMatch;
  next: UpcomingMeeting | null;
}

export async function calendarLookup(
  token: string | null,
  at: number,
  fetchImpl: typeof fetch = fetch,
): Promise<CalendarLookup> {
  const items = await calendarItems(token, at - JOINABLE_AFTER_START_MS, at + UPCOMING_WITHIN_MS, fetchImpl);
  if (!items) return { match: { calendar: "not_connected" }, next: null };
  const events = items.map(meetingEvent).filter((e): e is MeetingEvent => e !== null);
  const rank = (e: MeetingEvent) => (withOthers(e) ? 0 : 2) + (e.start <= at ? 0 : 1);
  const [event] = events
    .filter((e) => e.end > at && e.start <= at + UPCOMING_WITHIN_MS)
    .sort((a, b) => rank(a) - rank(b) || Math.abs(a.start - at) - Math.abs(b.start - at));
  return { match: event ? { calendar: "found", event } : { calendar: "none" }, next: upcomingMeeting(events, at) };
}

export async function calendarEventAt(
  token: string | null,
  at: number,
  fetchImpl: typeof fetch = fetch,
): Promise<CalendarMatch> {
  return (await calendarLookup(token, at, fetchImpl)).match;
}
