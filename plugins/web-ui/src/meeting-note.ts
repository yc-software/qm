import { html, nothing, render, type TemplateResult } from "lit";
import { live } from "lit/directives/live.js";
import { repeat } from "lit/directives/repeat.js";
import { AudioLines } from "lucide";
import models from "../../chassis/src/meeting-models.json" with { type: "json" };
import { fieldSelect } from "./ui";
import "./meeting-note.css";
import { reportHandledError } from "./browser-errors";
import { type CoreSession, startGoogleConnect } from "./core-bridge";
import { api, withBase } from "./core-fetch";
import { deepLinkPath, UI_BASE } from "./deep-link";
import { icon } from "./icons";
import { listBackLink } from "./list-page";
import { type MeetingLine, tidyMeetingTranscript } from "./meeting-transcript";
import { markdown } from "./message-markdown";
import { suggestedActivities } from "./suggested-activities";
import { shareButton } from "./share-dialog";
import { tip } from "./tooltip";
import type { SuggestedActivity } from "../../chassis/src/suggested-activities.ts";

type Provider = keyof typeof models.labels;
type Recorder = ({ recording: false } | { recording: true; path?: string; startedAt: number; stopping: boolean }) & {
  provider?: Provider;
  availableProviders: Provider[];
};

interface DesktopMeetings {
  start(): Promise<{ path: string }>;
  stop(discard?: boolean): Promise<void>;
  state(): Promise<Recorder>;
  setTranscriptionProvider(provider: Provider): Promise<void>;
  onState(cb: (state: Recorder) => void): void;
}

interface Note {
  app: string | null;
  startedAt: number;
  endedAt: number | null;
  live: boolean;
  lastSeenAt: number;
  calendar: "found" | "none" | "not_connected" | null;
  event: { title: string; attendees: { name: string; email: string; member: boolean }[] } | null;
  brief: string | null;
  briefing: boolean;
  shareable: string[];
  canShare: boolean;
  notes: string;
  transcript: MeetingLine[];
  flags: { at: number; text: string }[];
  writeup: string | null;
  followUps: SuggestedActivity[];
  writing: boolean;
}

const NOTE_REFRESH_MS = 3_000;
const SAVE_NOTES_AFTER_TYPING_PAUSE_MS = 800;

let enabled = false;
let flag: Promise<boolean> | null = null;
let recorder: Recorder | undefined;
let savingProvider = false;
let starting = false;
let startError: string | null = null;
const listeners = new Set<() => void>();

function desktopMeetings(): DesktopMeetings | undefined {
  return (window as { qmDesktop?: { meetings?: DesktopMeetings } }).qmDesktop?.meetings;
}

function changed(): void {
  for (const listener of listeners) listener();
}

function follow(state: Recorder): void {
  recorder = state;
  changed();
}

function unavailableSelection(): boolean {
  return Boolean(recorder?.provider && !recorder.availableProviders.includes(recorder.provider));
}

async function selectProvider(desk: DesktopMeetings, choice: string): Promise<void> {
  if (choice !== "local" && choice !== "openai") return;
  if (savingProvider || starting || recorder?.recording || !recorder?.availableProviders.includes(choice)) return;
  savingProvider = true;
  startError = null;
  changed();
  try {
    await desk.setTranscriptionProvider(choice);
  } catch (error) {
    reportHandledError("web:meeting_provider", error);
    startError = problem(error);
  } finally {
    savingProvider = false;
    changed();
  }
}

export function meetingsReady(): Promise<boolean> {
  flag ??= api<{ enabled?: boolean }>("/api/meetings")
    .then((r) => {
      enabled = r.enabled === true;
      const desk = enabled ? desktopMeetings() : undefined;
      desk?.onState(follow);
      void desk
        ?.state()
        .then(follow)
        .catch((error: unknown) => {
          reportHandledError("web:meeting_recorder_state", error);
          startError = problem(error);
          changed();
        });
      if (enabled) changed();
      return enabled;
    })
    .catch((error: unknown) => {
      reportHandledError("web:meetings_check", error);
      return false;
    });
  return flag;
}

