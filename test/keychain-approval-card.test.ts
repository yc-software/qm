import { test } from "node:test";
import assert from "node:assert/strict";
import { createKeychain, type KeychainAsk, type KeychainGrant } from "../src/credentials/keychain.ts";
import {
  approvalCardDestination,
  approvalWaitingDestination,
  createKeychainApprovals,
} from "../src/credentials/keychain-approval.ts";
import { deriveConnectorKey } from "../src/connectors/connector-client-store.ts";
import { createIdentityService } from "../src/identity/identity-service.ts";
import {
  keychainApprovalMessage,
  keychainWaitingMessage,
  deliverKeychainCard,
  registerKeychainApprovalActions,
} from "../src/slack/keychain-approvals.ts";
import { approvalOriginUrl } from "../src/slack/approval-cards.ts";
import type { App } from "../src/api/app.ts";
import type { Directory } from "../src/slack/directory.ts";
import type { SlackCoreClient } from "../src/api/slack-core-client.ts";
import { createPostgresSessionStore } from "../src/sessions/postgres-session-store.ts";
import { testAdvisoryLock, testDatabaseUrl, testMap } from "./support/test-database.ts";
import { personalScope } from "../src/types.ts";

async function fixture() {
  let now = Date.now();
  let member = true;
  const grants = testMap<KeychainGrant>();
  const asks = testMap<KeychainAsk>();
  const keychain = createKeychain({
    lock: testAdvisoryLock(),
    creds: testMap(),
    grants,
    asks,
    key: deriveConnectorKey("native-approval-test"),
    now: () => now,
  });
  const credential = await keychain.save({ ownerId: "alice@example.com", service: "aws", secret: "fixture-secret" });
  const sessions = createPostgresSessionStore(testDatabaseUrl());
  const session = await sessions.getOrCreateByThread("web:alice:fixture", "dm", personalScope("alice@example.com"));
  await sessions.addParticipant(session.id, "alice@example.com");
  const { ask } = await keychain.createAsk({
    credentialId: credential.id,
    requesterId: "alice@example.com",
    requesterScopeId: personalScope("alice@example.com"),
    requesterThreadRef: session.threadRef,
    requesterSeq: 120,
    requestedMode: "standing",
    purpose: "Read the nightly report",
  });
  const resumed: string[] = [];
  const app = {
    belongsToScope: async () => member,
    listContexts: async () => [{ scopeId: ask.requesterScopeId, name: "the Reports conversation" }],
  } as unknown as Pick<App, "belongsToScope" | "listContexts">;
  const identity = createIdentityService(testMap(), { externalMembers: testMap() });
  const enqueued: Array<{ destination: { target: string; keychainAskId?: string }; idempotencyKey?: string }> = [];
  const approvals = createKeychainApprovals({
    deliveries: {
      enqueue: async (d: any) => {
        enqueued.push(d);
        return d;
      },
    },
    keychain,
    app,
    sessions,
    identity,
    resume: async (resolved) => {
      resumed.push(resolved.id);
    },
  });
  return {
    keychain,
    grants,
    asks,
    ask,
    session,
    sessions,
    approvals,
    resumed,
    enqueued,
    revokeMembership: () => {
      member = false;
    },
    expire: () => {
      now += 25 * 3600_000;
    },
  };
}

test("native approval persists the explicit duration, resumes once, and replays without minting another grant", async () => {
  const f = await fixture();
  const decide = (decision: "standing" | "deny") =>
    f.approvals.decide(f.ask.id, { externalId: "alice@example.com" }, decision);
  const outcomes = await Promise.all([decide("standing"), decide("standing")]);
  outcomes.push(await decide("deny"));
  assert.ok(outcomes.every((view) => view.ask.status === "approved"));
  assert.equal((await f.keychain.getAsk(f.ask.id))?.status, "approved");
  const grants = await f.grants.all();
  assert.equal(grants.length, 1);
  assert.equal(grants[0]!.mode, "standing");
  assert.equal(grants[0]!.audienceScopeId, f.ask.requesterScopeId);
  assert.equal(f.resumed.length, 1);
  assert.equal(outcomes[0]!.seq, 120);
});

test("one-time and denial decisions keep their exact meaning", async () => {
  for (const decision of ["once", "deny"] as const) {
    const f = await fixture();
    const view = await f.approvals.decide(f.ask.id, { externalId: "alice@example.com" }, decision);
    assert.equal(view.ask.status, decision === "deny" ? "declined" : "approved");
    assert.equal((await f.grants.all()).length, decision === "deny" ? 0 : 1);
    if (decision === "once") assert.equal(view.mode, "once");
  }
});

