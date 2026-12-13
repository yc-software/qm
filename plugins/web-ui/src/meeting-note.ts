import { html, nothing, render, type TemplateResult } from "lit";
import { live } from "lit/directives/live.js";
import { repeat } from "lit/directives/repeat.js";
import models from "../../chassis/src/meeting-models.json" with { type: "json" };
import { AudioLines } from "lucide";
import "./meeting-note.css";
import { browserMeetingRecorderSupported, createBrowserMeetingRecorder } from "./browser-meeting-recorder";
import { reportHandledError } from "./browser-errors";
import { type CoreSession, startGoogleConnect } from "./core-bridge";
import { api, withBase } from "./core-fetch";
import { deepLinkPath, UI_BASE } from "./deep-link";
import { icon } from "./icons";
import { listBackLink } from "./list-page";
import { type MeetingLine, tidyMeetingTranscript } from "./meeting-transcript";
import { markdown } from "./message-markdown";
import { suggestedActivities } from "./suggested-activities";
import { tip } from "./tooltip";
import { fieldSelect } from "./ui";
import type { SuggestedActivity } from "../../chassis/src/suggested-activities.ts";

type Provider = "local" | "openai";
type Recorder = ({ recording: false } | { recording: true; startedAt: number; stopping: boolean }) & {
  path?: string;
  problem?: string;
  draining?: boolean;
  retryEnd?: "stop" | "discard";
  provider?: Provider;
  availableProviders?: Provider[];
};
const providerLabels = models.labels;
type DesktopState = Recorder & { provider: Provider; availableProviders: Provider[] };

