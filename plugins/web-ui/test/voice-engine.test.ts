import { test } from "node:test";
import assert from "node:assert/strict";
import { browserEnv } from "./browser-env.ts";
import { VOICE_PROMPTS as P } from "../../chassis/src/voice-prompts.ts";
import type { VoiceCaption } from "../src/voice/spoken.ts";

type Handler = (url: URL, init: RequestInit | undefined) => Response | undefined;

const track = () => ({
  enabled: true,
  stopped: false,
  stop() {
    this.stopped = true;
  },
});

function fakeMedia(handler: Handler, micError?: DOMException) {
  const calls: Array<{ path: string; method: string; body: unknown; type: string | null }> = [];
  const tracks: Array<ReturnType<typeof track>> = [];
  const stream = () => {
    const audio = track();
    tracks.push(audio);
    return { getTracks: () => [audio], getAudioTracks: () => [audio] };
  };
  const fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), "http://localhost");
    const raw = init?.body;
    const body: unknown = typeof raw === "string" ? JSON.parse(raw) : raw;
    calls.push({
      path: url.pathname,
      method: init?.method ?? "GET",
      body,
      type: new Headers(init?.headers).get("content-type"),
    });
    return handler(url, init) ?? Response.json({ error: "not_found" }, { status: 404 });
  };
  const install = (window: Window) => {
    Object.defineProperty(window.navigator, "mediaDevices", {
      configurable: true,
      value: { getUserMedia: async () => (micError ? Promise.reject(micError) : stream()) },
    });
  };
  return { calls, tracks, fetch, install };
}

class FakeRecorder {
  static isTypeSupported = (type: string) => type === "audio/webm";
  state = "inactive";
  mimeType: string;
  ondataavailable: ((event: { data: Blob }) => void) | null = null;
  onstop: (() => void) | null = null;
  constructor(_stream: unknown, options: { mimeType: string }) {
    this.mimeType = `${options.mimeType};codecs=opus`;
  }
  start() {
    this.state = "recording";
  }
  stop() {
    this.state = "inactive";
    this.ondataavailable?.({ data: new Blob(["sound"], { type: this.mimeType }) });
    this.onstop?.();
  }
}