test("wrong owner, revoked membership, and expired requests never grant access", async () => {
  const f = await fixture();
  await assert.rejects(
    f.approvals.decide(f.ask.id, { externalId: "other@example.com" }, "standing"),
    /Only the credential owner/,
  );
  f.revokeMembership();
  await assert.rejects(
    f.approvals.decide(f.ask.id, { externalId: "alice@example.com" }, "standing"),
    /still have access/,
  );
  const expired = await fixture();
  expired.expire();
  assert.equal(
    (await expired.approvals.decide(expired.ask.id, { externalId: "alice@example.com" }, "standing")).ask.status,
    "expired",
  );
  assert.equal((await f.grants.all()).length, 0);
  assert.equal((await expired.grants.all()).length, 0);
});

test("the card links the conversation inline and omits command-policy fields", async () => {
  const f = await fixture();
  const view = (await f.approvals.get(f.ask.id, "alice@example.com"))!;
  const origin = await approvalOriginUrl(view, {}, "https://qm.example/web-ui");
  assert.equal(origin, `https://qm.example/web-ui/s/${f.session.id}?seq=120`);
  const card = keychainApprovalMessage(view, origin);
  const wire = JSON.stringify(card);
  assert.match(wire, /\|in the Reports conversation>/);
  assert.doesNotMatch(wire, /Command:|Flagged as:|Allow session|fixture-secret/);
  assert.match(wire, /ongoing access across your personal conversations/);
  for (const [scope, audience] of [
    ["channel:C1", "this channel"],
    ["group:project", "this group"],
  ] as const) {
    const scoped = keychainApprovalMessage({ ...view, ask: { ...view.ask, requesterScopeId: scope } }, origin);
    assert.ok(JSON.stringify(scoped).includes(`ongoing access across ${audience}`));
  }
  const buttons = (shown: typeof card) =>
    (shown.blocks.at(-1) as any).elements.map((b: any) => [b.text.text, b.action_id, b.style]);
  const labels = [
    ["Allow", "keychain_allow_once"],
    ["Always allow", "keychain_allow_always"],
    ["Decline", "keychain_deny"],
  ];
  const once = keychainApprovalMessage({ ...view, ask: { ...view.ask, requestedMode: "once" } }, origin);
  assert.deepEqual(buttons(once), [
    [...labels[0]!, "primary"],
    [...labels[1]!, undefined],
    [...labels[2]!, undefined],
  ]);
  assert.deepEqual(buttons(card), [
    [...labels[0]!, undefined],
    [...labels[1]!, "primary"],
    [...labels[2]!, undefined],
  ]);
  assert.equal(card.text, "Use your aws credential in the Reports conversation?");
  assert.doesNotMatch(wire, /Why:/);
  assert.ok(!wire.includes(view.ask.purpose), "the card never echoes the requester's purpose text");
  const settled = keychainApprovalMessage(
    { ...view, ask: { ...view.ask, status: "approved" }, mode: "standing" },
    origin,
  );
  assert.doesNotMatch(JSON.stringify(settled), /action_id/);
  assert.equal(
    settled.text,
    "✅ Always allowed · aws credential in the Reports conversation\nCovers ongoing access across your personal conversations.",
  );
  const ended = (status: "declined" | "expired") =>
    keychainApprovalMessage({ ...view, ask: { ...view.ask, status } }).text;
  assert.deepEqual(
    [ended("declined"), ended("expired")],
    [
      "Declined · aws credential in the Reports conversation",
      "No longer active · aws credential in the Reports conversation",
    ],
  );
});

test("Slack action records the authenticated clicker before displaying success", async () => {
  const f = await fixture();
  let handler: (args: any) => Promise<void> = async () => {};
  const updates: unknown[] = [];
  registerKeychainApprovalActions(
    {
      action: (_pattern, fn) => {
        handler = fn;
      },
    },
    {
      core: { keychainApprovals: f.approvals } as SlackCoreClient,
      directory: {
        classifyActor: async (_client, id) => ({
          externalId: id === "UOWNER" ? "alice@example.com" : "other@example.com",
        }),
      } as Directory,
    },
  );
  const errors: unknown[] = [];
  const client = {
    chat: {
      update: async (body: any) => {
        assert.equal((await f.keychain.getAsk(f.ask.id))?.status, "approved");
        updates.push(body);
      },
      postEphemeral: async (body: unknown) => {
        errors.push(body);
      },
    },
  };
  const args = {
    ack: async () => {},
    body: { user: { id: "UOTHER" }, channel: { id: "D1" }, message: { ts: "1.2" } },
    action: { action_id: "keychain_allow_always", value: f.ask.id },
    client,
  };
  await handler(args);
  assert.equal(updates.length, 0);
  assert.equal(errors.length, 1);
  await handler({ ...args, body: { ...args.body, user: { id: "UOWNER" } } });
  assert.equal(updates.length, 1);
});

