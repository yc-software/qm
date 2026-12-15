import {
  activeRunForThread,
  createRunSlot,
  fetchSessionRow,
  fetchTranscript,
  isSharedScopeId,
  itemsToMessages,
  messageText,
  signalLiveRun,
  submitTurn,
  TAIL_TURNS,
  toHex,
  watchRun,
  watchSessionState,
} from "../core-bridge.ts";
import { api } from "../core-fetch.ts";
import { reportHandledError } from "../browser-errors.ts";
import { errMessage } from "../../../chassis/src/errors.ts";
import {
  meterStream,
  microphoneRefused,
  microphoneSupported,
  openMicrophone,
  stopStream,
  type LevelMeter,
} from "./audio.ts";
import type { VoicePrompts } from "../../../chassis/src/voice-prompts.ts";
import { afterGap, VoiceBridge, voiceBriefing, withoutSoundTags, type VoiceAction, type VoiceEvent } from "./bridge.ts";
import { SpokenLog, type SpokenView } from "./spoken.ts";
import { spokenWords } from "./spoken-rows.ts";

type VoiceCallPhase = "idle" | "connecting" | "live" | "ended" | "failed";

export interface VoiceCall {
  readonly phase: VoiceCallPhase;
  readonly muted: boolean;
  readonly working: boolean;
  readonly message: string | null;
  readonly spoken: SpokenView;
  inputLevel(): number;
  outputLevel(): number;
  load(): Promise<void>;
  start(): Promise<void>;
  finish(): void;
  setMuted(muted: boolean): void;
  dispose(): void;
}

export interface VoiceCallOptions {
  threadRef: string;
  scopeId?: string | null;
  sessionId?: () => string | null;
  onChange: () => void;
}

interface Spoken {
  user: boolean;
  text: string;
  start: number;
  end: number;
}

interface Submission {
  status?: string;
  runId?: string;
  reply?: string;
  reason?: string;
}

const ENDED = "Conversation ended. QM tasks remain in your history.";
const EXPIRED = "Conversation ended: the voice session reached its time limit. QM tasks remain in your history.";
const TERMINAL_SUBMISSIONS = new Set(["ok", "failed", "refused", "pending_approval", "silent", "react"]);
const CONNECT_TIMEOUT_MS = 30_000;
const CLOSE_TIMEOUT_MS = 15_000;
const GATHER_TIMEOUT_MS = 10_000;

export function voiceCallSupported(): boolean {
  return microphoneSupported() && typeof RTCPeerConnection !== "undefined";
}

const clock = (): number => performance.now() / 1000;

async function submissionKey(revision: string, delegation: string | null): Promise<string> {
  const source = new TextEncoder().encode(`${revision}:${delegation ?? crypto.randomUUID()}`);
  return `voice-${toHex(await crypto.subtle.digest("SHA-256", source))}`;
}

function iceGathered(peer: RTCPeerConnection, signal: AbortSignal): Promise<boolean> {
  return new Promise((resolve) => {
    const settle = (gathered: boolean): void => {
      clearTimeout(timer);
      peer.removeEventListener("icecandidate", candidate);
      peer.removeEventListener("icegatheringstatechange", state);
      signal.removeEventListener("abort", aborted);
      resolve(gathered);
    };
    const candidate = (event: RTCPeerConnectionIceEvent): void => {
      if (event.candidate) settle(true);
    };
    const state = (): void => {
      if (peer.iceGatheringState === "complete") settle(true);
    };
    const aborted = (): void => settle(false);
    const timer = setTimeout(aborted, GATHER_TIMEOUT_MS);
    peer.addEventListener("icecandidate", candidate);
    peer.addEventListener("icegatheringstatechange", state);
    signal.addEventListener("abort", aborted);
    state();
  });
}