interface DesktopMeetings {
  start(): Promise<{ path: string }>;
  stop(discard?: boolean): Promise<void>;
  state(): Promise<DesktopState>;
  onState(cb: (state: DesktopState) => void): void;
  setTranscriptionProvider(provider: Provider): Promise<void>;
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
let recorder: Recorder = { recording: false };
let starting = false;
let updatingProvider = false;
let selectedProvider: Provider | "" = "";
let openai = false;
let startError: string | null = null;
const listeners = new Set<() => void>();
const browserRecorder = createBrowserMeetingRecorder(follow);

function desktopMeetings(): DesktopMeetings | undefined {
  return (window as { qmDesktop?: { meetings?: DesktopMeetings } }).qmDesktop?.meetings;
}

function changed(): void {
  for (const listener of listeners) listener();
}

function follow(state: Recorder): void {
  recorder = state;
  if (state.provider) selectedProvider = state.provider;
  changed();
}

function canSelect(provider: Provider | ""): boolean {
  if (!provider) return false;
  if (desktopMeetings()) return recorder.availableProviders?.includes(provider) === true;
  return provider === "openai" && openai;
}

async function selectProvider(value: string): Promise<void> {
  if (value !== "local" && value !== "openai") return;
  if (!canSelect(value) || recorder.recording || starting || updatingProvider) return;
  startError = null;
  updatingProvider = true;
  changed();
  try {
    const desk = desktopMeetings();
    if (desk) await desk.setTranscriptionProvider(value);
    else selectedProvider = value;
  } catch (error) {
    startError = problem(error);
  } finally {
    updatingProvider = false;
    changed();
  }
}

export function meetingsReady(): Promise<boolean> {
  flag ??= api<{ enabled?: boolean; openaiTranscription?: boolean }>("/api/meetings")
    .then(async (r) => {
      const desk = r.enabled ? desktopMeetings() : undefined;
      if (desk) {
        try {
          desk.onState(follow);
          follow(await desk.state());
        } catch (error) {
          reportHandledError("web:meeting_recorder_state", error);
          startError = problem(error);
        }
      }
      enabled = r.enabled === true;
      openai = r.openaiTranscription === true;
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
  if (recorder.recording || recorder.retryEnd) {
    if (recorder.path) nav.open(sessionOf(recorder.path));
    return;
  }
  if (starting || updatingProvider || !readyToRecord()) return;
  starting = true;
  changed();
  try {
    const result = await (desk ?? browserRecorder).start();
    nav.open(sessionOf(result.path));
  } catch (error) {
    startError = problem(error).split("Error: ").pop() ?? null;
    nav.showPage();
  } finally {
    starting = false;
    changed();
  }
}

function unavailableReason(choice: Provider): string {
  return choice === "openai" ? models.unavailable : "Meeting recording is unavailable.";
}

function readyToRecord(): boolean {
  return canSelect(selectedProvider);
}

function pickerAvailable(): boolean {
  return desktopMeetings()
    ? Boolean(recorder.provider && recorder.availableProviders)
    : browserMeetingRecorderSupported() && openai;
}

function recordLabel(): string {
  if (starting) return "Starting…";
  if (recorder.recording) return recorder.stopping ? "Open the meeting being saved" : "Open the meeting being recorded";
  if (recorder.retryEnd) return "Retry finishing the meeting";
  return readyToRecord() ? "Record a meeting" : "Choose a transcription model";
}

function stop(discard = false): Promise<void> {
  const desk = desktopMeetings();
  return desk ? desk.stop(discard) : browserRecorder.stop(discard);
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
      class="meeting-record ${recorder.recording && !recorder.stopping ? "on" : ""}"
      type="button"
      ?hidden=${!pickerAvailable() && !recorder.recording}
      aria-label=${recordLabel()}
      ?disabled=${starting || updatingProvider}
      ${tip(recordLabel())}
      @click=${() => (recorder.recording || readyToRecord() ? void begin(nav) : nav.showPage())}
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
  const browser = !desk && browserMeetingRecorderSupported();
  const picker = pickerAvailable();
  if (enabled && desk && !picker && !recorder.recording)
    notices.push(html`<div class="action-notice">Update the Mac app to choose a transcription model here.</div>`);
  if (enabled && !desk && !picker)
    notices.push(
      html`<div class="action-notice">
        ${browser ? "No cloud transcription model is configured." : "This browser doesn't support meeting recording."}
        <a href=${withBase("/api/desktop/download")} target="_blank" rel="noreferrer noopener">Get the Mac app</a>
      </div>`,
    );
  const unavailable =
    picker && !recorder.recording && selectedProvider && !canSelect(selectedProvider)
      ? unavailableReason(selectedProvider)
      : null;
  const recordingError = startError ?? recorder.problem ?? unavailable;
  if (recordingError) notices.push(html`<div class="action-notice" role="alert">${recordingError}</div>`);
  if (enabled && picker && !recorder.recording) {
    const hint = selectedProvider === "openai" ? "Audio is sent to OpenAI for transcription." : "";
    const details = browser ? `Microphone only. Closing this tab can lose pending audio. ${hint}` : hint;
    if (details) notices.push(html`<p class="meeting-picker-hint" aria-live="polite">${details}</p>`);
  }
  let label = "Record";
  if (recorder.retryEnd) label = "Retry finishing";
  else if (starting) label = "Starting…";
  else if (recorder.recording) label = recorder.stopping ? "Saving…" : "Recording";
  const controls =
    enabled && (picker || recorder.recording || recorder.retryEnd)
      ? html`<div class="meeting-record-controls">
          ${
            picker
              ? html`<label class="meeting-model-label"
                  >Transcription model
                  ${fieldSelect({
                    value: selectedProvider,
                    disabled: starting || recorder.recording || Boolean(recorder.retryEnd) || updatingProvider,
                    options: html` <option value="" disabled>Choose a model</option>
                      ${desk ? html`<option value="local" ?disabled=${!canSelect("local")}>${providerLabels.local}</option>` : nothing}
                      <option value="openai" ?disabled=${!canSelect("openai")}>${providerLabels.openai}</option>`,
                    onChange: (value) => void selectProvider(value),
                  })}
                </label>`
              : nothing
          }
          <button
            class="btn primary list-page-action meeting-record-btn"
            type="button"
            ?disabled=${starting || updatingProvider || (!recorder.recording && picker && !canSelect(selectedProvider))}
            @click=${() => void begin(nav)}
          >
            <span class="meeting-record-dot ${recorder.recording && !recorder.stopping ? "on" : ""}"></span
            ><span>${label}</span>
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
  if (ours && recorder.retryEnd) return { recording: false, label: "Not finalized" };
  if (ours && recorder.recording && recorder.stopping) return { recording: false, label: "Saving…" };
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
  const ours = () => Boolean(recorder.recording || recorder.retryEnd) && sessionOf(recorder.path ?? "") === sessionId;
  let actionError: string | null = null;
  const actionFailed = (error: unknown) => {
    actionError = problem(error);
    draw();
  };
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
    const stopping = recorder.recording && recorder.stopping;
    const browserCapture = !desktopMeetings();
    const draining = browserCapture && recorder.draining;
    let stopLabel = stopping ? "Stopping…" : "Stop recording";
    if (recorder.retryEnd) stopLabel = recorder.retryEnd === "discard" ? "Retry discard" : "Retry stop";
    const discard = async () => {
      if (
        browserCapture &&
        !window.confirm(
          "Discard and archive this meeting? Audio already sent to the transcription provider cannot be recalled.",
        )
      )
        return;
      await stop(true);
      onDiscard();
    };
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
          ${
            ours()
              ? html`<button
                    class="btn meeting-stop"
                    type="button"
                    ?disabled=${stopping && !draining}
                    @click=${() => {
                      actionError = null;
                      if (draining) {
                        if (
                          window.confirm(
                            "Finish notes without the remaining audio? Pending transcription will be lost.",
                          )
                        )
                          browserRecorder.finishNow();
                        return;
                      }
                      const discarding = recorder.retryEnd === "discard";
                      void stop(discarding)
                        .then(discarding ? onDiscard : load)
                        .catch(actionFailed);
                    }}
                  >
                    ${draining ? "Finish without remaining audio…" : stopLabel}
                  </button>
                  <button
                    class="btn meeting-discard"
                    type="button"
                    ?disabled=${stopping || Boolean(recorder.retryEnd)}
                    @click=${() => {
                      actionError = null;
                      void discard().catch(actionFailed);
                    }}
                  >
                    Discard
                  </button>`
              : nothing
          }
        </div>
        ${
          actionError || (sessionOf(recorder.path ?? "") === sessionId && recorder.problem)
            ? html`<p class="meeting-empty" role="alert">${actionError ?? recorder.problem}</p>`
            : nothing
        }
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