test("a crash after grant persistence recovers approval before denial or expiry", async () => {
  for (const expire of [false, true]) {
    const f = await fixture();
    const merge = f.asks.merge.bind(f.asks);
    let fail = true;
    f.asks.merge = async (id, patch) => {
      if (fail && patch.status === "approved") {
        fail = false;
        throw new Error("injected persistence failure");
      }
      return merge(id, patch);
    };
    await assert.rejects(f.approvals.decide(f.ask.id, { externalId: "alice@example.com" }, "standing"), /injected/);
    if (expire) f.expire();
    const replay = await f.approvals.decide(f.ask.id, { externalId: "alice@example.com" }, "deny");
    assert.equal(replay.ask.status, "approved");
    assert.equal(replay.mode, "standing");
    assert.equal((await f.grants.all()).length, 1);
    assert.equal((await f.keychain.unnotifiedResolvedAsks(Date.now())).length, 1);
  }
});

test("an expired notification cannot hide an approval recovered after a failed write", async () => {
  for (const notifyBeforeRecovery of [true, false]) {
    const f = await fixture();
    const put = f.grants.putIfAbsent.bind(f.grants);
    let release!: () => void;
    let entered!: () => void;
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const paused = new Promise<void>((resolve) => {
      release = resolve;
    });
    f.grants.putIfAbsent = async (id, grant) => {
      entered();
      await paused;
      return put(id, grant);
    };
    const merge = f.asks.merge.bind(f.asks);
    f.asks.merge = async (id, patch) => {
      if (patch.status === "approved") throw new Error("injected persistence failure");
      return merge(id, patch);
    };
    const approving = assert.rejects(
      f.approvals.decide(f.ask.id, { externalId: "alice@example.com" }, "standing"),
      /injected/,
    );
    await started;
    f.expire();
    assert.equal((await f.keychain.getAsk(f.ask.id))?.status, "expired");
    if (notifyBeforeRecovery) await f.keychain.markAskNotified(f.ask.id, "expired");
    release();
    await approving;
    assert.equal((await f.keychain.getAsk(f.ask.id))?.status, "approved");
    if (!notifyBeforeRecovery) await f.keychain.markAskNotified(f.ask.id, "expired");
    assert.equal((await f.keychain.unnotifiedResolvedAsks(Date.now())).length, 1);
    await f.keychain.markAskNotified(f.ask.id, "approved");
    assert.equal((await f.keychain.unnotifiedResolvedAsks(Date.now())).length, 0);
  }
});

test("approval labels use the owner's session title without exposing inaccessible titles", async () => {
  const f = await fixture();
  await f.sessions.updateTitle(f.session.id, "Nightly report");
  await f.sessions.updateParticipantView(f.session.id, "alice@example.com", { title: "My nightly report" });
  const view = (await f.approvals.get(f.ask.id, "alice@example.com"))!;
  assert.equal(view.conversation, "My nightly report");
  assert.match(JSON.stringify(keychainApprovalMessage(view, "https://qm.example/s/test")), /\|in My nightly report>/);
  f.sessions.getForParticipant = async () => null;
  const hidden = (await f.approvals.get(f.ask.id, "alice@example.com"))!;
  assert.equal(hidden.conversation, "the Reports conversation");
  assert.equal(hidden.sessionId, undefined);
});

