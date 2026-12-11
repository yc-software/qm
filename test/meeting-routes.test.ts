import { test } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import type { App } from "../src/api/app-types.ts";
import type { ServerDeps } from "../src/api/deps.ts";
import { calendarAgenda, calendarEventAt, upcomingMeeting } from "../src/api/meeting-calendar.ts";
import { recorderLive } from "../src/api/routes/meetings.ts";
import { createServer } from "../src/api/server.ts";
import type { NewItem } from "../src/sessions/items.ts";
import type { Meeting, NewMeeting } from "../src/sessions/session-meetings.ts";
import { personalScope, type TurnRequest } from "../src/types.ts";
import { testCore } from "./support/build-app.ts";
import { TEST_TENANT } from "./support/test-tenant.ts";
import { browserImpersonationCookie, browserSessionCookie, browserSessionDeps } from "./support/browser-session.ts";

const id = "6f1c2a4e-0b7d-4c55-9a8e-3d2f1e0c9b8a";
const thread = `web:alice:meeting:${id}`;
const flagged = new Set<string>();
const turns: TurnRequest[] = [];
const appended: NewItem[] = [];
const runs = new Map<
  string,
  { id: string; status: string; createdAt: number; result: { reply?: string; status?: string }; request: TurnRequest }
>();
const meetings = new Map<string, Meeting>();
const meeting = () => meetings.get(id)!;
const updates: [string, string, unknown][] = [];
const titles: (string | undefined)[] = [];
const participants: string[][] = [];
let googleToken: string | null = "google-token";
let pending = false;

const at = (h: number, m: number) => new Date(Date.UTC(2026, 10, 23, h, m)).toISOString();
const calendarItems = [
  { summary: "Offsite", start: { date: "2026-11-23" }, end: { date: "2026-11-24" } },
  { summary: "Heads down", start: { dateTime: at(17, 30) }, end: { dateTime: at(19, 0) } },
  {
    summary: "Weekly sync",
    description: "Agenda: churn",
    start: { dateTime: at(18, 0) },
    end: { dateTime: at(18, 30) },
    attendees: [
      { email: "Alice@example.com", self: true, responseStatus: "accepted" },
      { email: "dana@example.com", displayName: "Dana Kowalczyk", responseStatus: "accepted" },
      { email: "bot@example.com" },
      { email: "pat@outside.com", displayName: "Pat" },
      { email: "room@resource.calendar.google.com", resource: true },
    ],
  },
  {
    summary: "Skipped",
    start: { dateTime: at(18, 0) },
    end: { dateTime: at(19, 0) },
    attendees: [{ email: "alice@example.com", self: true, responseStatus: "declined" }, { email: "x@example.com" }],
  },
];

const members: Record<string, { principalId: string; displayName: string; isBot?: boolean }> = {
  "dana@example.com": { principalId: "dana", displayName: "Dana K." },
  "bot@example.com": { principalId: "bot", displayName: "Bot", isBot: true },
  "alice@example.com": { principalId: "alice", displayName: "Alice" },
};
const directoryLookups: string[][] = [];
const app = {
  directoryMembersFor: async (emails: readonly string[]) => {
    directoryLookups.push([...emails]);
    return new Map(emails.filter((email) => members[email]).map((email) => [email, members[email]]));
  },
  spawnSession: async (_user: string, opts: { threadRef?: string; title?: string }) => {
    assert.equal(opts.threadRef, thread);
    titles.push(opts.title);
    return { session: { id: "meeting-session", title: opts.title } };
  },
  updateSession: async (sessionId: string, actor: { actorId: string }, patch: unknown) => {
    updates.push([sessionId, actor.actorId, patch]);
    return { id: sessionId };
  },
  turn: async (req: TurnRequest) => {
    turns.push(req);
    runs.set(req.idempotencyKey!, {
      id: req.idempotencyKey!,
      status: "running",
      createdAt: Date.now(),
      result: { reply: "Weekly sync with Dana Kowalczyk" },
      request: req,
    });
    return { status: "queued", runId: req.idempotencyKey };
  },
} as unknown as App;

