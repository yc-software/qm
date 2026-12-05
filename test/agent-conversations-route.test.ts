import "./support/auto-fake-sprites.ts";
import { describe, it, before, after, test } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { type Core } from "../src/wiring.ts";
import { createMockAgent } from "./support/mock-agent.ts";
import type { ToolContext } from "../src/tools/primitives.ts";
import { buildApp, testCore } from "./support/build-app.ts";
import { createServer } from "../src/api/server.ts";
import { scopeActor, scopeId, type TurnRequest } from "../src/types.ts";
import { startSession } from "../src/api/start-session.ts";
import { mintCapabilityToken, CAPABILITY_TTL_MS, CONTROL_PLANE_AUD } from "../src/auth/capability-token.ts";
import { testConfig } from "./support/test-config.ts";
import { createPostgresReplayDedupe } from "../src/auth/replay-dedupe.ts";
import { testDatabaseUrl } from "./support/test-database.ts";
import type { Item } from "../src/sessions/items.ts";
import { freePort } from "../scripts/dev/lib/proc.ts";
import { signOffs } from "./support/signed-off-action.ts";
import { projectGroupRef } from "../src/projects/project-store.ts";

const asU1 = { actorId: "U1" };

const SECRET = "agent-conversations-secret".repeat(2);

function dm(externalId: string, text: string, thread: string): TurnRequest {
  return { surface: "test", actor: { externalId }, conversation: { kind: "dm", threadRef: thread }, text };
}

