import "./support/auto-fake-sprites.ts";
import { before, after, test } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { overheardItem } from "../src/agent/replay.ts";
import { renderAgentApis } from "../src/api/agent-api-catalog.ts";
import { createServer } from "../src/api/server.ts";
import { CAPABILITY_TTL_MS, CONTROL_PLANE_AUD, mintCapabilityToken } from "../src/auth/capability-token.ts";
import { ambientTenant } from "../src/tenants/context.ts";
import { samePerson } from "../src/directory/person.ts";
import { personalScope, scopeId, type ScopeId } from "../src/types.ts";
import type { Core } from "../src/wiring.ts";
import { buildApp, testCore } from "./support/build-app.ts";
import { testConfig } from "./support/test-config.ts";

const SECRET = "agent-meetings-secret".repeat(2);
const SYNC = "0b9a5f3e-6a51-4c1e-9a43-1f6d2b7c8e01";
const SOLO = "0b9a5f3e-6a51-4c1e-9a43-1f6d2b7c8e02";
const THEIRS = "0b9a5f3e-6a51-4c1e-9a43-1f6d2b7c8e03";
const DAY = 86_400_000;
const START = Date.UTC(2026, 11, 1, 17);

let server: Server;
let base: string;
let built: Core;

const token = (actorId: string, scope: ScopeId = personalScope(actorId), personAuthority = true) =>
  mintCapabilityToken(
    {
      actorId,
      scopeId: scope,
      audienceScopeId: scope,
      internalAudience: true,
      aud: CONTROL_PLANE_AUD,
      exp: Date.now() + CAPABILITY_TTL_MS,
      personAuthority,
    },
    SECRET,
  );

const get = async (path: string, actorId: string, scope?: ScopeId, personAuthority?: boolean) => {
  const res = await fetch(`${base}${path}`, {
    headers: { "x-agent-capability": await token(actorId, scope, personAuthority) },
  });
  return { status: res.status, body: (await res.json()) as Record<string, any> };
};

async function record(
  id: string,
  owner: string,
  startedAt: number,
  title: string | null,
  lines: [string, "me" | "others"][],
) {
  const tenant = ambientTenant();
  const session = await built.sessions.getOrCreateByThread(`web:${owner}:meeting:${id}`, "dm", personalScope(owner));
  await built.sessions.addParticipant(session.id, owner);
  await built.sessions.updateTitle(session.id, title ?? "Zoom meeting · 9:00 AM");
  await built.sessions.openMeeting(tenant, {
    id,
    sessionId: session.id,
    owner,
    timezone: "America/Los_Angeles",
    startedAt,
    lastSeenAt: startedAt,
    calendar: title
      ? {
          calendar: "found",
          event: {
            title,
            start: startedAt,
            end: startedAt + 1_800_000,
            attendees: [
              { email: `${owner}@example.com`, self: true },
              { email: "dana@example.com", name: "Dana Kowalczyk" },
            ],
          },
        }
      : { calendar: "none" },
  });
  for (const [i, [text, speaker]] of lines.entries())
    await built.sessions.appendDelivery(
      { sessionId: session.id },
      overheardItem({
        overheard: true,
        ts: `${((startedAt + i * 10_000) / 1000).toFixed(3)}:${speaker}`,
        speakerId: speaker,
        name: speaker,
        text,
      }),
    );
  await built.sessions.endMeeting(tenant, id, startedAt + lines.length * 10_000);
  return session.id;
}

before(async () => {
  built = buildApp(testConfig({ signingSecret: SECRET }));
  server = createServer(built.app, {
    ...testCore(built),
    signingSecret: SECRET,
    featureFlags: { enabled: async (name: string) => name === "meeting_recorder" },
  } as unknown as Parameters<typeof createServer>[1]);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  await built.app.upsertDirectory(
    ["U1", "U2", "U3", "U4"].map((principalId) => ({
      principalId,
      displayName: principalId,
      type: "internal" as const,
    })),
  );
  await built.app.upsertChannels(
    [
      { channelId: "C1", name: "sync", isPrivate: true },
      { channelId: "C2", name: "other", isPrivate: true },
    ],
    [
      { channelId: "C1", principalId: "U1" },
      { channelId: "C1", principalId: "U4" },
      { channelId: "C2", principalId: "U4" },
    ],
  );
  base = `http://localhost:${(server.address() as AddressInfo).port}`;
  await record(SYNC, "U1", START, "Onboarding sync", [
    ["We should raise pricing for the pro plan.", "me"],
    ["Pricing feels fine to me.", "others"],
    ["Next step is a follow-up email.", "me"],
  ]);
  await built.app.grant(ambientTenant(), {
    ownerScopeId: personalScope("U1"),
    ref: `meeting:${SYNC}`,
    granteeScopeId: personalScope("U2"),
    permission: "read",
    grantedBy: "U1",
  });
  await built.sessions.saveMeetingNotes(ambientTenant(), SYNC, "U1", "Follow up on pricing");
  await record(SOLO, "U1", START + DAY, null, [["Just me thinking aloud about hiring.", "me"]]);
  await record(THEIRS, "U3", START + 2 * DAY, "Board prep", [["Pricing is on the board agenda.", "me"]]);
});

