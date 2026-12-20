import "./support/auto-fake-sprites.ts";

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { createInsecureTestServer } from "../src/api/server.ts";
import { buildApp } from "../src/wiring.ts";
import type { Principal, Session } from "../src/types.ts";
import type { OrchestratorInput } from "../src/core/orchestrator.ts";
import { testConfig } from "./support/test-config.ts";
import { personalScope } from "../src/types.ts";
import { mainChatThreadRef, PERSONAL_BOT } from "../plugins/chassis/src/main-chat.ts";
import { testCore } from "./support/build-app.ts";
import { testTenant } from "./support/test-tenant.ts";
import { guestRef } from "../src/resolution/guest-audience.ts";
import { genericChatTs } from "../src/surfaces/generic-chat/protocol.ts";

type Page = { sessions: Session[]; pinned?: Session[]; nextCursor: string | null; hasArchived?: boolean };

async function withServer<T>(
  fn: (
    built: ReturnType<typeof buildApp>,
    get: (path: string) => Promise<{ status: number; body: unknown }>,
  ) => Promise<T>,
): Promise<T> {
  const built = buildApp(testConfig({ dataDir: mkdtempSync(join(tmpdir(), "paging-")) }));
  const server = createInsecureTestServer(built.app, testCore(built));
  server.listen(0);
  const base = `http://localhost:${(server.address() as AddressInfo).port}`;
  try {
    return await fn(built, async (path) => {
      const res = await fetch(base + path);
      return { status: res.status, body: await res.json() };
    });
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await built.runtime.stop();
  }
}

async function chat(built: ReturnType<typeof buildApp>, threadRef: string, title: string, owner = "U1") {
  const session = await built.sessions.getOrCreateByThread(threadRef, "dm", personalScope(owner), undefined, "web");
  await built.sessions.addParticipant(session.id, owner, title);
  return session;
}

function enqueueRequest(threadRef: string): OrchestratorInput {
  const principal: Principal = { id: "internal:U1", type: "internal" };
  return {
    actor: principal,
    conversation: { kind: "dm", threadRef, audience: [principal] },
    origin: { kind: "direct" },
    text: "working",
  };
}

test("the session list pages top-level chats newest first and keeps pinned, archived, children and automation runs out", async () => {
  await withServer(async (built, get) => {
    const chats = [];
    for (let i = 0; i < 5; i++) chats.push(await chat(built, `web:U1:c${i}`, `Chat ${i}`));
    const pinned = await chat(built, "web:U1:pinned", "Pinned");
    await built.sessions.pinSession(testTenant, personalScope("U1"), pinned.id, "U1");
    const archived = await chat(built, "web:U1:archived", "Archived");
    await built.sessions.updateParticipantView(archived.id, "U1", { archived: true });
    const child = await chat(built, "subagent:c0:1", "Child");
    await built.sessions.setParentSession(child.id, chats[0]!.id);
    const cron = await built.sessions.getOrCreateByThread("cron:job:1", "dm", personalScope("U1"), undefined, "cron");
    await built.sessions.addParticipant(cron.id, "U1", "Cron run");
    await chat(built, "web:U2:theirs", "Someone else's", "U2");

    const seen: Session[] = [];
    let page = (await get("/v1/sessions?principalId=U1&limit=2")).body as Page;
    assert.deepEqual(
      page.pinned?.map((s) => s.id),
      [pinned.id],
    );
    assert.equal(page.hasArchived, true);
    seen.push(...page.sessions);
    for (let guard = 0; page.nextCursor && guard < 5; guard++) {
      page = (await get(`/v1/sessions?principalId=U1&limit=2&before=${encodeURIComponent(page.nextCursor)}`))
        .body as Page;
      assert.equal(page.pinned, undefined, "only the first page carries pinned chats");
      seen.push(...page.sessions);
    }
    assert.equal(page.nextCursor, null);
    assert.deepEqual(
      seen.map((s) => s.id).sort(),
      chats.map((s) => s.id).sort(),
      "every top-level chat once; no pinned, archived, child, automation or foreign rows",
    );
    const activity = seen.map((s) => s.lastActivityAt ?? s.createdAt);
    assert.deepEqual(
      activity,
      [...activity].sort((a, b) => b - a),
    );
    for (const row of seen) assert.equal("hasEntries" in row, false);

    const archivedPage = (await get("/v1/sessions?principalId=U1&status=archived")).body as Page;
    assert.deepEqual(
      archivedPage.sessions.map((s) => s.id),
      [archived.id],
    );
    assert.equal((await get("/v1/sessions?principalId=U1&before=nonsense")).status, 400);
    assert.equal((await get("/v1/sessions?principalId=U1&status=deleted")).status, 400);
  });
});