export function meetingOf(session: CoreSession): string | null {
  return enabled ? (session.meetingId ?? null) : null;
}

const sessionOf = (path: string): string => path.split("/").pop() ?? "";

const problem = (error: unknown): string => (error instanceof Error ? error.message : String(error));

interface MeetingsNav {
  open: (sessionId: string) => void;
  showPage: () => void;
  redraw: () => void;
}

async function begin(nav: MeetingsNav): Promise<void> {
  startError = null;
  const desk = desktopMeetings();
  if (!desk) return nav.showPage();
  if (recorder?.recording) return recorder.path ? nav.open(sessionOf(recorder.path)) : nav.showPage();
  if (unavailableSelection()) return nav.showPage();
  if (starting || savingProvider) return;
  starting = true;
  changed();
  try {
    nav.open(sessionOf((await desk.start()).path));
  } catch (error) {
    startError = problem(error).split("Error: ").pop() ?? null;
    nav.showPage();
  } finally {
    starting = false;
    changed();
  }
}

function recordLabel(): string {
  if (starting) return "Starting…";
  if (recorder?.recording) return "Open the meeting being recorded";
  return unavailableSelection() ? "Choose a transcription model" : "Record a meeting";
}

export function meetingsNavRow(
  nav: MeetingsNav & { active: boolean; collapsed: boolean },
): TemplateResult | typeof nothing {
  listeners.add(nav.redraw);
  void meetingsReady();
  if (!enabled) return nothing;
  return html`<div class="meetings-nav">
    <a
      class="navrow ${nav.active ? "active" : ""}"
      href=${deepLinkPath(UI_BASE, "meetings", null)}
      data-view="meetings"
      aria-label="Meetings"
      ${tip(nav.collapsed ? "Meetings" : "")}
    >
      ${icon(AudioLines, 17)}<span>Meetings</span>
    </a>
    <button
      class="meeting-record ${recorder?.recording ? "on" : ""}"
      type="button"
      aria-label=${recordLabel()}
      ?disabled=${starting || savingProvider}
      ${tip(recordLabel())}
      @click=${() => void begin(nav)}
    >
      <span class="meeting-record-dot"></span>
    </button>
  </div>`;
}

export function meetingsPageParts(nav: MeetingsNav): {
  enabled: boolean;
  controls?: TemplateResult;
  notices: TemplateResult[];
} {
  listeners.add(nav.redraw);
  const desk = desktopMeetings();
  const notices: TemplateResult[] = [];
  if (enabled && !desk)
    notices.push(
      html`<div class="action-notice">
        Meetings record in the QM desktop app on your Mac.
        <a href=${withBase("/api/desktop/download")} target="_blank" rel="noreferrer noopener">Get the Mac app</a>
      </div>`,
    );
  const state = recorder;
  if (startError) notices.push(html`<div class="action-notice" role="alert">${startError}</div>`);
  else if (state?.provider === "openai" && !state.recording) {
    notices.push(
      unavailableSelection()
        ? html`<div class="action-notice" role="alert">${models.unavailable}</div>`
        : html`<p class="meeting-picker-hint">Audio is sent to OpenAI for transcription.</p>`,
    );
  }
  let label = "Record";
  if (starting) label = "Starting…";
  else if (state?.recording) label = "Recording";
  const controls =
    enabled && desk
      ? html`<div class="meeting-record-controls">
          ${
            state?.provider
              ? html`<label class="meeting-model-label"
                  >Transcription model
                  ${fieldSelect({
                    value: state.provider,
                    disabled: starting || state.recording || savingProvider,
                    options: (Object.keys(models.labels) as Provider[]).map(
                      (choice) =>
                        html`<option
                          value=${choice}
                          ?selected=${state.provider === choice}
                          ?disabled=${!state.availableProviders.includes(choice)}
                        >
                          ${models.labels[choice]}
                        </option>`,
                    ),
                    onChange: (value) => void selectProvider(desk, value),
                  })}
                </label>`
              : nothing
          }
          <button
            class="btn primary list-page-action meeting-record-btn"
            type="button"
            ?disabled=${starting || savingProvider || (!state?.recording && unavailableSelection())}
            @click=${() => void begin(nav)}
          >
            <span class="meeting-record-dot ${state?.recording ? "on" : ""}"></span><span>${label}</span>
          </button>
        </div>`
      : undefined;
  return { enabled, ...(controls ? { controls } : {}), notices };
}