describe("agent conversations self-API", async () => {
  let server: Server;
  let base: string;
  let built: Core;
  let mineId: string;
  let theirsId: string;
  let signOff: ReturnType<typeof signOffs<Core["sessions"]>>;

  const capFor = (actorId: string, scope = scopeId("personal", actorId), personAuthority = true, run = {}) =>
    mintCapabilityToken(
      {
        actorId,
        scopeId: scope,
        audienceScopeId: scope,
        internalAudience: true,
        aud: CONTROL_PLANE_AUD,
        exp: Date.now() + CAPABILITY_TTL_MS,
        personAuthority,
        ...run,
      },
      SECRET,
    );

  const get = async (path: string, token?: string) =>
    fetch(`${base}${path}`, { headers: token ? { "x-agent-capability": token } : {} });
  const post = async (path: string, body: unknown, token?: string) =>
    fetch(`${base}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", ...(token ? { "x-agent-capability": token } : {}) },
      body: JSON.stringify(body),
    });

  before(async () => {
    built = buildApp(testConfig({ signingSecret: SECRET }));
    signOff = signOffs(built.sessions);
    server = createServer(built.app, {
      ...testCore(built),
      sessions: signOff.sessions,
      replayDedupe: createPostgresReplayDedupe(testDatabaseUrl()),
      signingSecret: SECRET,
      portalUrl: "https://portal.example/",
    });
    await new Promise<void>((resolve) => server.listen(0, resolve));
    base = `http://localhost:${(server.address() as AddressInfo).port}`;
    mineId = (await built.app.turn(dm("U1", "plan the launch", "web:U1:c1"))).sessionId!;
    theirsId = (await built.app.turn(dm("U2", "someone else's chat", "web:U2:c1"))).sessionId!;
  });

  after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it("web conversations go unread on an agent reply until read; other threads never do", async () => {
    const unread = async (id: string) => (await built.app.listSessions(asU1)).find((s) => s.id === id)?.unread === true;
    assert.equal(await unread(mineId), true);
    await built.app.updateSession(mineId, asU1, { readAt: Date.now() });
    assert.equal(await unread(mineId), false);
    await built.app.updateSession(mineId, asU1, { readAt: 0 });
    assert.equal(await unread(mineId), true);
    const slackId = (await built.app.turn(dm("U1", "from slack", "dm:D1")))!.sessionId!;
    assert.equal(await unread(slackId), false);
  });

  it("new sessions start clean with only the seed text", async () => {
    const out = await startSession(built.app, built.sessions, "U1", {
      scopeId: scopeId("personal", "U1"),
      text: "investigate the flaky test",
      title: "Flaky test hunt",
    });
    assert.ok("session" in out);
    assert.notEqual(out.session.id, mineId);
    assert.equal(out.session.title, "Flaky test hunt");
    const [run] = await built.runs.inFlightForThread(out.session.threadRef);
    assert.equal(run?.request.text, "investigate the flaky test");
    assert.equal(run?.request.surface, "web");
    const entries = await built.sessions.getItems(out.session.id);
    assert.ok(!entries.some((e) => e.text?.includes("plan the launch")));
    const listed = await built.app.listSessions(asU1);
    assert.ok(listed.some((s) => s.id === out.session.id));
  });

  it("a blank fork starts no turn", async () => {
    const out = await startSession(built.app, built.sessions, "U1", {
      scopeId: scopeId("personal", "U1"),
      forkOf: mineId,
      origin: { kind: "human" },
      sessionSenderId: mineId,
    });
    assert.ok("session" in out);
    assert.deepEqual(await built.runs.inFlightForThread(out.session.threadRef), []);
  });

  it("spawned provenance fields stay out of public turns", async () => {
    await built.app.turn({
      ...dm("U1", "pretend", "web:U1:c9"),
      sessionSenderId: mineId,
      delegatingRunId: "run-forged",
      async: true,
    });
    const [run] = await built.runs.inFlightForThread("web:U1:c9");
    assert.ok(run);
    assert.equal(run.request.sessionSenderId, undefined);
    assert.equal(run.request.delegatingRunId, undefined);
  });

  it("new sessions in a channel seed their turn on that channel", async () => {
    await built.app.upsertDirectory([{ principalId: "U1", displayName: "User One", type: "internal" }]);
    await built.app.upsertChannels(
      [{ channelId: "C1", name: "engineering", isPrivate: true }],
      [{ channelId: "C1", principalId: "U1" }],
    );
    const out = await startSession(built.app, built.sessions, "U1", {
      scopeId: scopeId("channel", "C1"),
      text: "investigate the channel deployment",
    });
    assert.ok("session" in out);
    assert.equal(out.session.scopeId, scopeId("channel", "C1"));
    const [run] = await built.runs.inFlightForThread(out.session.threadRef);
    assert.equal(run?.request.conversation.channelRef, "C1");
  });

  it("a refused seed discards a new session but reports a fork it left", async () => {
    const raced: typeof built.app = {
      ...built.app,
      turn: async (req) =>
        (req as { spawned?: boolean }).spawned
          ? { status: "refused", reason: "project membership changed" }
          : built.app.turn(req),
    };
    const ids = async () => (await built.app.listSessions(asU1)).map((s) => s.id).sort();
    const before = await ids();
    assert.deepEqual(
      await startSession(raced, built.sessions, "U1", { scopeId: scopeId("personal", "U1"), text: "refused" }),
      { error: "project membership changed" },
    );
    assert.deepEqual(await ids(), before);
    const forked = await startSession(raced, built.sessions, "U1", {
      scopeId: scopeId("personal", "U1"),
      forkOf: mineId,
      text: "refused",
    });
    assert.ok("session" in forked);
    assert.equal(forked.refused, "project membership changed");
  });

  it("refuses a scope or fork source the actor can't use", async () => {
    assert.ok(
      "error" in
        (await startSession(built.app, built.sessions, "U1", { scopeId: scopeId("personal", "U2"), text: "peek" })),
    );
    assert.ok(
      "error" in
        (await startSession(built.app, built.sessions, "U1", { scopeId: scopeId("personal", "U1"), forkOf: theirsId })),
    );
  });

  it("deletes an own conversation and its subagents for good once the person signs off", async () => {
    const [run] = await built.runs.list({ threadRef: "web:U1:c1", limit: 1 });
    const turn = { sessionId: mineId, runId: run!.id };
    const del = async (id: string, personAuthority = true, approved = {}) =>
      fetch(`${base}/v1/conversations/${id}`, {
        method: "DELETE",
        headers: { "x-agent-capability": await capFor("U1", undefined, personAuthority, turn), ...approved },
      });
    const goneId = (await built.app.turn(dm("U1", "scratch notes", "web:U1:gone"))).sessionId!;
    const childId = (await built.app.turn(dm("U1", "dig into it", "web:U1:gone-child"))).sessionId!;
    await built.sessions.setParentSession(childId, goneId);
    const [first] = await built.sessions.getItems(goneId);
    const sideChat = { entrySeq: first!.seq, quote: "scratch", occurrence: 0 };
    const sideId = (await built.app.forkSession(goneId, "U1", { sideChat }))!.session.id;
    const forkId = (await built.app.forkSession(goneId, "U1"))!.session.id;
    const busy = await startSession(built.app, built.sessions, "U1", {
      scopeId: scopeId("personal", "U1"),
      text: "go",
    });
    const shared = await startSession(built.app, built.sessions, "U1", {
      scopeId: scopeId("channel", "C1"),
      text: "x",
    });
    assert.ok("session" in busy && "session" in shared);
    const approve = (id: string) =>
      signOff.approve({ actorId: "U1", ...turn }, { method: "DELETE", path: `/v1/conversations/${id}`, body: {} });

    assert.equal((await del(goneId, false)).status, 403);
    assert.equal((await del(theirsId)).status, 404);
    assert.equal((await del(shared.session.id)).status, 404, "a shared channel's conversation is not theirs to delete");
    assert.equal((await del(busy.session.id, true, approve(busy.session.id))).status, 409);
    assert.equal((await del(goneId)).status, 202);
    assert.ok(await built.sessions.get(goneId), "nothing is deleted until the card is approved");

    assert.equal((await del(goneId, true, approve(goneId))).status, 200);
    const left = await Promise.all([goneId, childId, sideId, forkId, mineId].map((id) => built.sessions.get(id)));
    assert.deepEqual(
      left.map((s) => s?.id),
      [undefined, undefined, undefined, forkId, mineId],
    );
    assert.deepEqual(await built.runs.list({ threadRef: "web:U1:gone" }), []);
    assert.ok(!(await built.app.listSessions(asU1)).some((s) => s.id === goneId));
  });

  it("requires a capability token", async () => {
    assert.equal((await get("/v1/conversations")).status, 401);
    assert.equal((await get(`/v1/conversations/${mineId}`)).status, 401);
    assert.equal((await post(`/v1/conversations/${mineId}`, { archived: true })).status, 401);
    assert.equal((await fetch(`${base}/v1/conversations/${mineId}`, { method: "DELETE" })).status, 401);
  });

  it("lists only the actor's own conversations", async () => {
    const res = await get("/v1/conversations", await capFor("U1"));
    assert.equal(res.status, 200);
    const { conversations } = (await res.json()) as { conversations: Array<{ id: string; archived: boolean }> };
    assert.ok(conversations.some((c) => c.id === mineId));
    assert.ok(!conversations.some((c) => c.id === theirsId), "another person's conversation never appears");
  });

  it("archives and unarchives one of the actor's own conversations", async () => {
    const token = await capFor("U1");
    const res = await post(`/v1/conversations/${mineId}`, { archived: true }, token);
    assert.equal(res.status, 200);
    const { conversation } = (await res.json()) as { conversation: { archived: boolean } };
    assert.equal(conversation.archived, true);

    const back = await post(`/v1/conversations/${mineId}`, { archived: false }, token);
    assert.equal(back.status, 200);
    assert.equal(((await back.json()) as { conversation: { archived: boolean } }).conversation.archived, false);
  });

  it("archiving is per-participant view state, not visible to the other viewer's list semantics", async () => {
    const token = await capFor("U1");
    await post(`/v1/conversations/${mineId}`, { archived: true }, token);
    const other = await built.app.listSessions({ actorId: "U2" });
    assert.ok(!other.some((s) => s.id === mineId && s.archived), "U1's archive never marks U2's view");
    await post(`/v1/conversations/${mineId}`, { archived: false }, token);
  });

  it("refuses a conversation the actor can't see (404, no existence leak)", async () => {
    const token = await capFor("U1");
    assert.equal((await get(`/v1/conversations/${theirsId}`, token)).status, 404);
    assert.equal((await post(`/v1/conversations/${theirsId}`, { archived: true }, token)).status, 404);
  });

  it("reads and tail-pages one of the actor's own conversations", async () => {
    for (let turn = 2; turn <= 21; turn++) {
      await built.app.turn(dm("U1", `launch question ${turn}`, "web:U1:c1"));
    }
    const token = await capFor("U1");
    const bounded = await get(`/v1/conversations/${mineId}`, token);
    assert.equal(bounded.status, 200);
    const boundedBody = (await bounded.json()) as { items: Item[]; earlierItems?: number };
    assert.ok(!boundedBody.items.some((item) => item.text === "plan the launch"));
    assert.ok(boundedBody.items.some((item) => item.text === "launch question 21"));
    assert.ok((boundedBody.earlierItems ?? 0) > 0);

    const tail = await get(`/v1/conversations/${mineId}?tailTurns=1`, token);
    assert.equal(tail.status, 200);
    const tailBody = (await tail.json()) as { items: Item[]; earlierItems?: number };
    assert.ok(tailBody.items.some((item) => item.text === "launch question 21"));
    assert.ok(!tailBody.items.some((item) => item.text === "launch question 20"));
    assert.ok(tailBody.items.every((item) => Object.values(item).every((value) => value !== null)));
    assert.ok((tailBody.earlierItems ?? 0) > 0);
    assert.equal((await get(`/v1/conversations/${mineId}?sinceSeq=0`, token)).status, 400);
  });

  it("forks carry the source transcript into a new sidebar session", async () => {
    const out = await startSession(built.app, built.sessions, "U1", {
      scopeId: scopeId("personal", "U1"),
      forkOf: mineId,
    });
    assert.ok("session" in out);
    assert.notEqual(out.session.id, mineId);
    const entries = await built.sessions.getItems(out.session.id);
    assert.ok(entries.some((e) => e.text?.includes("plan the launch")));
    assert.ok((await built.app.listSessions(asU1)).some((s) => s.id === out.session.id));
  });

  it("refuses to color a conversation the actor can't see", async () => {
    const res = await post(`/v1/conversations/${theirsId}`, { color: "#123456" }, await capFor("U1"));
    assert.equal(res.status, 404);
  });

  it("validates the patch body", async () => {
    const token = await capFor("U1");
    assert.equal((await post(`/v1/conversations/${mineId}`, {}, token)).status, 400);
    assert.equal((await post(`/v1/conversations/${mineId}`, { archived: "yes" }, token)).status, 400);
    assert.equal((await post(`/v1/conversations/${mineId}`, { title: 5 }, token)).status, 400);
    assert.equal((await post(`/v1/conversations/${mineId}`, { color: "red" }, token)).status, 400);
    assert.equal((await post(`/v1/conversations/${mineId}`, { unread: "no" }, token)).status, 400);
  });

  it("marks a conversation read and unread", async () => {
    const token = await capFor("U1");
    const read = await post(`/v1/conversations/${mineId}`, { unread: false }, token);
    assert.equal(read.status, 200);
    assert.equal(((await read.json()) as { conversation: { unread: boolean } }).conversation.unread, false);
    const back = await post(`/v1/conversations/${mineId}`, { unread: true }, token);
    assert.equal(((await back.json()) as { conversation: { unread: boolean } }).conversation.unread, true);
  });

  it("sets and clears the sidebar color", async () => {
    const token = await capFor("U1");
    const set = await post(`/v1/conversations/${mineId}`, { color: "#A1B2C3" }, token);
    assert.equal(set.status, 200);
    assert.equal(((await set.json()) as { conversation: { color: string | null } }).conversation.color, "#a1b2c3");

    const clear = await post(`/v1/conversations/${mineId}`, { color: null }, token);
    assert.equal(clear.status, 200);
    assert.equal(((await clear.json()) as { conversation: { color: string | null } }).conversation.color, null);
  });

  it("renames and pins through the same patch", async () => {
    const token = await capFor("U1");
    const res = await post(`/v1/conversations/${mineId}`, { title: "Launch plan", pinned: true }, token);
    assert.equal(res.status, 200);
    const { conversation } = (await res.json()) as { conversation: { title: string | null; pinned: boolean } };
    assert.equal(conversation.title, "Launch plan");
    assert.equal(conversation.pinned, true);
  });

  it("inspects own fire sessions from a DM, not from shared rooms or for other users", async () => {
    for (const [surface, threadRef, expectedParticipants] of [
      ["cron", "cron:c1:1", 1],
      ["monitor", "monitor:m1:1", 0],
    ] as const) {
      const fireId = (
        await built.app.turn({
          surface,
          actor: { externalId: "U1" },
          conversation: { kind: "dm", threadRef },
          text: "run digest",
          origin: { kind: "automation" },
        })
      ).sessionId!;
      assert.equal((await built.sessions.participantsOf(fireId)).length, expectedParticipants);
      const own = await get(`/v1/conversations/${fireId}`, await capFor("U1"));
      assert.equal(own.status, 200);
      const body = (await own.json()) as { items: Item[] };
      assert.ok(body.items.some((i) => i.kind === "AgentMessage"));
      assert.equal((await get(`/v1/conversations/${fireId}`, await capFor("U2"))).status, 404);
      assert.equal(
        (await get(`/v1/conversations/${fireId}`, await capFor("U1", scopeId("channel", "C1")))).status,
        404,
      );
    }
  });

  it("enforces audience bounds across internal rooms, guest rooms, cross-scope turns, and unattested tokens", async () => {
    const room = scopeId("channel", "C-CONV");
    await built.app.upsertDirectory([{ principalId: "U1", displayName: "Alice", type: "internal" }]);
    await built.app.upsertChannels(
      [
        { channelId: "C-CONV", name: "conv", isPrivate: true },
        { channelId: "C-CONV-OTHER", name: "conv-other", isPrivate: true },
      ],
      [
        { channelId: "C-CONV", principalId: "U1" },
        { channelId: "C-CONV-OTHER", principalId: "U1" },
      ],
    );
    const ch = (channelRef: string, threadRef: string, surface = "test", origin?: { kind: "automation" }) =>
      built.app.turn({
        surface,
        actor: { externalId: "U1" },
        conversation: { kind: "channel", channelRef, threadRef },
        text: threadRef,
        ...(origin ? { origin } : {}),
      });
    const seedSession = async (threadRef: string, surface: string) => {
      const s = await built.sessions.getOrCreateByThread(threadRef, "channel", room, "conv", surface);
      await built.sessions.addParticipant(s.id, "U1");
      assert.ok(s.id);
      return s.id;
    };
    const [rA, rB, rWeb, rWebChild, rSlackChild, rSwarm, otherId, rFire] = await Promise.all([
      ch("C-CONV", "ch:C-CONV:1").then((r) => r.sessionId!),
      ch("C-CONV", "ch:C-CONV:2").then((r) => r.sessionId!),
      ch("C-CONV", "web:U1:priv-ch", "web").then((r) => r.sessionId!),
      seedSession("agent:main:subagent:priv-ch", "web"),
      seedSession("agent:main:subagent:slack-ch", "slack"),
      seedSession("swarm:s1:w1", "swarm"),
      ch("C-CONV-OTHER", "ch:C-CONV-OTHER:1").then((r) => r.sessionId!),
      ch("C-CONV", "cron:conv:1", "cron", { kind: "automation" }).then((r) => r.sessionId!),
    ]);
    await built.sessions.setParentSession(rSlackChild, rB);
    assert.ok(await built.app.getSessionForViewer(rWebChild, asU1));
    assert.ok(await built.app.getSessionForViewer(rSwarm, asU1));
    const targets = [rA, rB, rWeb, rWebChild, rSlackChild, rSwarm, rFire, mineId, otherId];
    const guest = [
      { id: "U1", type: "internal" },
      { id: "G1", type: "guest" },
    ];
    const dest = { type: "slack", target: "C-CONV", audienceScopeId: room };
    const cases: Array<[string, string, string[], string[]]> = [
      ["internal-room", await capFor("U1", room, true, { sessionId: rA }), [rA, rB], [rA, rB, rFire]],
      ["internal-web-own", await capFor("U1", room, true, { sessionId: rWeb }), [rA, rB, rWeb], [rA, rB, rWeb, rFire]],
      ["guest-flag", await capFor("U1", room, true, { sessionId: rA, internalAudience: false }), [rA], [rA]],
      ["guest-fire-own", await capFor("U1", room, true, { sessionId: rFire, internalAudience: false }), [], [rFire]],
      ["guest-member", await capFor("U1", room, true, { sessionId: rA, members: guest }), [rA], [rA]],
      [
        "cross-scope",
        await capFor("U1", scopeId("personal", "U1"), true, {
          audienceScopeId: undefined,
          sessionId: mineId,
          origin: "cron",
          destination: dest,
        }),
        [],
        [],
      ],
      [
        "unattested",
        await capFor("U1", scopeId("personal", "U1"), true, { audienceScopeId: undefined, internalAudience: false }),
        [],
        [],
      ],
    ];
    const check = async (label: string, tok: string, listed: string[], readable: string[]) => {
      const page = (await (await get("/v1/conversations", tok)).json()) as { conversations: { id: string }[] };
      assert.deepEqual(
        page.conversations
          .map((c) => c.id)
          .filter((id) => targets.includes(id))
          .sort(),
        listed.slice().sort(),
        label,
      );
      const want = targets.map((id) => (readable.includes(id) ? 200 : 404));
      assert.deepEqual(
        await Promise.all(targets.map(async (id) => (await get(`/v1/conversations/${id}`, tok)).status)),
        want,
        label,
      );
      assert.deepEqual(
        await Promise.all(
          targets.map(async (id) => (await post(`/v1/conversations/${id}`, { archived: false }, tok)).status),
        ),
        want,
        label,
      );
    };
    for (const [label, tok, listed, readable] of cases) {
      await check(label, tok, listed, readable);
      const del = await fetch(`${base}/v1/conversations/${mineId}`, {
        method: "DELETE",
        headers: { "x-agent-capability": tok },
      });
      assert.equal(del.status, 404, label);
    }
    await built.principalLinks.link({
      principalId: "U1",
      canonicalId: "alice@example.com",
      evidence: "t",
      linkedBy: "a",
    });
    await built.identity.refresh(true);
    const people = ["alice@example.com", "U2", "U3"].map((id) => ({ id, type: "internal" as const }));
    await built.app.upsertDirectory(people.map(({ id, type }) => ({ principalId: id, displayName: id, type })));
    await Promise.all([built.sessions.addParticipant(rB, "U2"), built.sessions.addParticipant(rSlackChild, "U2")]);
    const bigRun = await built.runs.enqueue({
      sessionId: "ch:C-CONV:1",
      request: {
        surface: "slack",
        actor: people[0]!,
        conversation: {
          kind: "channel",
          channelRef: "C-CONV",
          threadRef: "ch:C-CONV:1",
          audience: [...people.slice(0, 2), { id: "B-AUD", type: "internal" }],
          publishMembers: people,
        },
        origin: { kind: "human" },
        text: "big",
      },
    });
    await built.sessions.append({ sessionId: rSlackChild }, { kind: "AgentMessage", text: "DETACHED_CHILD_SECRET" });
    await built.sessions.setParentSession(rSlackChild, null);
    for (const [label, roster, extra, listed, readable] of [
      ["linked-intersect", ["alice@example.com", "U2"], { sessionId: rA }, [rA, rB], [rA, rB, rFire]],
      ["member-joined", ["alice@example.com", "U2", "U3"], { sessionId: rA }, [rA], [rA, rFire]],
      ["run-publish-members", ["alice@example.com", "U2"], { sessionId: rA, runId: bigRun.run.id }, [rA], [rA, rFire]],
      ["purged-run", ["alice@example.com", "U2"], { sessionId: rA, runId: "missing-run" }, [rA], [rA]],
      ["no-session-id", ["alice@example.com", "U2", "U3"], {}, [], [rFire]],
    ] as Array<[string, string[], Record<string, unknown>, string[], string[]]>) {
      await built.app.upsertChannels(
        [{ channelId: "C-CONV", name: "conv", isPrivate: true }],
        roster.map((principalId) => ({ channelId: "C-CONV", principalId })),
        Date.now(),
        ["C-CONV"],
      );
      await check(label, await capFor("U1", room, true, extra), listed, readable);
    }
    const hydratedTok = await capFor("U1", room, true, { sessionId: rA, runId: bigRun.run.id });
    const searchRes = await post("/v1/search", { query: "DETACHED_CHILD_SECRET" }, hydratedTok);
    assert.equal(searchRes.status, 200);
    assert.deepEqual(((await searchRes.json()) as { hits: unknown[] }).hits, []);
    const purgedSearch = await post(
      "/v1/search",
      { query: "DETACHED_CHILD_SECRET" },
      await capFor("U1", room, true, { sessionId: rA, runId: "missing-run" }),
    );
    assert.equal(purgedSearch.status, 409);
    await built.users.markApps(["B-AUD"]);
    assert.equal(
      await built.app.authorizesCapabilityScope({
        actorId: "B-AUD",
        scopeId: room,
        botActor: true,
        internalAudience: true,
        runId: bigRun.run.id,
      }),
      false,
    );
  });
});