const deps = {
  ...testCore(),
  signingSecret: "meeting-route-signing-secret-0123456789",
  replayDedupe: { claim: async () => true },
  ...browserSessionDeps,
  admin: { adminStatusOf: async () => ({ isAdmin: true }) },
  openaiApiKey: "meeting-test-key",
  featureFlags: { enabled: async (name: string, scope: string) => flagged.has(`${name}:${scope}`) },
  keychain: {
    connectorAccessToken: async (host: string, owner: string, kind?: string) =>
      host === "www.googleapis.com" && owner === "alice" && kind === "personal" ? googleToken : null,
  },
  sessions: {
    getMeeting: async (_tenant: unknown, meetingId: string) => meetings.get(meetingId) ?? null,
    openMeeting: async (_tenant: unknown, opened: NewMeeting) => {
      if (!meetings.has(opened.id))
        meetings.set(opened.id, { ...opened, threadRef: thread, notes: {}, checkInSlot: 0 });
      return meetings.get(opened.id)!;
    },
    meetingRan: async (_tenant: unknown, meetingId: string, step: "start" | "stop", runId: string) => {
      meetings.get(meetingId)![step === "start" ? "startRunId" : "stopRunId"] ??= runId;
    },
    meetingSeen: async (_tenant: unknown, meetingId: string, at: number) => {
      const seen = meetings.get(meetingId)!;
      if (seen.endedAt !== undefined) return false;
      seen.lastSeenAt = Math.max(seen.lastSeenAt, at);
      return true;
    },
    claimCheckIn: async (_tenant: unknown, meetingId: string, slot: number) => {
      const meeting = meetings.get(meetingId)!;
      if (meeting.endedAt !== undefined || meeting.checkInSlot >= slot) return false;
      meeting.checkInSlot = slot;
      return true;
    },
    endMeeting: async (_tenant: unknown, meetingId: string, at: number) => (meetings.get(meetingId)!.endedAt ??= at),
    saveMeetingNotes: async (_tenant: unknown, meetingId: string, person: string, notes: string) => {
      const saved = meetings.get(meetingId)!.notes;
      if (notes) saved[person] = notes;
      else delete saved[person];
    },
    getForParticipant: async (sessionId: string, who: string) =>
      sessionId === "meeting-session" && participants.some(([, ...members]) => members.includes(who))
        ? { id: sessionId }
        : null,
    addMeetingAttendees: async (_tenant: unknown, sessionId: string, who: string[]) => {
      meeting().sharedAt ??= Date.now();
      if (!participants.length) participants.push([sessionId, ...who]);
    },
    getItems: async (_session: string, opts?: { sinceSeq?: number }) =>
      appended.map((item, seq) => ({ ...item, seq, createdAt: 0 })).slice(opts?.sinceSeq ?? 0),
    appendDelivery: async (_writer: unknown, item: NewItem) => {
      if (appended.some((seen) => seen.externalId === item.externalId)) return false;
      appended.push(item);
      return true;
    },
  },
  runs: {
    get: async (key: string) => runs.get(key) ?? null,
    waitFor: async (key: string) => runs.get(key),
    inFlightForThread: async () => (pending ? [{ status: "pending" }] : []),
    list: async (opts: { surface?: string }) =>
      [...runs.values()].filter((run) => run.request.surface === opts.surface).reverse(),
  },
};
const server = createServer(app, deps as unknown as ServerDeps);
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
test.after(() => server.close());
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
const headers = { cookie: browserSessionCookie("alice"), origin: browserSessionDeps.portalUrl };
const post = (path: string, body: unknown, extra: Record<string, string> = { "content-type": "application/json" }) =>
  fetch(`${base}${path}`, { method: "POST", headers: { ...headers, ...extra }, body: JSON.stringify(body) });

test("the recorder stays off until the person's flag is on, and while impersonating", async () => {
  const enabled = async (cookie: string) =>
    ((await (await fetch(`${base}/api/meetings`, { headers: { cookie } })).json()) as { enabled: boolean }).enabled;
  assert.equal(await enabled(headers.cookie), false);
  assert.equal((await post("/api/meetings", { id, startedAt: 1, timezone: "UTC" })).status, 404);
  flagged.add(`meeting_recorder:${personalScope("alice")}`);
  assert.equal(await enabled(headers.cookie), true);
  assert.equal(await enabled(`${headers.cookie}; ${browserImpersonationCookie("alice", "bob")}`), false);
});