test("the card reaches only the owner; a shared Slack conversation gets a buttonless waiting line", () => {
  const ask = { id: "a1", ownerId: "alice", requesterId: "bob", requesterScopeId: "channel:C1" } as KeychainAsk;
  const slack = { type: "slack", target: "C1:1.2", audienceScopeId: "channel:C1" } as const;
  const inChannel = { ...ask, requesterDestination: slack };
  assert.equal(approvalCardDestination(inChannel)!.target, "alice", "a channel ask is decided in the owner's DM");
  assert.deepEqual(approvalWaitingDestination(inChannel), { ...slack, keychainAskId: "a1" });
  const group = { type: "group", target: "G1:1.2", audienceScopeId: "group:G1" };
  const inGroup = { ...ask, requesterScopeId: "group:G1", requesterDestination: group } as KeychainAsk;
  assert.equal(approvalCardDestination(inGroup)!.target, "alice");
  assert.equal(approvalWaitingDestination(inGroup)!.target, "G1:1.2");
  const dm = { type: "slack", target: "D1:1.2", audienceScopeId: personalScope("alice") };
  const inDm = { ...ask, requesterId: "alice", requesterScopeId: personalScope("alice"), requesterDestination: dm };
  assert.deepEqual(approvalCardDestination(inDm), { ...dm, keychainAskId: "a1" }, "the owner's own DM keeps it");
  assert.equal(approvalWaitingDestination(inDm), null);
  const bookface = {
    ...ask,
    requesterDestination: { type: "generic-chat", target: "g", audienceScopeId: "channel:C1" },
  };
  assert.equal(approvalCardDestination(bookface)!.target, "g", "hosts that hide others' buttons keep it in place");
  assert.equal(approvalWaitingDestination(bookface), null);
  const web = { type: "web", target: "web:x" };
  assert.equal(approvalCardDestination({ ...ask, requesterId: "alice", requesterDestination: web }), null);
  assert.equal(
    approvalCardDestination({ ...ask, requesterDestination: web })!.target,
    "alice",
    "a teammate's web ask reaches the owner",
  );
  const elsewhere = { type: "slack", target: "C9", audienceScopeId: "channel:C9" };
  assert.equal(
    approvalCardDestination({ ...ask, requesterDestination: elsewhere })!.target,
    "alice",
    "never outside the asking conversation",
  );
  const cronToCarol = { ...ask, requesterDestination: { type: "principal", target: "carol" } };
  assert.equal(approvalCardDestination(cronToCarol)!.target, "alice");
  const app = { id: "persona:p1" };
  const ada = { id: "p1", name: "Ada", app: app.id };
  const asAda = {
    ...cronToCarol,
    requesterDestination: { ...cronToCarol.requesterDestination, persona: ada },
  };
  const card = approvalCardDestination(asAda)!;
  assert.deepEqual(
    [card.persona, card.account],
    [ada, app],
    "a persona's ask reaches the owner as that persona, through its own app",
  );
  assert.equal(approvalCardDestination(ask)!.target, "alice");
});

test("a sub-agent request shows in both sessions, and deciding anywhere syncs the posted card", async () => {
  const f = await fixture();
  const child = await f.sessions.getOrCreateByThread(
    "agent:main:subagent:c1",
    "dm",
    personalScope("alice@example.com"),
  );
  await f.sessions.addParticipant(child.id, "alice@example.com");
  await f.sessions.setParentSession(child.id, f.session.id);
  const { ask } = await f.keychain.createAsk({
    credentialId: f.ask.credentialId,
    requesterId: "alice@example.com",
    requesterScopeId: personalScope("alice@example.com"),
    requesterThreadRef: child.threadRef,
    requesterDestination: { type: "slack", target: "D1:9.9" },
    purpose: "Read the report",
  });
  const view = (await f.approvals.card(ask.id))!;
  assert.equal(view.requesterSessionId, child.id);
  assert.equal(view.sessionId, f.session.id, "the parent sees it too");
  await f.approvals.decide(ask.id, { externalId: "alice@example.com" }, "standing");
  const sync = f.enqueued.find((d) => d.idempotencyKey === `ask:${ask.id}:resolved`);
  assert.equal(sync?.destination.keychainAskId, ask.id);

  const calls: Array<{ method: string; ts?: string }> = [];
  const client = {
    conversations: {
      replies: async () => ({
        messages: [
          {
            ts: "5.5",
            metadata: { event_type: "qm_delivery", event_payload: { idempotency_key: `ask:${ask.id}:notice` } },
          },
        ],
      }),
      history: async () => ({ messages: [] }),
    },
    chat: {
      update: async (a: { ts: string }) => calls.push({ method: "update", ts: a.ts }),
      postMessage: async () => calls.push({ method: "post" }),
      getPermalink: async () => ({}),
    },
  };
  const core = { keychainApprovals: f.approvals } as unknown as SlackCoreClient;
  await deliverKeychainCard(core, client, { ...sync!, destination: sync!.destination }, "D1", "9.9", undefined);
  assert.deepEqual(calls, [{ method: "update", ts: "5.5" }], "the original card is updated in place, not reposted");
});