after(() => new Promise<void>((resolve) => server.close(() => resolve())));

const ids = (body: Record<string, any>) => (body.meetings as { id: string }[]).map((m) => m.id);

test("people find their own and shared recordings by title, attendee, transcript text and time, newest first", async () => {
  assert.deepEqual(ids((await get("/v1/meetings", "U1")).body), [SOLO, SYNC]);
  assert.deepEqual(ids((await get("/v1/meetings", "U2")).body), [SYNC]);
  assert.deepEqual(ids((await get("/v1/meetings", "U3")).body), [THEIRS]);
  const pricing = (await get("/v1/meetings?q=pricing", "U1")).body.meetings;
  assert.deepEqual(pricing, [
    {
      id: SYNC,
      sessionId: pricing[0].sessionId,
      title: "Onboarding sync",
      owner: "U1",
      app: null,
      startedAt: START,
      endedAt: START + 30_000,
      attendees: [
        { name: "U1@example.com", email: "U1@example.com" },
        { name: "Dana Kowalczyk", email: "dana@example.com" },
      ],
      matches: [
        {
          seq: pricing[0].matches[0].seq,
          at: START,
          speaker: "me",
          text: "We should raise pricing for the pro plan.",
        },
        {
          seq: pricing[0].matches[1].seq,
          at: START + 10_000,
          speaker: "others",
          text: "Pricing feels fine to me.",
        },
      ],
    },
  ]);
  assert.deepEqual(ids((await get("/v1/meetings?q=kowalczyk", "U2")).body), [SYNC]);
  const hiring = (await get("/v1/meetings?q=hiring", "U1")).body.meetings;
  assert.deepEqual([ids({ meetings: hiring }), hiring[0].title], [[SOLO], "Zoom meeting · 9:00 AM"]);
  assert.deepEqual(ids((await get("/v1/meetings?q=agenda", "U1")).body), []);
  const window = `from=${new Date(START + DAY / 2).toISOString()}&to=${START + 2 * DAY}`;
  assert.deepEqual(ids((await get(`/v1/meetings?${window}`, "U1")).body), [SOLO]);
  const first = (await get("/v1/meetings?limit=1", "U1")).body;
  assert.deepEqual([ids(first), first.nextBefore], [[SOLO], `${START + DAY}.${SOLO}`]);
  const second = (await get(`/v1/meetings?limit=1&before=${first.nextBefore}`, "U1")).body;
  assert.deepEqual(ids(second), [SYNC]);
  assert.equal((await get(`/v1/meetings?limit=1&before=${second.nextBefore}`, "U1")).body.meetings.length, 0);
  assert.equal((await get("/v1/meetings?from=yesterday", "U1")).status, 400);
  assert.equal((await get("/v1/meetings?q=%3F%21", "U1")).status, 400);
});

test("a recording reads back with notes and a pageable transcript only for its owner and shared attendees", async () => {
  const own = await get(`/v1/meetings/${SYNC}`, "U1");
  assert.equal(own.status, 200);
  assert.deepEqual([own.body.id, own.body.event.title], [SYNC, "Onboarding sync"]);
  assert.equal(own.body.notes, "Follow up on pricing");
  assert.equal(own.body.writeup, null);
  assert.deepEqual(
    own.body.transcript.map((l: { speaker: string; text: string }) => `${l.speaker}: ${l.text}`),
    [
      "me: We should raise pricing for the pro plan.",
      "others: Pricing feels fine to me.",
      "me: Next step is a follow-up email.",
    ],
  );
  const latest = (await get(`/v1/meetings/${SYNC}?limit=2`, "U1")).body;
  assert.deepEqual(
    latest.transcript.map((l: { text: string }) => l.text),
    own.body.transcript.slice(1).map((l: { text: string }) => l.text),
  );
  const earlier = (await get(`/v1/meetings/${SYNC}?limit=2&beforeSeq=${latest.earlierBeforeSeq}`, "U1")).body;
  assert.deepEqual(
    earlier.transcript.map((l: { text: string }) => l.text),
    [own.body.transcript[0].text],
  );
  assert.equal((await get(`/v1/meetings/${SYNC}?limit=1&beforeSeq=1`, "U1")).body.earlierBeforeSeq, null);
  const shared = await get(`/v1/meetings/${SYNC}`, "U2");
  assert.equal(shared.status, 200);
  assert.equal(shared.body.notes, "");
  assert.equal(shared.body.transcript.length, 3);
  assert.equal((await get(`/v1/meetings/${SOLO}`, "U2")).status, 404);
  assert.equal((await get(`/v1/meetings/${THEIRS}`, "U1")).status, 404);
  assert.equal((await get(`/v1/meetings/${SYNC}`, "U1", scopeId("channel", "C1"))).status, 404);
  assert.deepEqual(ids((await get("/v1/meetings?q=pricing", "U1", scopeId("channel", "C1"))).body), []);
  assert.equal((await get(`/v1/meetings/${SYNC}`, "U1", personalScope("U1"), false)).status, 403);
  assert.equal((await get("/v1/meetings", "U1", personalScope("U1"), false)).status, 403);
});