test("a meeting opens with a brief, stores speech once as overheard lines, checks in, and is written up", async (t) => {
  flagged.add(`meeting_recorder:${personalScope("alice")}`);
  const prompts: unknown[] = [];
  const realFetch = globalThis.fetch;
  const spoken = ["Dana said revenue tripled.", ""];
  t.mock.method(globalThis, "fetch", async (url: string | URL, init?: RequestInit) => {
    if (String(url).startsWith("https://www.googleapis.com/calendar/v3/calendars/primary/events?"))
      return Response.json({ items: calendarItems });
    if (!String(url).startsWith("https://api.openai.com/")) return realFetch(url, init);
    prompts.push((await new Response(init!.body, { headers: init!.headers }).formData()).get("prompt"));
    return Response.json({ text: spoken.shift() ?? "" });
  });
  const start = await post("/api/meetings", {
    id,
    startedAt: Date.UTC(2026, 10, 23, 18, 2),
    app: "Zoom",
    timezone: "America/Los_Angeles",
  });
  assert.deepEqual(
    [start.status, await start.json()],
    [201, { path: "/s/meeting-session", prompt: "Weekly sync with Dana Kowalczyk" }],
  );
  assert.deepEqual(
    [turns[0]!.origin, turns[0]!.displayText, turns[0]!.conversation.threadRef, Boolean(turns[0]!.conversationHeader)],
    [{ kind: "human" }, "Recording started · Zoom · 10:02 AM", thread, true],
  );
  assert.deepEqual([titles, participants], [["Weekly sync"], []]);
  assert.deepEqual(directoryLookups, [["alice@example.com", "dana@example.com", "bot@example.com", "pat@outside.com"]]);
  assert.match(turns[0]!.text, /"title":"Weekly sync","time":"10:00 AM to 10:30 AM"/);
  assert.match(turns[0]!.text, /Dana Kowalczyk <dana@example.com> accepted/);
  assert.equal(turns[0]!.conversationHeader!.includes("private email"), false);
  const before = (await (await fetch(`${base}/api/meetings/${id}`, { headers })).json()) as { shareable: string[] };
  assert.deepEqual(before.shareable, ["Dana Kowalczyk"]);
  flagged.add(`meeting_recorder:${personalScope("dana")}`);
  const denied = await post(
    `/api/meetings/${id}/share`,
    {},
    { cookie: browserSessionCookie("dana", { t: TEST_TENANT }), origin: browserSessionDeps.portalUrl },
  );
  assert.equal(denied.status, 404);
  assert.equal((await post(`/api/meetings/${id}/share`, {})).status, 200);
  assert.equal((await post(`/api/meetings/${id}/share`, {})).status, 200);
  assert.deepEqual(participants, [["meeting-session", "dana"]]);
  const after = (await (await fetch(`${base}/api/meetings/${id}`, { headers })).json()) as { shareable: string[] };
  assert.deepEqual(after.shareable, []);
  assert.match((await import("../src/api/meeting-header.ts")).meetingHeader(meeting()), /private email/);
  pending = true;
  const speech = (at: number) =>
    post(`/api/meetings/${id}/speech?speaker=others&at=${at}`, "audio", { "content-type": "audio/webm" });
  assert.deepEqual(await (await speech(1_795_000_000_000)).json(), {
    text: "Dana said revenue tripled.",
    prompt: "Weekly sync with Dana Kowalczyk\nDana said revenue tripled.",
  });
  assert.equal(String(prompts[0]).includes("Dana Kowalczyk"), true);
  assert.deepEqual(appended, [
    {
      kind: "UserMessage",
      externalId: "1795000000.000:others",
      text: "Dana said revenue tripled.",
      body: { overheard: true, speakerId: "others", name: "Others" },
    },
  ]);
  assert.equal(turns.length, 1);
  pending = false;
  assert.deepEqual(await (await speech(1_795_000_005_000)).json(), {
    text: "",
    prompt: "Weekly sync with Dana Kowalczyk\nDana said revenue tripled.",
  });
  spoken.push("Dana said revenue tripled.");
  await speech(1_795_000_000_000);
  assert.equal(appended.length, 1);
  spoken.push("And margins are flat.");
  await speech(1_795_000_010_000);
  assert.deepEqual(
    [turns[1]!.surface, turns[1]!.origin, turns[1]!.deliveryTarget, turns[1]!.skipMemory],
    ["meeting", { kind: "automation" }, undefined, true],
  );
  assert.deepEqual(
    [turns[1]!.text, turns[1]!.replyOptional, turns[0]!.replyOptional],
    ["Meeting check-in.", true, true],
  );
  assert.match(turns[0]!.conversationHeader!, /periodically sends a turn that says only "Meeting check-in\."/);
  assert.match(turns[1]!.conversationHeader!, /private email/);
  spoken.push("Costs are up.");
  await speech(1_795_000_015_000);
  assert.equal(turns.length, 2);
  const stop = await post(`/api/meetings/${id}/stop`, { endedAt: Date.UTC(2026, 10, 23, 18, 47) });
  assert.equal(stop.status, 202);
  assert.deepEqual(
    [turns[2]!.origin, turns[2]!.displayText, turns[0]!.skipMemory, turns[2]!.skipMemory],
    [{ kind: "human" }, "Recording stopped · 10:47 AM", true, true],
  );
  spoken.push("One more thing.");
  await speech(1_795_000_020_000);
  assert.equal(turns.length, 3);
});