test("bot= lists only the personal, shared or one persona's chats, and shared=1 the shared chats of any bot", async () => {
  await withServer(async (built, get) => {
    const [personal, persona] = [await chat(built, "web:U1:me", "Me"), await chat(built, "web:U1:p", "P")];
    await built.sessions.setPersona(persona.id, "p-1");
    const shared = await built.sessions.getOrCreateByThread("web:U1:g", "group", personalScope("U1"), undefined, "web");
    await built.sessions.addParticipant(shared.id, "U1", "Shared");
    const led = await built.sessions.getOrCreateByThread("web:U1:led", "group", "group:web:U1:led", undefined, "web");
    await built.sessions.addParticipant(led.id, "U1", "Led");
    await built.sessions.setPersona(led.id, "p-1");
    for (const [filter, want] of [
      ["bot=personal", [personal]],
      ["bot=shared", [shared]],
      ["bot=p-1", [led, persona]],
      ["shared=1", [led]],
    ] as const)
      assert.deepEqual(
        ((await get(`/v1/sessions?principalId=U1&${filter}`)).body as Page).sessions.map((s) => s.id),
        want.map((s) => s.id),
      );
  });
});

test("bot=overview returns each bot's latest, unread, main and working rows past the first page", async () => {
  await withServer(async (built, get) => {
    const overview = async () =>
      (await get("/v1/sessions?principalId=U1&bot=overview")) as { status: number; body: Page };
    assert.equal((await overview()).status, 403);
    await built.featureFlags.setEnabled("bot-first", personalScope("U1"), true, "admin");
    const main = await chat(built, mainChatThreadRef("U1", PERSONAL_BOT), "Main");
    const say = (text: string, narration?: boolean) =>
      built.sessions.append(
        { sessionId: main.id },
        { kind: "AgentMessage", text, ...(narration ? { variant: "narration" as const } : {}) },
      );
    const said = await say("draft");
    await built.sessions.appendEdit(
      { sessionId: main.id },
      { kind: "Retraction", targetSeq: said.seq, body: { action: "edited", text: "final" } },
      said.seq,
    );
    await say("internal", true);
    const gone = await say("gone");
    await built.sessions.append(
      { sessionId: main.id },
      { kind: "Retraction", targetSeq: gone.seq, body: { action: "deleted" } },
    );
    const unread = await chat(built, "web:U1:unread", "Unread");
    await built.sessions.append({ sessionId: unread.id }, { kind: "AgentMessage", text: "hi" });
    const persona = await chat(built, "web:U1:persona", "Persona");
    await built.sessions.setPersona(persona.id, "p-1");
    const working = await chat(built, "web:U1:working", "Working");
    await built.runs.enqueue({ sessionId: working.threadRef, request: enqueueRequest(working.threadRef) });
    const idle = await chat(built, "web:U1:idle", "Idle");
    for (let i = 0; i < 55; i++) await chat(built, `web:U1:n${i}`, `Newer ${i}`);
    const latest = await chat(built, "web:U1:latest", "Latest");

    const { body } = await overview();
    const ids = body.sessions.map((s) => s.id);
    assert.deepEqual(new Set(ids), new Set([main.id, unread.id, persona.id, working.id, latest.id]));
    assert.ok(!ids.includes(idle.id));
    assert.equal(body.nextCursor, null);
    assert.deepEqual(
      new Map(body.sessions.filter((s) => s.replyPreview).map((s) => [s.id, s.replyPreview])),
      new Map([
        [main.id, "final"],
        [unread.id, "hi"],
      ]),
    );
    const earlier = await chat(built, "web:U1:earlier", "Earlier");
    await built.sessions.setPersona(earlier.id, "p-2");
    const opened = await chat(built, mainChatThreadRef("U1", "p-2"), "Main");
    await built.sessions.setPersona(opened.id, "p-2");
    const again = (await overview()).body.sessions.map((s) => s.id);
    assert.ok(again.includes(earlier.id), "a bot's last work is listed when its main chat is newer");
    const scoped = async (scope: string) =>
      ((await get(`/v1/sessions?principalId=U1&bot=overview&scope=${encodeURIComponent(scope)}`)).body as Page)
        .sessions;
    assert.deepEqual((await scoped("channel:C404")).length, 0);
    assert.deepEqual(new Set((await scoped(personalScope("U1"))).map((s) => s.id)), new Set(again));
  });
});