test("bot work in a person's name sees only conversations bot work ran in; the person still sees all of theirs", async (t) => {
  const port = await freePort();
  const config = testConfig({ signingSecret: SECRET, apiBaseUrl: `http://127.0.0.1:${port}` });
  const mock = createMockAgent();
  const turnTools = new Map<string, ToolContext>();
  const built = buildApp(config, {
    agent: { ...mock, runTurn: (turn) => (turnTools.set(turn.session.threadRef, turn.tools), mock.runTurn(turn)) },
  });
  const server = createServer(built.app, built).listen(port, "127.0.0.1");
  t.after(() => server.close());
  await once(server, "listening");
  const web = async (thread: string, text: string, botActor?: true) =>
    (await built.app.turn({ ...dm("U1", text, thread), surface: "web", ...(botActor ? { botActor } : {}) })).sessionId!;
  await web("web:U1:bot", "plan the deploy");
  const person = turnTools.get("web:U1:bot")!;
  const own = await web("web:U1:bot", "summarize the deploy", true);
  const diary = await web("web:U1:diary", "ALICE-DIARY private notes about the deploy");
  await web("web:U1:person", "summarize the deploy");
  const opened = await person.sessionSyscalls!.open({ task: "check the deploy" });
  assert.ok(opened.ok);
  const ids = (value: unknown) => [own, diary].filter((id) => JSON.stringify(value).includes(id));
  const sees = async ({ selfApi, sessionSyscalls: tool }: ToolContext) => ({
    list: ids((await selfApi!("GET", "/v1/conversations")).body),
    read: (await selfApi!("GET", `/v1/conversations/${diary}`)).status === 200,
    search: ids((await selfApi!("POST", "/v1/search", { query: "deploy" })).body),
    toolList: ids(await tool!.list!()),
    toolRead: (await tool!.read({ target: diary, peer: true })).ok,
    children: JSON.stringify(await tool!.read({})).includes(opened.sessionId),
    toolSearch: ids(await tool!.search!({ query: "deploy" })),
  });
  const seen = (shown: string[]) => {
    const read = shown.includes(diary);
    return { list: shown, read, search: shown, toolList: shown, toolRead: read, children: read, toolSearch: shown };
  };
  const bot = turnTools.get("web:U1:bot")!;
  assert.deepEqual(await sees(bot), seen([own]));
  assert.deepEqual(await sees(person), seen([own, diary]));
  const tool = bot.sessionSyscalls!;
  assert.deepEqual(await tool.write({ target: diary, text: "hello" }), await tool.read({ target: diary }));
  const limited = { query: "deploy", limit: 1 };
  const found = [(await bot.selfApi!("POST", "/v1/search", limited)).body, await tool.search!(limited)];
  assert.deepEqual(found.map(ids), [[own], [own]]);
  await web("web:U1:bot", "take it from here");
  const persona = await bot.selfApi!("PUT", `/v1/sessions/${own}/persona`, { personaId: null });
  assert.deepEqual(
    [persona.status, persona.body],
    [403, { error: "forbidden", message: "this conversation is no longer accessible" }],
  );
});