test("a segment OpenAI rejects is dropped, and a refused key ends the recording", async (t) => {
  const realFetch = globalThis.fetch;
  const statuses = [400, 401];
  t.mock.method(globalThis, "fetch", async (url: string | URL, init?: RequestInit) =>
    String(url).startsWith("https://api.openai.com/")
      ? Response.json({ error: { code: "rejected" } }, { status: statuses.shift() })
      : realFetch(url, init),
  );
  const speech = () => post(`/api/meetings/${id}/speech?speaker=me&at=1`, "audio", { "content-type": "audio/webm" });
  assert.deepEqual([(await speech()).status, (await speech()).status], [422, 403]);
  assert.equal((await post(`/api/meetings/${"-".repeat(36)}/stop`, { endedAt: 1 })).status, 400);
});

test("text transcribed on the Mac is stored without an OpenAI key, which audio still needs", async (t) => {
  const keyless = createServer(app, { ...deps, openaiApiKey: undefined } as unknown as ServerDeps);
  await new Promise<void>((resolve) => keyless.listen(0, "127.0.0.1", resolve));
  t.after(() => keyless.close());
  const speech = (body: unknown, type = "application/json") =>
    fetch(
      `http://127.0.0.1:${(keyless.address() as AddressInfo).port}/api/meetings/${id}/speech?speaker=me&at=1795000030000`,
      { method: "POST", headers: { ...headers, "content-type": type }, body: JSON.stringify(body) },
    );
  const reply = (await (await speech({ text: " Margins are flat. " })).json()) as { text: string; prompt: string };
  assert.deepEqual([reply.text, appended.at(-1)!.text], ["Margins are flat.", "Margins are flat."]);
  assert.equal(reply.prompt.endsWith("\nMargins are flat."), true);
  const refused = await speech("audio", "audio/webm");
  assert.deepEqual([(await speech({})).status, refused.status], [400, 403]);
  assert.equal(((await refused.json()) as { error: string }).error, "transcription_unavailable");
});