class FakeChannel {
  readyState = "open";
  sent: Array<Record<string, unknown>> = [];
  onmessage: ((event: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  send(data: string) {
    this.sent.push(JSON.parse(data));
  }
  close() {
    this.readyState = "closed";
  }
  deliver(event: Record<string, unknown>) {
    this.onmessage?.({ data: JSON.stringify(event) });
  }
}

class FakePeer extends EventTarget {
  static last: FakePeer;
  channel = new FakeChannel();
  localDescription: { sdp: string } | null = null;
  remote: { type: string; sdp: string } | null = null;
  iceGatheringState = "complete";
  iceConnectionState = "new";
  oniceconnectionstatechange: (() => void) | null = null;
  ontrack: unknown = null;
  closed = false;
  constructor() {
    super();
    FakePeer.last = this;
  }
  addTrack() {}
  createDataChannel(label: string) {
    assert.equal(label, "oai-events");
    return this.channel;
  }
  async createOffer() {
    return { type: "offer", sdp: "v=0\r\na=candidate:1 1 udp 1 127.0.0.1 9 typ host\r\n" };
  }
  async setLocalDescription(offer: { sdp: string }) {
    this.localDescription = offer;
  }
  async setRemoteDescription(answer: { type: string; sdp: string }) {
    this.remote = answer;
  }
  close() {
    this.closed = true;
  }
}

async function until(check: () => boolean): Promise<void> {
  for (let i = 0; i < 200 && !check(); i++) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.ok(check(), "condition never held");
}

async function setup(t: { after: (fn: () => Promise<void>) => void }, handler: Handler, micError?: DOMException) {
  const media = fakeMedia(handler, micError);
  const env = await browserEnv({ fetch: media.fetch });
  t.after(env.close);
  media.install(env.dom.window as unknown as Window);
  Object.assign(globalThis, { MediaRecorder: FakeRecorder, RTCPeerConnection: FakePeer, AudioContext: undefined });
  t.after(async () => {
    for (const key of ["MediaRecorder", "RTCPeerConnection", "AudioContext"]) Reflect.deleteProperty(globalThis, key);
  });
  return { media, env };
}

test("dictation records a format the server takes and returns its text or its own error", async (t) => {
  let reply: Response = Response.json({ text: " Ship it " });
  const { media, env } = await setup(t, (url) => (url.pathname === "/api/dictation" ? reply : undefined));
  const { createDictation, dictationSupported } = await env.vite.ssrLoadModule("/src/voice/dictation.ts");
  assert.equal(dictationSupported(), true);
  let changes = 0;
  const dictation = createDictation({ onChange: () => changes++ });
  await dictation.start();
  assert.equal(dictation.state.phase, "recording");
  assert.equal(dictation.level(), 0);
  assert.equal(await dictation.stop(), "Ship it");
  assert.deepEqual(dictation.state, { phase: "idle" });
  const upload = media.calls.find((call) => call.path === "/api/dictation")!;
  assert.equal(upload.method, "POST");
  assert.equal(upload.type, "audio/webm");
  assert.equal(await (upload.body as Blob).text(), "sound");
  assert.ok(media.tracks.every((audio) => audio.stopped));
  assert.ok(changes >= 4);

  reply = Response.json(
    { error: "dictation_unavailable", message: "Could not transcribe the recording. Please try again." },
    { status: 503 },
  );
  await dictation.start();
  assert.equal(await dictation.stop(), null);
  assert.deepEqual(dictation.state, {
    phase: "error",
    message: "Could not transcribe the recording. Please try again.",
  });

  reply = Response.json({ error: "empty_audio" }, { status: 400 });
  await dictation.start();
  assert.equal(await dictation.stop(), null);
  assert.deepEqual(dictation.state, { phase: "error", message: "No speech was detected. Try recording again." });
});

test("dictation explains a blocked microphone", async (t) => {
  const { env } = await setup(t, () => undefined, new DOMException("denied", "NotAllowedError"));
  const { createDictation } = await env.vite.ssrLoadModule("/src/voice/dictation.ts");
  const dictation = createDictation({ onChange: () => {} });
  await dictation.start();
  assert.equal(dictation.state.phase, "error");
  assert.ok(dictation.state.message.includes("Allow the microphone"));
});

test("a voice call hands a spoken request to the open conversation and speaks the result", async (t) => {
  const { media, env } = await setup(t, (url, init) => {
    if (url.pathname === "/api/voice")
      return Response.json({
        enabled: true,
        voice: "marin",
        voices: [{ id: "marin", name: "Marin", description: "Warm" }],
        prompts: P,
      });
    if (url.pathname === "/api/voice/sessions")
      return Response.json({ transport: { sdp: "v=0\r\nanswer" } }, { status: 201 });
    if (url.pathname === "/api/runs/active") return Response.json({ runId: null, run: null });
    if (url.pathname === "/api/turn") return Response.json({ status: "queued", runId: `run${(turns += 1)}` });
    if (url.pathname === "/api/runs/run1")
      return Response.json({
        status: "done",
        result: { status: "ok", reply: "Sent [the note](https://example.com/n)." },
      });
    if (url.pathname === "/api/runs/run2")
      return Response.json({ status: "done", result: { status: "ok", reply: "The meeting is at noon." } });
    if (url.pathname === "/api/voice/spoken") {
      const { runId } = JSON.parse(String(init?.body)) as { runId?: string };
      return Response.json({ seq: 9, runId: runId ?? null }, { status: 201 });
    }
    return undefined;
  });
  let turns = 0;
  const { createVoiceCall, voiceCallSupported } = await env.vite.ssrLoadModule("/src/voice/call.ts");
  assert.equal(voiceCallSupported(), true);
  let sessionId: string | null = null;
  const call = createVoiceCall({
    threadRef: "web:dana:t1",
    scopeId: "personal:dana",
    sessionId: () => sessionId,
    onChange: () => {},
  });
  await call.load();
  await call.start();
  const peer = FakePeer.last;
  const offer = media.calls.find((entry) => entry.path === "/api/voice/sessions")!;
  assert.deepEqual(offer.body, { sdp: peer.localDescription!.sdp });
  assert.deepEqual(peer.remote, { type: "answer", sdp: "v=0\r\nanswer" });
  assert.equal(call.phase, "connecting");

  peer.channel.deliver({ type: "session.started" });
  assert.equal(call.phase, "live");
  assert.equal(peer.channel.sent.at(-1)!.content, P.greeting);

  const say = (delta: string, at: number) =>
    peer.channel.deliver({ type: "session.output_transcript.delta", delta, start_ms: at, end_ms: at + 100 });
  const hear = (delta: string, at: number) =>
    peer.channel.deliver({ type: "session.input_transcript.delta", delta, start_ms: at, end_ms: at + 100 });
  const stored = () => media.calls.filter((entry) => entry.path === "/api/voice/spoken").map((entry) => entry.body);
  const captions = () => (call.spoken.captions() as VoiceCaption[]).map((caption) => [caption.text, caption.seq]);
  sessionId = "s1";
  peer.channel.deliver({
    type: "session.input_transcript.delta",
    delta: "Email the team",
    start_ms: 0,
    end_ms: 600,
    event_id: "e1",
  });
  peer.channel.deliver({ type: "session.delegation.created", offset_ms: 600, delegation: { id: "d1" } });
  say("Sure, sending", 700);
  await until(() => peer.channel.sent.some((event) => event.content === "Sent the note."));
  const turn = media.calls.find((entry) => entry.path === "/api/turn")!.body as Record<string, unknown>;
  assert.equal(turn.text, P.request + "Email the team" + P.spokenNote);
  assert.equal(turn.displayText, "Email the team");
  assert.equal(turn.threadRef, "web:dana:t1");
  assert.equal(turn.scopeId, "personal:dana");
  assert.equal(turn.fastMode, true);
  assert.match(String(turn.idempotencyKey), /^voice-[0-9a-f]{64}$/);
  assert.equal(peer.channel.sent.find((event) => event.content === "Sent the note.")!.delegation_id, "d1");
  assert.equal(call.working, false);

  assert.equal(call.spoken.mutes("run1"), false);
  say("Your note is sent.", 900);
  await until(() => captions()[0]?.[1] === 9);
  assert.deepEqual(captions(), [["Sure, sending", 9]]);
  assert.deepEqual(stored(), [{ threadRef: "web:dana:t1", text: "Sure, sending", before: "run1" }]);

  hear("When is the meeting", 2000);
  peer.channel.deliver({ type: "session.delegation.created", offset_ms: 2100, delegation: { id: "d2" } });
  say("On it.", 2500);
  await until(() => peer.channel.sent.some((event) => event.content === "The meeting is at noon."));
  assert.equal(call.spoken.mutes("run2"), true);
  say("It's", 3000);
  const placed = () => (call.spoken.captions() as VoiceCaption[]).map((caption) => [caption.text, caption.before]);
  assert.deepEqual(placed().at(-1), ["It's", null]);
  say(" at noon.", 3100);
  say("Sharp,", 3400);
  say(" as", 3500);
  assert.deepEqual(placed().slice(1), [
    ["On it.", "run2"],
    ["It's at noon. Sharp, as", null],
  ]);
  hear("[cough]", 3600);
  say(" planned", 3700);
  say(".", 3900);
  assert.deepEqual(captions().at(-1), ["It's at noon. Sharp, as planned.", null]);
  await until(() => captions()[1]![1] === 9);
  assert.deepEqual(stored()[1], { threadRef: "web:dana:t1", text: "On it.", before: "run2" });
  hear("Thanks", 4000);
  say("Anytime.", 4200);
  await until(() => stored().length === 3);
  assert.deepEqual(stored()[2], { threadRef: "web:dana:t1", text: "It's at noon. Sharp, as planned.", runId: "run2" });

  call.setMuted(true);
  assert.equal(peer.channel.sent.at(-1)!.type, "session.input_audio.mute");
  assert.equal(media.tracks[0]!.enabled, false);
  call.finish();
  assert.equal(peer.channel.sent.at(-1)!.type, "session.close");
  assert.equal(call.phase, "ended");
  peer.channel.deliver({ type: "session.closed" });
  assert.equal(call.message, "Conversation ended. QM tasks remain in your history.");
  assert.ok(peer.closed && media.tracks[0]!.stopped);
  await until(() => stored().length === 4);
  assert.deepEqual(stored()[3], { threadRef: "web:dana:t1", text: "Anytime." });
  assert.equal(call.spoken.mutes("run2"), true);
});

test("a dropped voice connection fails with its reason and a restart resumes the conversation", async (t) => {
  const { env } = await setup(t, (url) => {
    if (url.pathname === "/api/voice") return Response.json({ enabled: true, voice: "marin", voices: [], prompts: P });
    if (url.pathname === "/api/voice/sessions") return Response.json({ transport: { sdp: "v=0" } }, { status: 201 });
    if (url.pathname === "/api/runs/active") return Response.json({ runId: null, run: null });
    return undefined;
  });
  const { createVoiceCall } = await env.vite.ssrLoadModule("/src/voice/call.ts");
  const call = createVoiceCall({ threadRef: "web:dana:t2", onChange: () => {} });
  await call.start();
  const first = FakePeer.last;
  first.channel.deliver({ type: "session.started" });
  first.channel.deliver({ type: "session.input_transcript.delta", delta: "Hello", start_ms: 0, end_ms: 300 });
  first.iceConnectionState = "failed";
  first.oniceconnectionstatechange!();
  assert.equal(call.phase, "failed");
  assert.equal(call.message, "Voice connection lost. QM tasks already started remain in your history.");
  assert.ok(first.closed);

  await call.start();
  const second = FakePeer.last;
  assert.notEqual(second, first);
  second.channel.deliver({ type: "session.started" });
  assert.equal(second.channel.sent.at(-1)!.content, P.resumed);
  second.channel.deliver({ type: "session.closed", reason: "expired" });
  assert.equal(
    call.message,
    "Conversation ended: the voice session reached its time limit. QM tasks remain in your history.",
  );
  call.dispose();
  assert.ok(second.closed);
});
