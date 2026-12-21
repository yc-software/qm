const minute = 60_000;
const countdownWithin = 60 * minute;
const titleChars = 24;

const parts = (at, timeZone) =>
  Object.fromEntries(
    new Intl.DateTimeFormat("en-US", { hour: "numeric", minute: "2-digit", hour12: true, timeZone })
      .formatToParts(at)
      .map(({ type, value }) => [type, value]),
  );

export function clock(at, timeZone, meridiem = true) {
  const { hour, minute: minutes, dayPeriod } = parts(at, timeZone);
  return `${hour}${minutes === "00" ? "" : `:${minutes}`}${meridiem ? dayPeriod.toLowerCase() : ""}`;
}

function timeRange(start, end, timeZone) {
  const same = parts(start, timeZone).dayPeriod === parts(end, timeZone).dayPeriod;
  return `${clock(start, timeZone, !same)} – ${clock(end, timeZone)}`;
}

const dayKey = (at, timeZone) => new Intl.DateTimeFormat("en-CA", { timeZone }).format(at);

export function dayLabel(at, now, timeZone) {
  const day = dayKey(at, timeZone);
  if (day === dayKey(now, timeZone)) return "Today";
  if (day === dayKey(now + 86_400_000, timeZone)) return "Tomorrow";
  return new Intl.DateTimeFormat("en-US", { weekday: "short", month: "short", day: "numeric", timeZone }).format(at);
}

const short = (title) => (title.length > titleChars ? `${title.slice(0, titleChars - 1).trimEnd()}…` : title);

function span(ms) {
  const minutes = Math.max(1, Math.round(ms / minute));
  if (minutes < 60) return `${minutes}m`;
  const rest = minutes % 60;
  return rest ? `${Math.floor(minutes / 60)}h ${rest}m` : `${minutes / 60}h`;
}

function elapsed(ms) {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

export function trayTitle({ events = [], recording, now, timeZone }) {
  if (recording) return `Recording · ${elapsed(now - recording.startedAt)}`;
  const upcoming = events.filter((event) => event.end > now).sort((a, b) => a.start - b.start);
  const current = upcoming.find((event) => event.start <= now);
  if (current) return `${short(current.title)} · ${span(current.end - now)} left`;
  const [next] = upcoming;
  if (!next) return "";
  if (next.start - now < minute) return `${short(next.title)} now`;
  if (next.start - now <= countdownWithin) return `${short(next.title)} in ${span(next.start - now)}`;
  return `Free until ${clock(next.start, timeZone)}`;
}

export function agendaDays(events, now, timeZone) {
  const days = [];
  const shown = new Set(["Today", "Tomorrow"]);
  for (const event of [...events].filter((e) => e.end > now).sort((a, b) => a.start - b.start)) {
    const label = dayLabel(Math.max(event.start, now), now, timeZone);
    if (!shown.has(label)) continue;
    if (days.at(-1)?.label !== label) days.push({ label, events: [] });
    days.at(-1).events.push({ ...event, when: timeRange(event.start, event.end, timeZone) });
  }
  return days;
}

const activity = (session) => session.lastActivityAt ?? session.createdAt;

export const pastMeetings = ({ pinned = [], sessions = [] }, limit) =>
  [...pinned, ...sessions]
    .filter((session) => session.meetingId && !session.archived)
    .sort((a, b) => activity(b) - activity(a))
    .slice(0, limit);