test("an opted-in WebM segment is transcribed by Gemini and stored as a regular meeting line", async (t) => {
  const address = "https://generativelanguage.googleapis.com/v1beta/interactions";
  const realFetch = globalThis.fetch;
  const calls: RequestInit[] = [];
  const log = t.mock.method(console, "error", () => {});
  t.mock.method(globalThis, "fetch", async (url: string | URL, init?: RequestInit) => {
    if (String(url) !== address) return realFetch(url, init);
    calls.push(init!);
    if (calls.length === 2)
      return Response.json(
        {
          error: {
            status: "RESOURCE_EXHAUSTED",
            details: [{ reason: "RATE_LIMIT_EXCEEDED" }],
            message: "Private audio",
          },
        },
        { status: 429, headers: { "retry-after": "3" } },
      );
    if (calls.length === 3) return Response.json({ status: "failed", steps: [{ text: "Private transcript" }] });
    if (calls.length === 4) return new Response('"Private transcript');
    if (calls.length === 5)
      return new Response(
        new ReadableStream({
          start: (controller) => controller.enqueue(new TextEncoder().encode('"Private transcript')),
          pull: () => {
            throw new TypeError("Private cause");
          },
        }),
      );
    return Response.json({
      status: "completed",
      steps: [{ type: "model_output", content: [{ type: "text", text: "On the record." }] }],
    });
  });
  const gemini = createServer(app, {
    ...deps,
    openaiApiKey: undefined,
    geminiApiKey: "gemini-test-key",
  } as unknown as ServerDeps);
  await new Promise<void>((resolve) => gemini.listen(0, "127.0.0.1", resolve));
  t.after(() => gemini.close());
  const root = `http://127.0.0.1:${(gemini.address() as AddressInfo).port}/api/meetings`;
  assert.deepEqual(await (await fetch(root, { headers })).json(), { enabled: true, geminiTranscription: true });
  const upload = (root: string) =>
    fetch(`${root}/${id}/speech/gemini?speaker=me&at=1795000031000`, {
      method: "POST",
      headers: { ...headers, "content-type": "audio/webm;codecs=opus" },
      body: "audio",
    });
  assert.equal((await upload(`${base}/api/meetings`)).status, 403);
  const result = (await (await upload(root)).json()) as { text: string };
  assert.equal(result.text, "On the record.");
  assert.deepEqual(JSON.parse(String(calls[0]!.body)), {
    model: "gemini-transcribe-1",
    store: false,
    input: [{ type: "audio", mime_type: "audio/webm", data: "YXVkaW8=" }],
    generation_config: { transcription_config: { mode: { type: "verbatim" } } },
  });
  assert.equal(new Headers(calls[0]!.headers).get("x-goog-api-key"), "gemini-test-key");
  assert.equal(appended.at(-1)?.text, "On the record.");
  const delayed = await upload(root);
  assert.deepEqual(
    [delayed.status, delayed.headers.get("retry-after"), (await upload(root)).status, (await upload(root)).status],
    [429, "3", 422, 422],
  );
  const beforeInterrupted = appended.length;
  const interrupted = await upload(root);
  assert.equal(interrupted.status, 503);
  assert.equal(((await interrupted.json()) as { error: string }).error, "dictation_unavailable");
  assert.equal(appended.length, beforeInterrupted);
  const diagnostics = log.mock.calls.map((call) => call.arguments.join(" ")).join("\n");
  assert.match(diagnostics, /RESOURCE_EXHAUSTED.*RATE_LIMIT_EXCEEDED/);
  assert.match(diagnostics, /"issue":\{"code":"invalid_value","path":\["status"\]\}/);
  assert.match(diagnostics, /Gemini returned invalid JSON/);
  assert.match(diagnostics, /Gemini response could not be read <- TypeError/);
  assert.doesNotMatch(diagnostics, /Private audio|Private transcript|Private cause|YXVkaW8=|gemini-test-key/);
});

test("the meeting note carries the brief, lines heard, flags and the person's notes into the write-up", async () => {
  const put = (notes: unknown) =>
    fetch(`${base}/api/meetings/${id}/notes`, {
      method: "PUT",
      headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify({ notes }),
    });
  assert.equal((await put(7)).status, 400);
  await put("Ask about churn");
  await put(" Ask about churn and hiring ");
  assert.deepEqual(meeting().notes, { alice: "Ask about churn and hiring" });
  const checkIn = (slot: number, status: string, reply: string) =>
    runs.set(`${thread}:check-in:${slot}`, {
      id: String(slot),
      status: "done",
      createdAt: slot,
      result: { status, reply },
      request: { surface: "meeting" } as TurnRequest,
    });
  checkIn(1, "ok", "Revenue doubled, not tripled.");
  checkIn(2, "silent", "");
  await post(`/api/meetings/${id}/stop`, { endedAt: Date.UTC(2026, 10, 23, 18, 48) });
  assert.equal(turns.at(-1)!.text.endsWith("build the write-up around them:\nAsk about churn and hiring"), true);
  const read = async (after = -1) =>
    (await (await fetch(`${base}/api/meetings/${id}?after=${after}`, { headers })).json()) as Record<string, unknown[]>;
  const note = await read();
  assert.deepEqual(
    [note.app, note.calendar, note.event, note.brief, note.notes, note.flags, note.writing, note.transcript![0]],
    [
      "Zoom",
      "found",
      {
        title: "Weekly sync",
        attendees: [
          { name: "Alice", email: "alice@example.com", member: true },
          { name: "Dana Kowalczyk", email: "dana@example.com", member: true },
          { name: "bot@example.com", email: "bot@example.com", member: false },
          { name: "Pat", email: "pat@outside.com", member: false },
        ],
      },
      "Weekly sync with Dana Kowalczyk",
      "Ask about churn and hiring",
      [{ at: 1, text: "Revenue doubled, not tripled." }],
      true,
      { seq: 0, at: 1_795_000_000_000, speaker: "others", text: "Dana said revenue tripled." },
    ],
  );
  assert.deepEqual((await read(appended.length - 1)).transcript, []);
});