test("posts=1 gives each channel row its opening, latest reply and reply count, only to participants with bot-first", async () => {
  await withServer(async (built, get) => {
    const thread = await built.sessions.getOrCreateByThread("web:C1:t", "channel", "channel:C1", "Launch");
    await built.sessions.addParticipant(thread.id, "U1", "Launch");
    await built.sessions.addParticipant(thread.id, "U2", "Launch");
    const say = (kind: "UserMessage" | "AgentMessage", text: string, who?: string, body = {}) =>
      built.sessions.append(
        { sessionId: thread.id },
        { kind, text, ...(who ? { author: who, body: { speakerId: who, name: `N${who}`, ...body } } : {}) },
      );
    await say("UserMessage", "heard", "U9", { overheard: true });
    const opening = await say("UserMessage", "ship it?", "U1");
    await say("AgentMessage", "on it");
    await say("UserMessage", "me too", "U2");
    const last = await say("AgentMessage", "shipped");
    const posts = async (viewer: string) =>
      ((await get(`/v1/sessions?principalId=${viewer}&scope=channel%3AC1&posts=1`)).body as { sessions: object[] })
        .sessions;
    assert.deepEqual(
      (await posts("U1")).map((row) => "post" in row),
      [false],
    );
    for (const viewer of ["U1", "U3"])
      await built.featureFlags.setEnabled("bot-first", personalScope(viewer), true, "admin");
    assert.deepEqual(
      (await posts("U1")).map((row) => ("post" in row ? row.post : null)),
      [
        {
          opening: { text: "ship it?", at: opening.createdAt, speakerId: "U1", speaker: "NU1" },
          reply: { text: "shipped", at: last.createdAt },
          replies: 3,
          lastReplyAt: last.createdAt,
          repliers: [{ id: "U2", name: "NU2" }],
        },
      ],
    );
    assert.deepEqual(await posts("U3"), []);
    assert.equal((await built.sessions.channelPosts(testTenant, [thread.id], "U3")).size, 0);
  });
});

test("a parent row counts its running subagents and its children load on demand", async () => {
  await withServer(async (built, get) => {
    const parent = await chat(built, "web:U1:parent", "Parent");
    const child = await chat(built, "subagent:parent:1", "Researcher");
    await built.sessions.setParentSession(child.id, parent.id);
    const grandchild = await chat(built, "subagent:child:1", "Helper");
    await built.sessions.setParentSession(grandchild.id, child.id);
    await built.runs.enqueue({ sessionId: grandchild.threadRef, request: enqueueRequest(grandchild.threadRef) });

    const page = (await get("/v1/sessions?principalId=U1")).body as Page;
    const row = page.sessions.find((s) => s.id === parent.id);
    assert.equal(row?.working, true);
    assert.deepEqual(row?.subagents, { running: 1, waiting: 0 }, "an idle child is not counted while its child runs");

    const children = (await get(`/v1/sessions/${parent.id}/children?principalId=U1`)).body as { sessions: Session[] };
    assert.deepEqual(children.sessions.map((s) => s.id).sort(), [child.id, grandchild.id].sort());
    assert.equal(children.sessions.find((s) => s.id === grandchild.id)?.working, true);
    assert.ok(!children.sessions.find((s) => s.id === child.id)?.working);
    assert.deepEqual(
      children.sessions.find((s) => s.id === child.id)?.subagents,
      { running: 1, waiting: 0 },
      "a subagent row counts its own subagents",
    );
    const childRow = (await get(`/v1/sessions/row?id=${child.id}&principalId=U1`)).body as { session: Session };
    assert.deepEqual(childRow.session.subagents, { running: 1, waiting: 0 });
    assert.equal((await get(`/v1/sessions/${parent.id}/children?principalId=U2`)).status, 404);
  });
});