export function createVoiceCall(opts: VoiceCallOptions): VoiceCall {
  const { threadRef } = opts;
  const scopeId = opts.scopeId ?? null;
  let phase: VoiceCallPhase = "idle";
  let muted = false;
  let message: string | null = null;
  let enabled = false;
  let loaded = false;
  let prompts: VoicePrompts | null = null;
  let revision = "";
  let session = new AbortController();
  let stopWatching: (() => void) | null = null;
  let stopping = false;
  let resuming = false;
  let closingStatus = ENDED;
  let submitting = 0;
  let bridge: VoiceBridge | null = null;
  let followed = new Set<string>();
  let spoken: Spoken[] = [];
  let asked: number | null = null;
  let spokenIds = new Set<string>();
  let microphone: MediaStream | null = null;
  let peer: RTCPeerConnection | null = null;
  let channel: RTCDataChannel | null = null;
  let player: HTMLAudioElement | null = null;
  let inputMeter: LevelMeter | null = null;
  let outputMeter: LevelMeter | null = null;
  let monitor: ReturnType<typeof setTimeout> | null = null;
  let ticker: ReturnType<typeof setInterval> | null = null;
  let disposed = false;

  const changed = (): void => {
    if (!disposed) opts.onChange();
  };
  const log = new SpokenLog({
    storable: () => Boolean(opts.sessionId?.()) && !(scopeId && isSharedScopeId(scopeId)),
    store: async (text, run, before) => {
      const stored = await api<{ seq: number; runId: string | null }>("/api/voice/spoken", {
        method: "POST",
        body: JSON.stringify({ threadRef, text, ...(run ? { runId: run } : {}), ...(before ? { before } : {}) }),
      });
      return { seq: stored.seq, voiced: run !== null && stored.runId === run };
    },
    failed: (error) => reportHandledError("web:voice_spoken", error),
    onChange: opts.onChange,
  });
  const isCurrent = (current: string): boolean => current === revision;
  const canSpeak = (): boolean => phase === "live" && !stopping;

  const setMonitor = (ms: number, then: () => void): void => {
    if (monitor) clearTimeout(monitor);
    monitor = setTimeout(then, ms);
  };

  const cleanup = (next: VoiceCallPhase): void => {
    revision = "";
    session.abort();
    stopWatching?.();
    stopWatching = null;
    if (monitor) clearTimeout(monitor);
    monitor = null;
    if (ticker) clearInterval(ticker);
    ticker = null;
    inputMeter?.close();
    outputMeter?.close();
    inputMeter = outputMeter = null;
    stopStream(microphone);
    microphone = null;
    if (channel) {
      channel.onmessage = channel.onclose = null;
      channel.close();
    }
    channel = null;
    if (peer) {
      peer.ontrack = peer.oniceconnectionstatechange = null;
      peer.close();
    }
    peer = null;
    if (player) {
      player.pause();
      player.srcObject = null;
    }
    player = null;
    stopping = false;
    phase = next;
    if (next !== "connecting") log.end();
    changed();
  };

  const fail = (reason: string): void => {
    message = reason;
    cleanup("failed");
  };

  const send = (event: VoiceEvent): void => {
    if (channel?.readyState !== "open") return;
    try {
      channel.send(JSON.stringify(event));
    } catch (error) {
      reportHandledError("web:voice_send", error);
      fail("Voice could not send an event. Check QM before retrying a task.");
    }
  };

  const flush = (): void => {
    for (const event of bridge?.takeOutgoing(canSpeak()) ?? []) send(event);
  };

  const record = (event: VoiceEvent): boolean => {
    const { type, delta: text, start_ms: start, end_ms: end, event_id: id } = event;
    if (type !== "session.input_transcript.delta" && type !== "session.output_transcript.delta") return false;
    if (typeof text !== "string" || typeof start !== "number" || typeof end !== "number") return false;
    if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end < start) return false;
    if (typeof id === "string") {
      if (spokenIds.has(id)) return false;
      spokenIds.add(id);
    }
    const user = type === "session.input_transcript.delta";
    const last = spoken.at(-1);
    if (last?.user === user && start >= last.start && start - last.end <= 1500) {
      last.text += afterGap(text, start > last.end);
      last.end = Math.max(last.end, end);
    } else spoken.push({ user, text, start, end });
    if (!user) log.hear({ text, start, end }, clock(), Date.now());
    else if (withoutSoundTags(text).trim()) asked ??= start;
    return true;
  };

  const report = (
    voice: VoiceBridge,
    outcome: {
      run: string | null;
      delegation: string | null;
      status: string | null;
      reply: string | null;
      reason: string | null;
    },
  ): void => {
    const said = voice.finish(outcome);
    if (said !== null && outcome.run !== null) log.delivered(outcome.run, said === outcome.reply);
    flush();
    changed();
  };

  const follow = async (runId: string, delegation: string | null, current: string): Promise<void> => {
    const voice = bridge;
    if (!isCurrent(current) || !voice) return;
    if (followed.has(runId) && !voice.isLive(runId)) return;
    if (delegation !== null) {
      voice.started(runId, delegation);
      log.voice(runId);
      flush();
    } else voice.observe(runId);
    if (followed.has(runId)) return;
    followed.add(runId);
    changed();
    let settled: Awaited<ReturnType<typeof watchRun>> = null;
    try {
      settled = await watchRun(runId, session.signal);
    } catch (error) {
      reportHandledError("web:voice_follow_run", error);
    }
    if (!isCurrent(current)) return;
    if (settled) {
      const { run, reply } = settled;
      const result: Submission =
        run.result ?? (run.status === "failed" ? { status: "failed" } : { status: "ok", reply });
      report(voice, {
        run: runId,
        delegation: null,
        status: result.status ?? "failed",
        reply: result.reply ?? null,
        reason: result.reason ?? null,
      });
    } else {
      report(voice, {
        run: runId,
        delegation: null,
        status: "unconfirmed",
        reply: null,
        reason: "The result could not be retrieved.",
      });
    }
    void checkThread(current);
  };

  const submit = async ({ text, words, delegation }: VoiceAction, current: string): Promise<void> => {
    const voice = bridge;
    const key = await submissionKey(current, delegation);
    if (!isCurrent(current) || !canSpeak() || !voice) return;
    submitting += 1;
    changed();
    try {
      const submission = await submitTurn<Submission>(
        threadRef,
        text,
        { fastMode: true, scopeId, displayText: words },
        key,
      ).finally(() => {
        if (isCurrent(current)) submitting -= 1;
      });
      if (!isCurrent(current)) return;
      if (submission.runId) return await follow(submission.runId, delegation, current);
      if (!TERMINAL_SUBMISSIONS.has(submission.status ?? "")) throw new Error("Task submission is unconfirmed.");
      report(voice, {
        run: null,
        delegation,
        status: submission.status ?? null,
        reply: submission.reply ?? null,
        reason: submission.reason ?? null,
      });
    } catch (error) {
      if (!isCurrent(current)) return;
      reportHandledError("web:voice_submit", error);
      report(voice, { run: null, delegation, status: "unconfirmed", reply: null, reason: errMessage(error) });
    }
  };

  const steer = async (action: VoiceAction & { kind: "steer" }, current: string): Promise<void> => {
    const { text, words, delegation, remark } = action;
    const voice = bridge;
    if (!isCurrent(current) || !canSpeak() || !voice) return;
    const run = voice.activeRun;
    if (run === null) {
      if (!remark) await submit(action, current);
      return;
    }
    try {
      const outcome = await signalLiveRun({ ...createRunSlot(), runId: run }, "steer", text, {
        threadRef,
        scopeId,
        remark,
        displayText: words,
      });
      if (!isCurrent(current)) return;
      if (outcome.ok && outcome.queuedRunId) {
        if (!remark) await follow(outcome.queuedRunId, delegation, current);
      } else if (outcome.ok || outcome.replayed) {
        voice.steered(run, delegation, remark);
        flush();
      } else if (!remark) await submit(action, current);
    } catch (error) {
      if (!isCurrent(current)) return;
      reportHandledError("web:voice_steer", error);
      if (remark) return;
      voice.unconfirmed(delegation);
      flush();
    }
  };

  const perform = (actions: VoiceAction[], current: string): void => {
    if (actions.length) {
      log.asked(asked ?? Infinity);
      asked = null;
    }
    for (const action of actions) {
      if (action.kind === "submit") void submit(action, current);
      else void steer(action, current);
    }
  };

  const checkThread = async (current: string): Promise<void> => {
    if (!isCurrent(current)) return;
    let runId: string | null = null;
    try {
      runId = (await activeRunForThread(threadRef)).runId;
    } catch (error) {
      reportHandledError("web:voice_active_run", error);
    }
    if (runId && !followed.has(runId)) await follow(runId, null, current);
  };

  const briefing = async (voicePrompts: VoicePrompts): Promise<string | null> => {
    const activeRun = activeRunForThread(threadRef).catch((error: unknown) => {
      reportHandledError("web:voice_briefing_active_run", error);
      return null;
    });
    let messages = spoken.map(({ user, text }) => ({ user, text }));
    if (!messages.length) {
      try {
        const id = opts.sessionId ? opts.sessionId() : ((await fetchSessionRow({ threadRef }))?.id ?? null);
        const items = id ? (await fetchTranscript(id, { tailTurns: TAIL_TURNS })).items : [];
        messages = itemsToMessages(items.filter((item) => spokenWords(item) === null))
          .filter((entry) => entry.role === "user" || entry.role === "assistant")
          .map((entry) => ({ user: entry.role === "user", text: messageText(entry) }));
      } catch (error) {
        reportHandledError("web:voice_briefing_history", error);
      }
    }
    return voiceBriefing(voicePrompts, messages, Boolean((await activeRun)?.runId));
  };

  const started = (): void => {
    const voice = bridge;
    if (phase !== "connecting" || !voice || !prompts) return;
    const current = revision;
    phase = "live";
    message = null;
    if (monitor) clearTimeout(monitor);
    monitor = null;
    ticker = setInterval(() => {
      if (!isCurrent(current)) return;
      perform(voice.tick(clock()), current);
      log.tick(clock());
      flush();
    }, 100);
    stopWatching = watchSessionState((event) => {
      if (event === null || (event.threadRef === threadRef && event.state === "working")) void checkThread(current);
    });
    void checkThread(current);
    voice.say(resuming ? prompts.resumed : prompts.greeting, null);
    flush();
    changed();
  };

  const receive = (data: unknown): void => {
    if (!peer) return;
    let event: VoiceEvent;
    try {
      const parsed: unknown = JSON.parse(String(data));
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("not an object");
      event = parsed as VoiceEvent;
    } catch (error) {
      reportHandledError("web:voice_event", error);
      return fail("Voice received an unreadable event.");
    }
    if (event.type === "session.closed") {
      message = event.reason === "expired" ? EXPIRED : closingStatus;
      return cleanup("ended");
    }
    if (stopping) return;
    if (event.type === "session.started") return started();
    if (event.type === "error") {
      const detail = event.error as { client_event_id?: unknown } | null | undefined;
      if (typeof detail?.client_event_id !== "string") {
        reportHandledError("web:voice_error", new Error(JSON.stringify(event.error)));
        return fail("Voice reported an error. Check QM before retrying a task.");
      }
      reportHandledError("web:voice_update_rejected", new Error(JSON.stringify(event.error)));
      return;
    }
    if (typeof event.type === "string" && event.type.endsWith("_transcript.delta") && !record(event)) return;
    if (bridge) perform(bridge.receive(event, clock()), revision);
    flush();
  };

  const finish = (reason = ENDED): void => {
    if ((phase !== "connecting" && phase !== "live") || stopping) return;
    closingStatus = reason;
    message = reason;
    stopping = true;
    for (const track of microphone?.getAudioTracks() ?? []) track.enabled = false;
    if (player) player.muted = true;
    if (phase === "live" && channel?.readyState === "open") {
      send({ type: "session.close" });
      const current = revision;
      phase = "ended";
      setMonitor(CLOSE_TIMEOUT_MS, () => {
        if (isCurrent(current)) fail("Voice ended. Final session confirmation was unavailable.");
      });
      changed();
    } else cleanup("ended");
  };

  const load = async (): Promise<void> => {
    try {
      const settings = await api<{ enabled?: boolean; prompts?: VoicePrompts }>("/api/voice");
      prompts = settings.prompts ?? null;
      enabled = settings.enabled === true && prompts !== null;
      loaded = true;
      if (!enabled && phase === "idle") message = "Voice is not enabled for this account.";
    } catch (error) {
      reportHandledError("web:voice_settings", error);
      message = errMessage(error);
    }
    changed();
  };

  const start = async (): Promise<void> => {
    if ((phase === "connecting" || phase === "live") && !stopping) return;
    if (!loaded) await load();
    const voicePrompts = prompts;
    if (!enabled || !voicePrompts) return;
    cleanup("connecting");
    const current = crypto.randomUUID();
    revision = current;
    session = new AbortController();
    const { signal } = session;
    closingStatus = ENDED;
    message = null;
    muted = false;
    submitting = 0;
    resuming = spoken.length > 0;
    log.begin();
    bridge = new VoiceBridge(voicePrompts);
    followed = new Set();
    changed();
    try {
      const stream = await openMicrophone();
      if (!isCurrent(current)) return stopStream(stream);
      microphone = stream;
      inputMeter = meterStream(stream);
      const connection = new RTCPeerConnection();
      peer = connection;
      for (const track of stream.getAudioTracks()) connection.addTrack(track, stream);
      connection.ontrack = (event) => {
        if (peer !== connection) return;
        const remote = event.streams[0] ?? new MediaStream([event.track]);
        player = new Audio();
        player.autoplay = true;
        player.srcObject = remote;
        void player.play().catch((error: unknown) => reportHandledError("web:voice_playback", error));
        outputMeter?.close();
        outputMeter = meterStream(remote);
      };
      connection.oniceconnectionstatechange = () => {
        if (peer === connection && connection.iceConnectionState === "failed")
          fail("Voice connection lost. QM tasks already started remain in your history.");
      };
      const events = connection.createDataChannel("oai-events");
      channel = events;
      events.onmessage = (event) => {
        if (channel === events) receive(event.data);
      };
      events.onclose = () => {
        if (channel === events) fail("Voice disconnected. QM tasks already started remain in your history.");
      };
      const gathered = iceGathered(connection, signal);
      await connection.setLocalDescription(await connection.createOffer());
      const briefingText = briefing(voicePrompts);
      const ready = await gathered;
      if (!isCurrent(current)) return;
      const sdp = connection.localDescription?.sdp;
      if (!sdp || !ready) throw new Error("Voice connection timed out. Try again.");
      const brief = await briefingText;
      if (!isCurrent(current)) return;
      const result = await api<{ transport: { sdp: string } }>("/api/voice/sessions", {
        method: "POST",
        body: JSON.stringify({ sdp, ...(brief ? { briefing: brief } : {}) }),
      });
      if (!isCurrent(current)) return;
      await connection.setRemoteDescription({ type: "answer", sdp: result.transport.sdp });
      if (!isCurrent(current) || phase !== "connecting") return;
      setMonitor(CONNECT_TIMEOUT_MS, () => {
        if (isCurrent(current) && phase === "connecting") fail("Voice did not connect. Try again.");
      });
    } catch (error) {
      if (!isCurrent(current)) return;
      if (!microphoneRefused(error)) reportHandledError("web:voice_start", error);
      fail(errMessage(error));
    }
  };

  return {
    get phase() {
      return phase;
    },
    get muted() {
      return muted;
    },
    get working() {
      return phase === "live" && (Boolean(bridge?.busy) || submitting > 0);
    },
    get message() {
      return message;
    },
    spoken: log,
    inputLevel: () => (muted ? 0 : (inputMeter?.level() ?? 0)),
    outputLevel: () => outputMeter?.level() ?? 0,
    load,
    start,
    finish: () => finish(),
    setMuted(mute) {
      if (mute === muted) return;
      muted = mute;
      for (const track of microphone?.getAudioTracks() ?? []) track.enabled = !mute;
      if (bridge) send(bridge.event(mute ? "session.input_audio.mute" : "session.input_audio.unmute"));
      flush();
      changed();
    },
    dispose() {
      disposed = true;
      finish();
      cleanup(phase === "failed" ? "failed" : "ended");
      spoken = [];
      spokenIds = new Set();
    },
  };
}