test("a discarded recording is archived and not written up", async () => {
  const before = turns.length;
  const stop = await post(`/api/meetings/${id}/stop`, { endedAt: Date.UTC(2026, 10, 23, 18, 49), discard: true });
  assert.equal(stop.status, 202);
  assert.equal(turns.length, before);
  assert.deepEqual(updates, [["meeting-session", "alice", { archived: true }]]);
});

test("a brief QM found nothing for stays hidden instead of explaining", async () => {
  const started = runs.get(`${thread}:start`)!;
  const read = async () =>
    (await (await fetch(`${base}/api/meetings/${id}`, { headers })).json()) as { brief: unknown; briefing: unknown };
  assert.deepEqual(await read().then((n) => [n.brief, n.briefing]), ["Weekly sync with Dana Kowalczyk", true]);
  started.status = "done";
  started.result = { status: "silent", reply: "" };
  assert.deepEqual(await read().then((n) => [n.brief, n.briefing]), [null, false]);
});

test("an attendee shared into the meeting reads the whole note and keeps their own notes, but cannot run it", async () => {
  flagged.add(`meeting_recorder:${personalScope("dana")}`);
  const dana = { cookie: browserSessionCookie("dana", { t: TEST_TENANT }), origin: browserSessionDeps.portalUrl };
  const bob = { cookie: browserSessionCookie("bob", { t: TEST_TENANT }), origin: browserSessionDeps.portalUrl };
  flagged.add(`meeting_recorder:${personalScope("bob")}`);
  assert.equal((await fetch(`${base}/api/meetings/${id}`, { headers: bob })).status, 404);
  const note = (await (await fetch(`${base}/api/meetings/${id}`, { headers: dana })).json()) as Record<string, unknown>;
  assert.deepEqual([note.calendar, (note.event as { title: string }).title, note.notes], [null, "Weekly sync", ""]);
  const put = await fetch(`${base}/api/meetings/${id}/notes`, {
    method: "PUT",
    headers: { ...dana, "content-type": "application/json" },
    body: JSON.stringify({ notes: "Dana's own" }),
  });
  assert.equal(put.status, 200);
  assert.deepEqual(Object.keys(meeting().notes), ["alice", "dana"]);
  const stop = await fetch(`${base}/api/meetings/${id}/stop`, {
    method: "POST",
    headers: { ...dana, "content-type": "application/json" },
    body: JSON.stringify({ endedAt: 1 }),
  });
  assert.equal(stop.status, 404);
});

test("the write-up's follow-ups are listed apart from it, for the person who recorded it", async () => {
  const stopped = runs.get(`${thread}:stop`)!;
  const followUp = {
    id: "send-deck",
    title: "Send Dana the churn deck",
    prompt: "Let's send Dana the deck.",
    icon: "📊",
  };
  stopped.status = "done";
  stopped.result = { status: "ok", reply: `Summary\n\n\`\`\`followups\n${JSON.stringify([followUp])}\n\`\`\`` };
  const dana = { cookie: browserSessionCookie("dana", { t: TEST_TENANT }), origin: browserSessionDeps.portalUrl };
  const read = async (who: Record<string, string>) =>
    (await (await fetch(`${base}/api/meetings/${id}`, { headers: who })).json()) as Record<string, unknown>;
  assert.deepEqual(await read(headers).then((n) => [n.writeup, n.followUps]), ["Summary", [followUp]]);
  assert.deepEqual(await read(dana).then((n) => [n.writeup, n.followUps]), ["Summary", []]);
  stopped.result = { status: "ok", reply: "Summary\n```followups\nnot json\n```" };
  assert.deepEqual(await read(headers).then((n) => [n.writeup, n.followUps]), [stopped.result.reply, []]);
});