test("a channel ask shows the channel a waiting line without buttons and settles it on decision", async () => {
  const f = await fixture();
  const channel = { type: "slack", target: "C1:7.7", audienceScopeId: "channel:C1" } as const;
  const { ask } = await f.keychain.createAsk({
    credentialId: f.ask.credentialId,
    requesterId: "bob@example.com",
    requesterScopeId: "channel:C1",
    requesterDestination: channel,
    purpose: "Audit the doc",
  });
  const [posts, updates]: any[][] = [[], []];
  const key = `ask:${ask.id}:waiting`;
  const client = {
    conversations: {
      replies: async () => ({
        messages: posts.length
          ? [{ ts: "8.8", metadata: { event_type: "qm_delivery", event_payload: { idempotency_key: key } } }]
          : [],
      }),
    },
    chat: {
      postMessage: async (a: any) => (posts.push(a), { ts: "8.8" }),
      update: async (a: any) => updates.push(a),
    },
  };
  const core = { keychainApprovals: f.approvals } as unknown as SlackCoreClient;
  const waiting = { idempotencyKey: key, destination: approvalWaitingDestination(ask)! };
  await deliverKeychainCard(core, client, waiting, "C1", "7.7", undefined);
  assert.equal(posts.length, 1);
  assert.deepEqual(
    posts[0].blocks.map((b: any) => [b.type, b.elements[0].text]),
    [["context", "⏳ Waiting on the credential owner to allow their aws credential here."]],
  );
  const view = (await f.approvals.card(ask.id))!;
  assert.match(keychainWaitingMessage({ ...view, ownerName: "Alice" }).text, /Waiting on Alice/);

  await f.approvals.decide(ask.id, { externalId: "alice@example.com" }, "once");
  const synced = f.enqueued.filter((d) => d.idempotencyKey?.startsWith(`ask:${ask.id}:`));
  assert.deepEqual(
    synced.map((d) => [d.idempotencyKey, d.destination.target]),
    [
      [`ask:${ask.id}:resolved`, "alice@example.com"],
      [`ask:${ask.id}:waiting:resolved`, "C1:7.7"],
    ],
  );
  await deliverKeychainCard(core, client, synced[1]!, "C1", "7.7", undefined);
  assert.equal(updates[0]?.ts, "8.8", "the waiting line settles in place");
  assert.match(JSON.stringify(updates[0]!.blocks), /Allowed/);
});

test("the card is posted without a preview of the conversation it links", async () => {
  const f = await fixture();
  const posts: Array<Record<string, unknown>> = [];
  const none = async () => ({ messages: [] });
  const client = {
    conversations: { replies: none, history: none },
    chat: { postMessage: async (args: Record<string, unknown>) => (posts.push(args), { ts: "5.5" }) },
  };
  const core = { keychainApprovals: f.approvals } as unknown as SlackCoreClient;
  const notice = { idempotencyKey: `ask:${f.ask.id}:notice`, destination: { keychainAskId: f.ask.id } };
  await deliverKeychainCard(core, client, notice, "D1", undefined, undefined);
  assert.deepEqual(
    posts.map((post) => post.unfurl_links),
    [false],
  );
});

test("a delivered interaction without source message metadata still decides and reports back", async () => {
  const f = await fixture();
  let handler: (args: any) => Promise<void> = async () => {};
  registerKeychainApprovalActions(
    {
      action: (_pattern, fn) => {
        handler = fn;
      },
    },
    {
      core: { keychainApprovals: f.approvals } as SlackCoreClient,
      directory: {
        classifyActor: async (_client, id) => ({
          externalId: id === "UOWNER" ? "alice@example.com" : "other@example.com",
        }),
      } as Directory,
    },
  );
  const updates: unknown[] = [];
  const dms: Array<{ channel: string; text: string }> = [];
  const client = {
    chat: {
      update: async (body: unknown) => {
        updates.push(body);
      },
      postEphemeral: async () => {
        throw new Error("no ephemeral without a channel");
      },
      postMessage: async (body: { channel: string; text: string }) => {
        dms.push(body);
      },
    },
  };
  const args = {
    ack: async () => {},
    body: { user: { id: "UOTHER" } },
    action: { action_id: "keychain_allow_always", value: f.ask.id },
    client,
  };
  await handler(args);
  assert.equal(dms.length, 1);
  assert.equal(dms[0]!.channel, "UOTHER");
  assert.match(dms[0]!.text, /Couldn't complete this approval/);
  assert.equal((await f.keychain.getAsk(f.ask.id))?.status, "pending");

  await handler({ ...args, body: { user: { id: "UOWNER" } } });
  assert.equal((await f.keychain.getAsk(f.ask.id))?.status, "approved");
  assert.equal(updates.length, 0);
  assert.equal(dms.length, 2);
  assert.equal(dms[1]!.channel, "UOWNER");
  assert.match(dms[1]!.text, /Always allowed/);
});
