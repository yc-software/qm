import { Menu, Tray, nativeImage, powerMonitor, shell } from "electron";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { agendaDays, clock, dayLabel, pastMeetings, trayTitle } from "./meeting-agenda.mjs";

const agendaEvery = 5 * 60_000;
const sessionsPage = 50;
const pastNotesShown = 8;
const icon = path.join(path.dirname(fileURLToPath(import.meta.url)), "assets", "trayTemplate.png");
const zone = () => Intl.DateTimeFormat().resolvedOptions().timeZone;

let tray;
let hooks;
let commands = [];
let stopCommands;
let agenda;
let recent = [];
let recording;
let poll;
let tick;

async function load(pathname) {
  const response = await hooks.request(pathname, "GET");
  if (!response.ok) throw new Error(`${pathname} answered HTTP ${response.status}: ${await response.text()}`);
  return response.json();
}

async function refreshAgenda() {
  const [calendar, sessions] = await Promise.allSettled([
    load("/api/meeting-agenda"),
    load(`/api/sessions?limit=${sessionsPage}`),
  ]);
  if (calendar.status === "fulfilled") agenda = calendar.value;
  else {
    console.error("QM could not load the meeting agenda", calendar.reason);
    agenda = { calendar: "unavailable", events: [] };
  }
  if (sessions.status === "fulfilled") recent = pastMeetings(sessions.value, pastNotesShown);
  else console.error("QM could not load past meeting notes", sessions.reason);
  draw();
}

async function connectCalendar() {
  try {
    const response = await hooks.request("/api/connectors/google/start", "POST", undefined, "application/json", {
      returnTo: "/meetings",
    });
    const { authorizeUrl } = response.ok ? await response.json() : {};
    if (!authorizeUrl) throw new Error(`Google sign-in did not start: HTTP ${response.status}`);
    await shell.openExternal(authorizeUrl);
  } catch (error) {
    console.error("QM could not start connecting Google Calendar", error);
  }
}

function pastNote(session, now) {
  const timeZone = zone();
  const day = dayLabel(session.createdAt, now, timeZone);
  const time = clock(session.createdAt, timeZone);
  return {
    label: session.title?.trim() || "Meeting",
    sublabel: day === "Today" ? time : `${day}, ${time}`,
    click: () => hooks.open(`/s/${encodeURIComponent(session.id)}`),
  };
}

function calendarNotice(calendar, any) {
  if (calendar === "not_connected")
    return [{ label: "Connect Google Calendar to See Meetings…", click: () => void connectCalendar() }];
  if (calendar === "unavailable") return [{ label: "Calendar Unavailable", enabled: false }];
  if (calendar === "connected" && !any) return [{ label: "No Meetings Today or Tomorrow", enabled: false }];
  return [];
}

function commandItems() {
  if (!commands.length) return [];
  return [
    { label: "Running on This Mac", enabled: false },
    ...commands.map(({ command, cwd }) => ({ label: command.split("\n")[0], sublabel: cwd, enabled: false })),
    { label: "Stop Commands", click: stopCommands },
    { type: "separator" },
  ];
}

function menu(now) {
  if (!hooks) return Menu.buildFromTemplate(commandItems());
  const timeZone = zone();
  const days = agendaDays(agenda?.events ?? [], now, timeZone);
  const calendar = agenda?.calendar;
  return Menu.buildFromTemplate([
    ...commandItems(),
    ...days.flatMap((day) => [
      { label: day.label, enabled: false },
      ...day.events.map((event) => ({
        label: event.title,
        sublabel: event.when,
        toolTip: event.join ? `Join: ${event.join}` : undefined,
        click: () => (event.join ? void shell.openExternal(event.join) : hooks.open("/meetings")),
      })),
    ]),
    ...calendarNotice(calendar, days.length > 0),
    { label: "See All Meetings", click: () => hooks.open("/meetings") },
    {
      label: "Past Notes",
      enabled: recent.length > 0,
      submenu: recent.map((meeting) => pastNote(meeting, now)),
    },
    { type: "separator" },
    recording
      ? { label: "Stop Recording", enabled: !recording.stopping, click: hooks.stop }
      : { label: "Start Recording", click: hooks.start },
    { label: "Open QM", click: () => hooks.open() },
  ]);
}

function title(now = Date.now()) {
  const text =
    commands.length && !recording
      ? "Running"
      : trayTitle({ events: agenda?.events ?? [], recording, now, timeZone: zone() });
  tray?.setTitle(text, { fontType: "monospacedDigit" });
}

function draw() {
  if (!tray) return;
  const now = Date.now();
  title(now);
  tray.setContextMenu(menu(now));
}

function schedule() {
  clearInterval(tick);
  tick = recording ? setInterval(title, 1000) : setInterval(draw, 30_000);
}

function ensureTray() {
  if (tray) return;
  const image = nativeImage.createFromPath(icon);
  image.setTemplateImage(true);
  tray = new Tray(image);
}

export function showMeetingTray(options) {
  const shown = Boolean(hooks);
  hooks = options;
  if (shown) return;
  ensureTray();
  tray.setToolTip("QM meetings");
  poll = setInterval(() => void refreshAgenda(), agendaEvery);
  powerMonitor.on("resume", refreshAgenda);
  schedule();
  void refreshAgenda();
}

export function hideMeetingTray() {
  if (!hooks) return;
  clearInterval(poll);
  clearInterval(tick);
  powerMonitor.off("resume", refreshAgenda);
  hooks = agenda = recording = poll = tick = undefined;
  recent = [];
  trayCommands(commands, stopCommands);
}

export function trayCommands(next, stop) {
  commands = next;
  stopCommands = stop;
  if (!commands.length && !hooks) {
    tray?.destroy();
    tray = undefined;
    return;
  }
  ensureTray();
  if (!hooks) tray.setToolTip("QM is running a command on this Mac");
  draw();
}

export function trayRecording(next) {
  const changed = Boolean(next) !== Boolean(recording);
  const ended = recording && !next;
  const menuChanged = changed || next?.stopping !== recording?.stopping;
  recording = next;
  if (!hooks) return;
  if (changed) schedule();
  if (ended) void refreshAgenda();
  else if (menuChanged) draw();
}