test("the Mac app can name the calendar event under way when it detects a meeting", async (t) => {
  const realFetch = globalThis.fetch;
  const now = Date.now();
  t.mock.method(globalThis, "fetch", async (url: string | URL, init?: RequestInit) =>
    String(url).startsWith("https://www.googleapis.com/")
      ? Response.json({
          items: [
            {
              summary: "Board call",
              start: { dateTime: new Date(now - 60_000).toISOString() },
              end: { dateTime: new Date(now + 60_000).toISOString() },
            },
          ],
        })
      : realFetch(url, init),
  );
  const lookup = async () =>
    (await (await fetch(`${base}/api/meeting-calendar`, { headers })).json()) as { title: unknown; next: unknown };
  const title = async () => (await lookup()).title;
  assert.equal(await title(), "Board call");
  assert.equal((await lookup()).next, null);
  googleToken = null;
  assert.equal(await title(), null);
  googleToken = "google-token";
});

test("without a calendar connection the start turn ends silently and the note offers the connection", async () => {
  googleToken = null;
  meetings.delete(id);
  runs.delete(`${thread}:start`);
  await post("/api/meetings", { id, startedAt: Date.UTC(2026, 10, 23, 18, 2), timezone: "America/Los_Angeles" });
  assert.equal(titles.at(-1), "Meeting · Nov 23, 10:02 AM");
  assert.match(
    turns.at(-1)!.text,
    /No calendar event matches it, so there is nothing to brief: end with finish_silently/,
  );
  assert.equal(turns.at(-1)!.conversationHeader?.includes("calendar invite"), false);
  const note = (await (await fetch(`${base}/api/meetings/${id}`, { headers })).json()) as Record<string, unknown>;
  assert.deepEqual([note.calendar, note.event, note.brief, note.briefing], ["not_connected", null, null, false]);
});

test("the calendar match takes the event under way with other people, skipping declined, all-day and cancelled ones", async () => {
  const now = Date.parse(at(18, 2));
  const google = (status: number, items: unknown[] = calendarItems) =>
    (async () => Response.json({ items }, { status })) as unknown as typeof fetch;
  assert.deepEqual(await calendarEventAt(null, now, google(200)), { calendar: "not_connected" });
  assert.deepEqual(await calendarEventAt("t", now, google(401)), { calendar: "not_connected" });
  assert.deepEqual(await calendarEventAt("t", now, google(403)), { calendar: "not_connected" });
  await assert.rejects(calendarEventAt("t", now, google(500)), /Google Calendar answered 500/);
  const found = await calendarEventAt("t", now, google(200));
  assert.equal(found.calendar === "found" && found.event.title, "Weekly sync");
  assert.equal(found.calendar === "found" && found.event.attendees.length, 4);
  const soon = { summary: "Intro", start: { dateTime: at(18, 10) }, end: { dateTime: at(18, 40) } };
  const withPat = { ...soon, attendees: [{ email: "pat@outside.com" }] };
  const solo = calendarItems[1]!;
  const pick = async (items: unknown[]) => {
    const match = await calendarEventAt("t", now, google(200, items));
    return match.calendar === "found" ? match.event.title : match.calendar;
  };
  assert.equal(await pick([solo, withPat]), "Intro");
  assert.equal(await pick([solo, soon]), "Heads down");
  assert.equal(await pick([{ ...calendarItems[2], status: "cancelled" }, calendarItems[3]]), "none");
  assert.equal(await pick([{ ...soon, start: { dateTime: at(18, 30) } }]), "none");
});

test("the next meeting to prompt for is the soonest one with other people or a video link", () => {
  const now = Date.parse(at(18, 0));
  const event = (id: string, start: string, extra: object = {}) => ({
    id,
    title: id,
    start: Date.parse(start),
    end: Date.parse(start) + 30 * 60_000,
    attendees: [{ email: "me@example.com", self: true }],
    ...extra,
  });
  const others = { attendees: [{ email: "me@example.com", self: true }, { email: "pat@outside.com" }] };
  assert.equal(upcomingMeeting([event("solo", at(18, 1))], now), null);
  assert.deepEqual(
    upcomingMeeting([event("later", at(18, 10), others), event("zoom", at(18, 1), { video: true })], now),
    {
      id: "zoom",
      title: "zoom",
      start: Date.parse(at(18, 1)),
    },
  );
  assert.equal(upcomingMeeting([event("old", at(17, 50), others)], now), null);
  assert.equal(upcomingMeeting([event("far", at(18, 20), others)], now), null);
});