test("native session tools enforce live room audience, person-key matching, metadata withholding, and cross-tree checks", async () => {
  const mock = createMockAgent();
  const turnTools = new Map<string, ToolContext>();
  const built = buildApp(
    testConfig({ signingSecret: SECRET, apiBaseUrl: "http://127.0.0.1:1", memoryCapture: "off" }),
    {
      agent: {
        ...mock,
        runTurn: (turn) => (turnTools.set(turn.session.threadRef, turn.tools), mock.runTurn(turn)),
      },
    },
  );
  await built.principalLinks.link({
    principalId: "U1",
    canonicalId: "alice@example.com",
    evidence: "t",
    linkedBy: "a",
  });
  await built.identity.refresh(true);
  await built.app.upsertDirectory([
    { principalId: "alice@example.com", displayName: "Alice", type: "internal" },
    { principalId: "U2", displayName: "Bob", type: "internal" },
    { principalId: "U3", displayName: "Carol", type: "internal" },
    { principalId: "G1", displayName: "Guest", type: "guest" },
  ]);
  const ch = "C-LIVE";
  const room = scopeId("channel", ch);
  const syncRoom = (ids: string[], rosters: string[] = [ch], isExternal = false) =>
    built.app.upsertChannels(
      [{ channelId: ch, name: "live", isPrivate: true, isExternal }],
      ids.map((principalId) => ({ channelId: ch, principalId })),
      Date.now(),
      rosters,
    );
  const mk = async (t: string, surface: string, title: string, body: string, parentId?: string) => {
    const s = await built.sessions.getOrCreateByThread(t, "channel", room, "live", surface);
    if (parentId) await built.sessions.setParentSession(s.id, parentId);
    await built.sessions.updateTitle(s.id, title);
    await built.sessions.append({ sessionId: s.id }, { kind: "AgentMessage", text: body });
    return s;
  };
  const turn = (
    threadRef: string,
    text: string,
    extra?: {
      actor?: string;
      botActor?: true;
      channelRef?: string;
      kind?: "channel" | "group";
      surface?: string;
      origin?: { kind: "automation"; fire?: true };
      publishMembers?: { externalId: string }[];
    },
  ) =>
    built.app.turn({
      surface: extra?.surface ?? "slack",
      actor: { externalId: extra?.actor ?? "U1" },
      ...(extra?.botActor ? { botActor: true } : {}),
      ...(extra?.origin ? { origin: extra.origin } : {}),
      conversation: {
        kind: extra?.kind ?? "channel",
        channelRef: extra?.channelRef ?? ch,
        threadRef,
        audience: [{ externalId: "U1" }, { externalId: "U2" }],
        publishMembers: extra?.publishMembers ?? [{ externalId: "alice@example.com" }, { externalId: "U2" }],
      },
      text,
    });
  await syncRoom(["alice@example.com", "U2"]);
  const roomId = (await turn("slack:C-LIVE:1", "kickoff")).sessionId!;
  const syscalls = turnTools.get("slack:C-LIVE:1")!.sessionSyscalls!;
  const child = await mk("agent:main:subagent:linked", "slack", "Secret Child Plan", "SECRET_CHILD_BODY", roomId);
  const peerId = (await turn("slack:C-LIVE:2", "SHARED_PEER_BODY")).sessionId!;
  await built.sessions.updateTitle(peerId, "Shared Peer Plan");
  const privWeb = await mk("web:U1:priv-room", "web", "Private Web Note", "PRIVATE_WEB_BODY");
  const otherChild = await mk("agent:main:subagent:other", "slack", "Other Tree Helper", "OTHER_TREE_BODY", peerId);
  for (const id of [roomId, child.id, peerId, privWeb.id, otherChild.id]) {
    await built.sessions.addParticipant(id, "U1");
    await built.sessions.addParticipant(id, "U2");
  }
  await built.app.turn(dm("U1", "SHARED_PEER_BODY", "web:U1:dm-leak"));
  await built.runs.enqueue({
    sessionId: child.threadRef,
    request: {
      surface: "slack",
      actor: { id: "alice@example.com", type: "internal" },
      conversation: { kind: "channel", channelRef: ch, threadRef: child.threadRef, audience: [] },
      origin: { kind: "human" },
      text: "work",
    },
  });
  const cases: [string, string[], boolean, boolean, string[], boolean, string[]][] = [
    ["linked-internal", ["alice@example.com", "U2"], false, true, [peerId, roomId], true, [peerId]],
    ["new-member", ["alice@example.com", "U2", "U3"], false, false, [], true, []],
    ["guest-joined", ["alice@example.com", "U2", "G1"], false, false, [], false, []],
    ["external-channel", ["alice@example.com", "U2"], true, false, [], false, []],
  ];
  for (const [name, members, isExternal, ok, list, searchOk, hits] of cases) {
    await syncRoom(members, [ch], isExternal);
    const childRead = await syscalls.read({ target: child.id });
    const childJson = JSON.stringify(childRead);
    assert.equal(childRead.ok, ok, name);
    assert.equal(childJson.includes("Secret Child Plan") && childJson.includes("SECRET_CHILD_BODY"), ok, name);
    if (!ok) assert.equal(childJson.includes("activity"), false, name);
    const childPeer = await syscalls.read({ target: child.id, peer: true });
    assert.equal(childPeer.ok, false, name);
    assert.equal(JSON.stringify(childPeer).includes("Secret Child Plan"), ok, name);
    const kids = await syscalls.read({});
    assert.ok(kids.ok && kids.mode === "children" && kids.children.length === (ok ? 1 : 0), name);
    if (ok) assert.match(kids.children[0]?.lastSaid ?? "", /SECRET_CHILD_BODY/, name);
    assert.equal((await syscalls.liveSubagents!()).includes("Secret Child Plan"), ok, name);
    for (const r of [
      await syscalls.read({ target: peerId, peer: true }),
      await syscalls.write({ target: peerId, text: "p", wake: false }),
    ]) {
      assert.equal(r.ok, ok, name);
      assert.equal(JSON.stringify(r).includes("Shared Peer Plan"), ok, name);
    }
    for (const hidden of [privWeb.id, otherChild.id]) {
      for (const d of [await syscalls.read({ target: hidden }), await syscalls.write({ target: hidden, text: "x" })]) {
        const txt = JSON.stringify(d);
        assert.equal(d.ok || txt.includes("Private Web Note") || txt.includes("Other Tree Helper"), false, name);
      }
    }
    const listed = await syscalls.list!();
    assert.ok(listed.ok, name);
    assert.deepEqual(listed.sessions.map((s) => s.sessionId).sort(), [...list].sort(), name);
    if (searchOk) {
      const found = await syscalls.search!({ query: "SHARED_PEER_BODY" });
      assert.deepEqual([...new Set(found.hits.map((h) => h.metadata?.sessionId))], hits, name);
    } else {
      await assert.rejects(() => syscalls.search!({ query: "SHARED_PEER_BODY" }), /all-internal/, name);
    }
  }
  await syncRoom(["alice@example.com", "U2"]);
  assert.equal(
    (await turnTools.get("slack:C-LIVE:2")!.sessionSyscalls!.write({ target: roomId, text: "M", wake: false })).ok,
    true,
  );
  await syncRoom(["alice@example.com", "U2", "U3"]);
  assert.deepEqual(await syscalls.receive!(0), []);
  await syncRoom(["alice@example.com", "U2"]);
  assert.equal((await syscalls.receive!(0)).length, 1);
  for (const [m, r] of [
    [["alice@example.com", "U2"], []],
    [["U2"], [ch]],
  ] as [string[], string[]][]) {
    await syncRoom(m, r);
    assert.equal(await syscalls.liveSubagents!(), "");
  }
  let listCalls = 0;
  const origList = built.app.listSessions;
  built.app.listSessions = async (...args) => ((listCalls += 1), origList(...args));
  await syncRoom(["alice@example.com", "U2"]);
  assert.equal((await syscalls.read({ target: peerId, peer: true })).ok, true);
  assert.equal(listCalls, 0);
  const dmRes = await built.app.turn(dm("U1", "private dm", "web:U1:dm-own"));
  const dmScope = scopeId("personal", "alice@example.com");
  const dmChild = await built.sessions.getOrCreateByThread(
    "agent:main:subagent:dm-c1",
    "dm",
    dmScope,
    undefined,
    "web",
  );
  await built.sessions.setParentSession(dmChild.id, dmRes.sessionId!);
  const dmGrand = await built.sessions.getOrCreateByThread(
    "agent:main:subagent:dm-c2",
    "dm",
    dmScope,
    undefined,
    "web",
  );
  await built.sessions.setParentSession(dmGrand.id, dmChild.id);
  await built.sessions.addParticipant(dmGrand.id, "U1");
  const origGet = built.sessions.get;
  const fetched: string[] = [];
  built.sessions.get = async (id) => (fetched.push(id), origGet(id));
  assert.equal((await turnTools.get("web:U1:dm-own")!.sessionSyscalls!.read({ target: dmGrand.id })).ok, true);
  assert.equal(fetched.includes(dmChild.id), false);
  built.sessions.get = origGet;
  const proj = (await built.app.createProject("alice@example.com", "LiveProj"))!;
  await built.app.addProjectMember(proj.id, "alice@example.com", "U2");
  const pOpts = { kind: "group" as const, channelRef: projectGroupRef(proj.id), surface: "web" };
  assert.ok((await turn("web:U1:proj-1", "p1", pOpts)).sessionId);
  const projPeerId = (await turn("web:U1:proj-2", "p2", pOpts)).sessionId!;
  await Promise.all([built.sessions.addParticipant(projPeerId, "U1"), built.sessions.addParticipant(projPeerId, "U2")]);
  const projSyscalls = turnTools.get("web:U1:proj-1")!.sessionSyscalls!;
  assert.equal((await built.projects.listForMember("U1", [proj.id])).length, 1);
  assert.equal(await built.projects.membership(projectGroupRef(proj.id), "U1"), true);
  assert.equal((await built.projects.rename(proj.id, "U1", "LiveProj2")).status, "ok");
  assert.ok(await built.app.getSessionForViewer(projPeerId, { actorId: "U1" }));
  assert.equal((await projSyscalls.read({ target: projPeerId, peer: true })).ok, true);
  await built.app.upsertChannels(
    [{ channelId: "C-PROJ", name: "proj", isPrivate: true }],
    ["U1", "U3"].map((principalId) => ({ channelId: "C-PROJ", principalId })),
    Date.now(),
    ["C-PROJ"],
  );
  assert.equal((await built.app.setProjectSlackChannel(proj.id, "U1", "C-PROJ")).status, "ok");
  const verBeforeAlias = (await built.projects.get(proj.id))!.updatedAt;
  assert.equal((await built.projects.members(projectGroupRef(proj.id)))!.length, 3);
  await built.projects.syncChannelMembers(proj.id, ["alice@example.com", "U3"], "proj");
  assert.equal((await built.projects.get(proj.id))!.updatedAt, verBeforeAlias);
  assert.equal((await projSyscalls.read({ target: projPeerId, peer: true })).ok, false);
  assert.equal((await built.app.setProjectSlackChannel(proj.id, "U1", null)).status, "ok");
  assert.ok(await built.sessions.getForParticipant(projPeerId, "alice@example.com"));
  assert.equal(await built.sessions.getForParticipant(projPeerId, "U3"), null);
  await syncRoom(["alice@example.com", "U2"]);
  const botRes = await turn("slack:C-LIVE:bot", "bot", { actor: "U2", botActor: true });
  await built.sessions.addParticipant(botRes.sessionId!, "U1");
  const botList = await turnTools.get("slack:C-LIVE:bot")!.sessionSyscalls!.list!();
  assert.ok(botList.ok && botList.sessions.some((s) => s.sessionId === botRes.sessionId));
  await syncRoom(["alice@example.com", "U2"]);
  const opened = await syscalls.open({ task: "read family" });
  assert.ok(opened.ok);
  const openedSession = (await built.sessions.get(opened.sessionId))!;
  await turn(openedSession.threadRef, "check");
  const kidSyscalls = turnTools.get(openedSession.threadRef)!.sessionSyscalls!;
  assert.equal(
    (await kidSyscalls.read({ target: roomId })).ok && (await kidSyscalls.read({ target: child.id })).ok,
    true,
  );
  assert.equal((await kidSyscalls.write({ target: roomId, text: "child-mail", wake: false })).ok, true);
  await syncRoom(["alice@example.com", "U2", "U3"]);
  assert.equal(
    (await kidSyscalls.read({ target: roomId })).ok || (await kidSyscalls.read({ target: child.id })).ok,
    false,
  );
  await syncRoom(["alice@example.com", "U2", "G1"]);
  assert.deepEqual(await syscalls.receive!(0), []);
  await syncRoom(["alice@example.com", "U2"]);
  const bigMembers = [
    ...["alice@example.com", "U2", "U3"].map((externalId) => ({ externalId })),
    ...Array.from({ length: 320 }, (_, i) => ({ externalId: `large-member-${i}-${"x".repeat(32)}` })),
  ];
  await turn("slack:C-LIVE:large", "big", { publishMembers: bigMembers });
  assert.equal(
    (await turnTools.get("slack:C-LIVE:large")!.sessionSyscalls!.read({ target: peerId, peer: true })).ok,
    false,
  );
  await syncRoom(["alice@example.com", "U2"]);
  await turn("cron:C-LIVE:1", "auto", {
    actor: scopeActor(scopeId("channel", ch)),
    origin: { kind: "automation", fire: true },
  });
  const autoSyscalls = turnTools.get("cron:C-LIVE:1")!.sessionSyscalls!;
  const autoOpen = await autoSyscalls.open({ task: "auto child" });
  assert.ok(autoOpen.ok);
  const autoKids = await autoSyscalls.read({});
  assert.equal((await autoSyscalls.read({ target: autoOpen.sessionId })).ok, true);
  assert.ok(
    autoKids.ok && autoKids.mode === "children" && autoKids.children.some((c) => c.sessionId === autoOpen.sessionId),
  );
  await syncRoom(["alice@example.com", "U2", "U3"]);
  const autoKidsAfter = await autoSyscalls.read({});
  assert.equal((await autoSyscalls.read({ target: autoOpen.sessionId })).ok, false);
  assert.ok(autoKidsAfter.ok && autoKidsAfter.mode === "children" && autoKidsAfter.children.length === 0);
});