function clock(ms: number): string {
  return new Date(ms).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
}

function duration(ms: number): string {
  const minutes = Math.max(1, Math.round(ms / 60_000));
  return minutes < 60 ? `${minutes} min` : `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
}

function transcriptRows(transcript: readonly MeetingLine[], flags: Note["flags"]) {
  const rows: { key: string; speaker: MeetingLine["speaker"] | "qm"; text: string }[] = [];
  let next = 0;
  const flush = (until: number) => {
    while (flags[next] && flags[next]!.at <= until) {
      rows.push({ key: `flag:${next}`, speaker: "qm", text: flags[next++]!.text });
    }
  };
  for (const { at, seq, speaker, text } of transcript) {
    flush(at);
    rows.push({ key: String(seq), speaker, text });
  }
  flush(Infinity);
  return rows;
}

const speakerLabel = { me: "Me", others: "Them", qm: "QM" } as const;

function transcriptView(rows: ReturnType<typeof transcriptRows>): TemplateResult {
  return html`${repeat(
    rows,
    (row) => row.key,
    ({ speaker, text }) =>
      speaker === "qm"
        ? html`<div class="meeting-flag"><span class="meeting-qm">QM</span>${markdown(text)}</div>`
        : html`<p class="meeting-line"><span class="meeting-who ${speaker}">${speakerLabel[speaker]}</span>${text}</p>`,
  )}`;
}

const connectCalendar = (): Promise<string | null> => startGoogleConnect().then(() => null, problem);

function people(n: Note): TemplateResult | typeof nothing {
  if (!n.event?.attendees.length) return nothing;
  return html`<p class="meeting-people">
    ${n.event.attendees.map(
      (a, i) => html`${i ? ", " : ""}<span class=${a.member ? "member" : ""} title=${a.email}>${a.name}</span>`,
    )}
  </p>`;
}

function meetingStatus(n: Pick<Note, "endedAt" | "live" | "startedAt" | "lastSeenAt">, ours: boolean) {
  if (ours || (n.endedAt === null && n.live)) return { recording: true, label: "Recording" };
  if (n.endedAt === null) return { recording: false, label: `Interrupted · ${duration(n.lastSeenAt - n.startedAt)}` };
  return { recording: false, label: `Ended · ${duration(n.endedAt - n.startedAt)}` };
}

function status(n: Note, ours: boolean): TemplateResult {
  const app = n.app ? ` · ${n.app}` : "";
  const { recording, label } = meetingStatus(n, ours);
  if (recording) return html`<span class="meeting-rec"><span class="meeting-dot"></span>${label}${app}</span>`;
  return html`<span>${label}${app}</span>`;
}

export function mountMeetingNote(
  host: HTMLElement,
  title: string,
  sessionId: string,
  id: string,
  inPane: boolean,
  onBack: () => void,
  onDiscard: () => void,
  onFollowUp: (prompt: string) => void,
): void {
  let note: Note | null = null;
  let failed: string | null = null;
  let notes: string | null = null;
  let saveTimer: number | undefined;
  let saveError: string | null = null;
  let connectError: string | null = null;
  let sharing = false;
  let shareError: string | null = null;
  let tidy: MeetingLine[] | null = null;
  let showTidy = false;
  let copyStatus: "" | "Copied" | "Couldn't copy" = "";
  let copyGeneration = 0;
  const toggleTidy = () => {
    if (!note) return;
    showTidy = !showTidy;
    if (showTidy) tidy ??= tidyMeetingTranscript(note.transcript);
    copyGeneration++;
    copyStatus = "";
    draw();
    const lines = host.querySelector<HTMLElement>(".meeting-lines");
    if (lines) lines.scrollTop = 0;
  };
  const copyTranscript = async (rows: ReturnType<typeof transcriptRows>) => {
    const generation = ++copyGeneration;
    let status: typeof copyStatus = "Copied";
    try {
      await navigator.clipboard.writeText(
        rows.map(({ speaker, text }) => `${speakerLabel[speaker]}\n${text}`).join("\n\n"),
      );
    } catch (error) {
      reportHandledError("web:meeting_transcript_copy", error);
      status = "Couldn't copy";
    }
    if (generation !== copyGeneration) return;
    copyStatus = status;
    redraw();
  };
  const save = async () => {
    window.clearTimeout(saveTimer);
    if (notes === null) return;
    try {
      await api(`/api/meetings/${encodeURIComponent(id)}/notes`, {
        method: "PUT",
        body: JSON.stringify({ notes }),
      });
      saveError = null;
    } catch (error) {
      saveError = problem(error);
    }
    draw();
  };
  const onNotes = (e: Event) => {
    notes = (e.target as HTMLTextAreaElement).value;
    window.clearTimeout(saveTimer);
    saveTimer = window.setTimeout(() => void save(), SAVE_NOTES_AFTER_TYPING_PAUSE_MS);
  };
  const ours = () => recorder?.recording === true && sessionOf(recorder.path ?? "") === sessionId;
  const view = (): TemplateResult => {
    const back = listBackLink("All recordings", onBack);
    if (!note)
      return html`<div class="meeting-note">
        <article class="meeting-body">
          ${back}
          <p class="meeting-empty">${failed ? `Couldn't load this meeting: ${failed}` : "Loading…"}</p>
        </article>
      </div>`;
    const n = note;
    const rows = n.transcript.length ? transcriptRows((showTidy ? tidy : null) ?? n.transcript, n.flags) : [];
    const stopping = recorder?.recording && recorder.stopping;
    const day = new Date(n.startedAt).toLocaleDateString([], { month: "short", day: "numeric" });
    let writeup: TemplateResult | typeof nothing = nothing;
    if (n.writeup)
      writeup = html`<section class="meeting-writeup">
        <div class="meeting-qm">QM notes</div>
        ${markdown(n.writeup)}
      </section>`;
    else if (n.writing) writeup = html`<p class="meeting-empty">QM is writing up the meeting…</p>`;
    const followUps = n.followUps.length
      ? html`<section class="meeting-followups">
          <div class="meeting-qm">Follow ups</div>
          ${suggestedActivities(n.followUps, { onSelect: (activity) => onFollowUp(activity.prompt), redraw })}
        </section>`
      : nothing;
    return html`<div class="meeting-note">
      <article class="meeting-body">
        ${back} ${inPane ? nothing : html`<h1 dir="auto">${title}</h1>`} ${people(n)}
        ${
          n.shareable.length
            ? html`<p class="meeting-connect meeting-share">
                <button
                  type="button"
                  ?disabled=${sharing}
                  title=${n.shareable.join(", ")}
                  @click=${async () => {
                    sharing = true;
                    shareError = null;
                    draw();
                    try {
                      await api(`/api/meetings/${encodeURIComponent(id)}/share`, { method: "POST" });
                      await load();
                    } catch (error) {
                      shareError = problem(error);
                    } finally {
                      sharing = false;
                      draw();
                    }
                  }}
                >
                  ${sharing ? "Sharing…" : `Share with ${n.shareable.length} attendee${n.shareable.length === 1 ? "" : "s"}`}
                </button>
                <span
                  >${n.shareable.join(", ")} · They can read earlier notes, which may contain your private
                  information</span
                >
                ${shareError ? html`<span role="alert">${shareError}</span>` : nothing}
              </p>`
            : nothing
        }
        <div class="meeting-meta">
          ${status(n, ours())}<span>${day}, ${clock(n.startedAt)}</span>
          ${n.canShare ? shareButton({ type: "meeting", id, title }) : nothing}
          ${
            ours()
              ? html`<button
                    class="btn meeting-stop"
                    type="button"
                    ?disabled=${stopping}
                    @click=${() => void desktopMeetings()?.stop().then(load)}
                  >
                    ${stopping ? "Stopping…" : "Stop recording"}
                  </button>
                  <button
                    class="btn meeting-discard"
                    type="button"
                    ?disabled=${stopping}
                    @click=${() => void desktopMeetings()?.stop(true).then(onDiscard)}
                  >
                    Discard
                  </button>`
              : nothing
          }
        </div>
        ${
          n.brief || n.briefing
            ? html`<section class="meeting-brief">
                <b>QM brief</b
                >${n.brief ? markdown(n.brief) : html`<p class="meeting-empty">QM is looking up this meeting…</p>`}
              </section>`
            : nothing
        }
        ${
          n.calendar === "not_connected"
            ? html`<p class="meeting-connect">
                <button
                  type="button"
                  @click=${() =>
                    void connectCalendar().then((error) => {
                      connectError = error;
                      draw();
                    })}
                >
                  Connect Google Calendar to get a brief before each meeting
                </button>
                ${connectError ? html`<span role="alert">${connectError}</span>` : nothing}
              </p>`
            : nothing
        }
        <textarea
          class="meeting-mine"
          aria-label="Your notes"
          placeholder="Write notes… QM fills in the rest when the meeting ends."
          .value=${live(notes ?? n.notes)}
          @input=${onNotes}
          @blur=${() => void save()}
        ></textarea>
        ${saveError ? html`<p class="meeting-empty" role="alert">Couldn't save your notes (${saveError}). Keep typing to retry.</p>` : nothing}
        ${writeup} ${followUps}
      </article>
      <aside class="meeting-transcript" aria-label="Transcript">
        <header>
          <span>${showTidy ? "Tidied transcript" : "Transcript"}</span>
          ${
            n.endedAt !== null && n.transcript.length
              ? html`<div class="meeting-transcript-actions">
                  <button type="button" class="btn" @click=${toggleTidy}>
                    ${showTidy ? "Show original" : "Tidy transcript"}
                  </button>
                  <button
                    type="button"
                    class="btn meeting-copy"
                    ?disabled=${!rows.length}
                    @click=${() => void copyTranscript(rows)}
                  >
                    <span role="status" aria-label=${copyStatus || "Copy"}
                      >${copyStatus === "Couldn't copy" ? "Retry" : copyStatus || "Copy"}</span
                    >
                  </button>
                </div>`
              : nothing
          }
        </header>
        <div class="meeting-lines">
          ${rows.length ? transcriptView(rows) : html`<p class="meeting-empty">${showTidy ? "No speech left after tidying." : "Nothing heard yet."}</p>`}
        </div>
      </aside>
    </div>`;
  };
  const draw = () => {
    const panel = host.querySelector<HTMLElement>(".meeting-lines");
    const following = !panel || panel.scrollHeight - panel.scrollTop - panel.clientHeight < 24;
    render(view(), host);
    const lines = host.querySelector<HTMLElement>(".meeting-lines");
    if (lines && following) lines.scrollTop = lines.scrollHeight;
  };
  const redraw = () => {
    if (host.isConnected) draw();
    else listeners.delete(redraw);
  };
  let pollTimer: number | undefined;
  const load = async () => {
    window.clearTimeout(pollTimer);
    if (!host.isConnected) return;
    try {
      const after = note?.transcript.at(-1)?.seq ?? -1;
      const next = await api<Note>(`/api/meetings/${encodeURIComponent(id)}?after=${after}`);
      note = { ...next, transcript: [...(note?.transcript ?? []), ...next.transcript] };
      if (tidy && next.transcript.length) tidy = [...tidy, ...tidyMeetingTranscript(next.transcript)];
      failed = null;
    } catch (error) {
      failed = problem(error);
    }
    draw();
    if (!note || note.endedAt === null || note.writing)
      pollTimer = window.setTimeout(() => void load(), NOTE_REFRESH_MS);
  };
  listeners.add(redraw);
  draw();
  void load();
}