const share = async (id: string, actorId: string, body: Record<string, string>) => {
  const res = await fetch(`${base}/v1/shares/meeting/${id}`, {
    method: "POST",
    headers: { "x-agent-capability": await token(actorId), "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as Record<string, any> };
};

test("a recording shares like a file with a person, a channel, a team or the org, readable only where shared", async () => {
  const room = scopeId("channel", "C1");
  assert.equal((await share(SOLO, "U2", { scope: personalScope("U4") })).status, 403);
  assert.equal((await share(SOLO, "U1", { scope: personalScope("U2"), access: "manage" })).status, 400);
  const shared = await share(SOLO, "U1", { scope: personalScope("U2") });
  assert.deepEqual(shared.body.grantees, [{ scope: personalScope("U2"), permission: "read" }]);
  const read = (await get(`/v1/meetings/${SOLO}`, "U2")).body;
  assert.deepEqual([read.transcript.length, read.canShare], [1, false]);
  assert.deepEqual(ids((await get("/v1/meetings", "U2")).body), [SOLO, SYNC]);
  assert.equal((await get(`/v1/meetings/${SOLO}`, "U4")).status, 404);
  await share(SOLO, "U1", { scope: personalScope("U2"), access: "none" });
  assert.equal((await get(`/v1/meetings/${SOLO}`, "U2")).status, 404);

  assert.equal((await share(SYNC, "U1", { scope: room })).status, 200);
  const inRoom = (await get(`/v1/meetings/${SYNC}`, "U4", room)).body;
  assert.deepEqual([inRoom.event.title, inRoom.notes], ["Onboarding sync", ""]);
  assert.deepEqual(
    [(await get(`/v1/meetings/${SYNC}`, "U1", room)).body.notes, ids((await get("/v1/meetings", "U1", room)).body)],
    ["", [SYNC]],
  );
  assert.equal((await get(`/v1/meetings/${SYNC}`, "U4", scopeId("channel", "C2"))).status, 404);
  assert.equal((await get(`/v1/meetings/${SOLO}`, "U4", room)).status, 404);

  assert.equal((await get(`/v1/meetings/${THEIRS}`, "U1")).status, 404);
  assert.equal((await share(THEIRS, "U3", { scope: "org" })).status, 200);
  assert.deepEqual(ids((await get("/v1/meetings?q=board", "U1")).body), [THEIRS]);
  assert.equal((await get(`/v1/meetings/${THEIRS}`, "U4", scopeId("channel", "C2"))).status, 200);

  const classify = built.identity.classify;
  built.identity.classify = (id, ...rest) => ({
    ...classify(id, ...rest),
    ...(samePerson(id, "U2") ? { teamIds: ["T1"] } : {}),
  });
  await built.app.grant(ambientTenant(), {
    ownerScopeId: personalScope("U1"),
    ref: `meeting:${SOLO}`,
    granteeScopeId: scopeId("team", "T1"),
    permission: "read",
    grantedBy: "U1",
  });
  assert.deepEqual(
    [(await get(`/v1/meetings/${SOLO}`, "U2")).status, (await get(`/v1/meetings/${SOLO}`, "U3")).status],
    [200, 404],
  );
});

test("the agent API catalog surfaces the meeting routes for meeting, recording and transcript searches", () => {
  const claims = { actorId: "U1", scopeId: personalScope("U1"), exp: Date.now() + 60_000 };
  for (const q of ["meeting", "recording", "transcript"]) {
    const paths = renderAgentApis(claims, { isAdmin: false }, { swarmsEnabled: false }, q).endpoints.map((e) => e.path);
    assert.ok(
      paths.some((p) => p.startsWith("/v1/meetings?")) && paths.some((p) => p.startsWith("/v1/meetings/:id")),
      q,
    );
  }
});