test("sessions a turn starts or forks keep its provenance and accept messages once their first message runs", async () => {
  const mock = createMockAgent();
  const turnTools = new Map<string, ToolContext>();
  const built = buildApp(testConfig({ signingSecret: SECRET, workers: 1 }), {
    agent: { ...mock, runTurn: (turn) => (turnTools.set(turn.session.threadRef, turn.tools), mock.runTurn(turn)) },
  });
  built.runtime.start();
  const turn = { ...dm("U1", "plan", "web:U1:starter"), surface: "web", origin: { kind: "human" as const } };
  const { sessionId } = await built.app.turn(turn);
  const tool = turnTools.get("web:U1:starter")!.sessionSyscalls!;
  for (const fork of [false, true]) {
    const started = await tool.start!({ text: "draft the launch post", fork });
    assert.ok(started.ok);
    const [run] = await built.runs.inFlightForThread((await built.sessions.get(started.sessionId))!.threadRef);
    assert.deepEqual([run!.request.origin, run!.request.sessionSenderId], [{ kind: "human" }, sessionId]);
    assert.ok(run!.request.delegatingRunId);
    await built.runs.waitFor(run!.id, 30_000);
    assert.equal((await tool.write({ target: started.sessionId, text: "status?" })).ok, true);
  }
});