test("Google events carry their id and whether they have a video link", async () => {
  const now = Date.parse(at(18, 0));
  const google = (async () =>
    Response.json({
      items: [
        {
          id: "a",
          summary: "Meet",
          start: { dateTime: at(18, 1) },
          end: { dateTime: at(18, 30) },
          hangoutLink: "https://meet.google.com/x",
        },
        {
          id: "b",
          summary: "Zoom",
          location: "https://us02web.zoom.us/j/1",
          start: { dateTime: at(18, 2) },
          end: { dateTime: at(18, 30) },
        },
        { id: "c", summary: "Lunch", start: { dateTime: at(18, 3) }, end: { dateTime: at(18, 30) } },
      ],
    })) as unknown as typeof fetch;
  const found = await calendarEventAt("t", now, google);
  assert.deepEqual(found.calendar === "found" && [found.event.id, found.event.video], ["a", true]);
});

test("a meeting reads as recording only while a recorder has checked in recently", () => {
  const seen = 1_000_000;
  assert.equal(recorderLive({ lastSeenAt: seen }, seen + 60_000), true);
  assert.equal(recorderLive({ lastSeenAt: seen }, seen + 120_000), false);
  assert.equal(recorderLive({ lastSeenAt: seen, endedAt: seen + 10 }, seen + 30_000), false);
});

test("the note stops saying Recording when the Mac stops checking in, and an ended meeting refuses check-ins", async () => {
  runs.delete(`${thread}:stop`);
  delete meeting().endedAt;
  delete meeting().stopRunId;
  const read = async () =>
    (await (await fetch(`${base}/api/meetings/${id}`, { headers })).json()) as Record<string, unknown>;
  meeting().lastSeenAt = Date.now() - 60_000;
  assert.deepEqual(await read().then((n) => [n.live, n.endedAt]), [true, null]);
  const quiet = Date.now() - 30 * 60_000;
  meeting().lastSeenAt = quiet;
  const before = turns.length;
  assert.deepEqual(await read().then((n) => [n.live, n.endedAt, n.lastSeenAt]), [false, null, quiet]);
  assert.equal(turns.length, before);
  assert.equal((await post(`/api/meetings/${id}/alive`, {})).status, 200);
  assert.equal((await read()).live, true);
  await post(`/api/meetings/${id}/stop`, { endedAt: Date.now() });
  const again = await post(`/api/meetings/${id}/alive`, {});
  assert.deepEqual([again.status, ((await again.json()) as { error: string }).error], [409, "meeting_ended"]);
});

test("the agenda lists meetings that have not ended, with the link to join them", async () => {
  const google = (status: number, items: unknown[]) =>
    (async () => Response.json({ items }, { status })) as unknown as typeof fetch;
  const now = Date.parse(at(18, 2));
  const zoom = {
    id: "z",
    summary: "Intro",
    description: '<a href="https://acme.zoom.us/j/123">Join</a>',
    start: { dateTime: at(19, 0) },
    end: { dateTime: at(19, 30) },
  };
  const meet = {
    id: "m",
    summary: "Pairing",
    hangoutLink: "https://meet.google.com/abc",
    start: zoom.start,
    end: zoom.end,
  };
  const items = [...calendarItems.map((item, i) => ({ ...item, id: `c${i}` })), zoom, meet];
  assert.deepEqual(await calendarAgenda(null, now, now + 1, google(200, items)), { calendar: "not_connected" });
  const agenda = await calendarAgenda("t", now, now + 1, google(200, items));
  assert.deepEqual(agenda.calendar === "connected" && agenda.events.map((e) => [e.title, e.join ?? null]), [
    ["Weekly sync", null],
    ["Intro", "https://acme.zoom.us/j/123"],
    ["Pairing", "https://meet.google.com/abc"],
  ]);
});