test("one row can be looked up by id or thread, and only by someone who can see it", async () => {
  await withServer(async (built, get) => {
    const session = await chat(built, "web:U1:inbox", "Inbox");
    const byThread = (await get("/v1/sessions/row?principalId=U1&threadRef=web%3AU1%3Ainbox")).body as {
      session: Session;
    };
    assert.equal(byThread.session.id, session.id);
    assert.equal(byThread.session.canContinue, true);
    const byId = (await get(`/v1/sessions/row?principalId=U1&id=${session.id}`)).body as { session: Session };
    assert.equal(byId.session.threadRef, "web:U1:inbox");
    assert.equal("spawnMeta" in byId.session, false);
    assert.equal((await get(`/v1/sessions/row?principalId=U2&id=${session.id}`)).status, 404);
    assert.equal((await get("/v1/sessions/row?principalId=U1")).status, 400);

    const direct = await chat(built, "partner-chat:12:dm:42:7", "Earlier chat");
    const group = await chat(built, "partner-chat:12:group:42:7", "Current chat");
    const guestGroup = await chat(built, guestRef("partner-chat:12:group:42:9"), "Chat with guests");
    await built.app.ingestSurfaceEvents(
      [
        { container: "partner-chat:12:dm:42", sub: "7" },
        { container: "partner-chat:12:group:42", sub: "9" },
      ].map(({ container, sub }) => ({
        surface: "partner-chat",
        container,
        sub,
        self: true,
        bot: true,
        ts: genericChatTs("2026-01-01T00:00:00Z", "8"),
      })),
      "partner-chat",
    );
    const lookup = (threadRef: string, principalId = "U1") =>
      get(`/v1/sessions/row?${new URLSearchParams({ principalId, threadRef, surfaceMessageId: "8" })}`);
    assert.equal((await lookup(group.threadRef)).status, 404);
    for (const delivered of [direct, guestGroup]) {
      const result = await lookup(delivered.threadRef);
      assert.equal(result.status, 200, delivered.threadRef);
      assert.equal((result.body as { session: Session }).session.id, delivered.id);
      assert.equal((await lookup(delivered.threadRef, "U2")).status, 404);
    }
  });
});

test("meeting=1 pages owned and shared non-archived meetings past >50 newer chats", async () => {
  await withServer(async (built, get) => {
    const mkMeeting = async (id: string, owner: string, title: string) => {
      const s = await chat(built, `web:${owner}:meeting:${id}`, title, owner);
      await built.sessions.updateTitle(s.id, title);
      await built.sessions.openMeeting(testTenant, {
        id,
        sessionId: s.id,
        owner,
        timezone: "America/Los_Angeles",
        startedAt: s.createdAt,
        lastSeenAt: s.createdAt,
        calendar: { calendar: "none" },
      });
      return s;
    };
    const owned = await mkMeeting("00000000-0000-4000-8000-000000000001", "U1", "Owned meeting");
    const shared = await mkMeeting("00000000-0000-4000-8000-000000000002", "U2", "Shared meeting");
    await built.sessions.addParticipant(shared.id, "U1");
    const archived = await mkMeeting("00000000-0000-4000-8000-000000000003", "U1", "Archived meeting");
    await built.sessions.updateParticipantView(archived.id, "U1", { archived: true });
    await mkMeeting("00000000-0000-4000-8000-000000000004", "U2", "Foreign meeting");
    for (let i = 0; i < 55; i++) await chat(built, `web:U1:newer-${i}`, `Newer ${i}`);

    const sidebar = (await get("/v1/sessions?principalId=U1&limit=50")).body as Page;
    assert.equal(
      sidebar.sessions.some((s) => s.id === owned.id || s.id === shared.id),
      false,
    );

    const first = (await get("/v1/sessions?principalId=U1&meeting=1&limit=1")).body as Page;
    assert.equal(first.sessions.length, 1);
    assert.ok(first.nextCursor);
    const second = (
      await get(`/v1/sessions?principalId=U1&meeting=1&limit=1&before=${encodeURIComponent(first.nextCursor!)}`)
    ).body as Page;
    assert.equal(second.nextCursor, null);
    const all = [...first.sessions, ...second.sessions];
    assert.deepEqual(all.map((s) => s.id).sort(), [owned.id, shared.id].sort());
    assert.ok(all.every((s) => Boolean(s.meetingId)));
  });
});
