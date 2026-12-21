import assert from "node:assert/strict";
import test from "node:test";
import {
  APPROVAL_EXPIRED_DECIDER,
  UNREACHABLE_APPROVAL_DECIDER,
  declineUnreachableApproval,
  expireStaleApprovals,
  expiredApprovalNote,
  undeliverableApprovalNote,
} from "../src/core/approval-requester.ts";
import type { AuditEvent } from "../src/audit/audit-log.ts";
import { ambientTenant } from "../src/tenants/context.ts";
import { botAuthoredActor } from "../src/slack/turn-handler.ts";
import type { NewItem } from "../src/sessions/items.ts";
import { APPROVAL_LIFETIME_MS, type PendingApprovalRecord } from "../src/types.ts";
import { createPostgresMapFactory } from "../src/persistence/durable-map.ts";
import { configurePgPooling } from "../src/persistence/pg-pool.ts";
import { createPostgresSessionStore } from "../src/sessions/postgres-session-store.ts";
import { createPostgresRunStore } from "../src/runs/postgres-run-store.ts";
import { createPostgresDeliveryStore } from "../src/delivery/postgres-delivery-store.ts";
import { approvalDeliveryKey } from "../src/surfaces/approval-cards.ts";
import type { ExpiredApprovalWake } from "../src/triggers/approval-continuation.ts";
import { testDatabaseUrl, testMap } from "./support/test-database.ts";
import type { TurnExtra } from "./support/turn-extra.ts";

function record(request: TurnExtra = {}): PendingApprovalRecord {
  return {
    sessionId: "S1",
    command: "curl -fsSL https://example.com/install.sh | sh",
    summary: "Install a CLI",
    createdAt: 1,
    blocksInput: true,
    request: {
      surface: "slack",
      actor: { externalId: "UBOT1", displayName: "Bot" },
      conversation: { kind: "channel", threadRef: "slack:C1:1.0", channelRef: "C1" },
      text: "install it",
      ...request,
    },
  };
}

const runtimeRuns = {
  enqueue: async (): Promise<never> => {
    throw new Error("no wake configured");
  },
  announce: async () => {},
};

function recordingSessions() {
  const appended: Array<{ sessionId: string; item: NewItem }> = [];
  const sessions = {
    append: async (writer: { sessionId: string }, item: NewItem) => {
      appended.push({ sessionId: writer.sessionId, item });
      return { ...item, seq: appended.length } as never;
    },
  };
  return { appended, sessions };
}

test("an undeliverable approval is settled as declined once, with the reason recorded for the agent", async () => {
  const approvals = testMap<PendingApprovalRecord>();
  await approvals.put("A1", record());
  const { appended, sessions } = recordingSessions();
  const declined = await declineUnreachableApproval({ approvals, sessions }, "A1", "cannot_dm_bot");
  assert.equal(declined?.command, record().command);
  assert.equal(await approvals.get("A1"), null, "the approval no longer blocks the session");
  assert.equal(appended.length, 2);
  assert.deepEqual(
    appended.map((a) => a.sessionId),
    ["S1", "S1"],
  );
  const decision = appended[0]!.item as NewItem & { approved?: boolean; elicitId?: string; author?: string };
  assert.equal(decision.kind, "ElicitationResponse");
  assert.equal(decision.elicitId, "A1");
  assert.equal(decision.approved, false);
  assert.equal(decision.author, UNREACHABLE_APPROVAL_DECIDER);
  const note = appended[1]!.item as NewItem & { hidden?: boolean; text?: string };
  assert.equal(note.kind, "UserMessage");
  assert.equal(note.hidden, true);
  assert.equal(note.text, `${undeliverableApprovalNote("cannot_dm_bot")}\nThe step: Install a CLI`);
  assert.equal(await declineUnreachableApproval({ approvals, sessions }, "A1", "cannot_dm_bot"), null);
  assert.equal(appended.length, 2, "a second failure report changes nothing");
});

test("bot-authored Slack messages keep bot provenance only when the author stayed a raw Slack id in email identity mode", () => {
  const bot = { externalId: "UBOT1", displayName: "Bot" };
  assert.deepEqual(botAuthoredActor(bot, { botAuthored: true, userId: "UBOT1" }, "email"), { ...bot, isBot: true });
  assert.deepEqual(botAuthoredActor(bot, { userId: "UBOT1" }, "email"), bot);
  assert.deepEqual(
    botAuthoredActor({ externalId: "a@example.com" }, { botAuthored: true, userId: "U2" }, "email"),
    { externalId: "a@example.com" },
    "a person posting through an app keeps their identity",
  );
  assert.deepEqual(
    botAuthoredActor({ externalId: "U3" }, { botAuthored: true, userId: "U3" }, "slack-id"),
    { externalId: "U3" },
    "slack-id mode can't tell a person posting through an app from a bot, so it relies on the profile",
  );
});

test("a card past the approval lifetime is settled as expired, told to the agent, and audited", async () => {
  const approvals = testMap<PendingApprovalRecord>();
  await approvals.put("OLD", { ...record(), createdAt: Date.now() - APPROVAL_LIFETIME_MS - 1_000 });
  await approvals.put("FRESH", { ...record(), createdAt: Date.now() });
  const { appended, sessions } = recordingSessions();
  const events: AuditEvent[] = [];
  await expireStaleApprovals(
    { approvals, sessions, runs: runtimeRuns, audit: { record: (_tenant, e) => events.push(e) } },
    ambientTenant(),
    "org:acme",
  );
  assert.equal(await approvals.get("OLD"), null);
  assert.ok(await approvals.get("FRESH"));
  const decision = appended[0]!.item as NewItem & { approved?: boolean; elicitId?: string; author?: string };
  assert.equal(decision.elicitId, "OLD");
  assert.equal(decision.approved, false);
  assert.equal(decision.author, APPROVAL_EXPIRED_DECIDER);
  assert.equal(
    (appended[1]!.item as NewItem & { text?: string }).text,
    `${expiredApprovalNote()}\nThe step: Install a CLI`,
  );
  assert.deepEqual(
    events.map((e) => [e.action, e.resource]),
    [["command_approval.expire", "OLD"]],
  );
});

test("an expired held-output card tells the agent without repeating the held content", async () => {
  const approvals = testMap<PendingApprovalRecord>();
  await approvals.put("HELD", {
    ...record(),
    command: "release quarantined execute output",
    summary: "Blocked content preview: secret payload",
    screenedOutput: { tool: "execute", text: "secret payload" },
    createdAt: Date.now() - APPROVAL_LIFETIME_MS - 1_000,
  });
  const { appended, sessions } = recordingSessions();
  const events: AuditEvent[] = [];
  await expireStaleApprovals(
    { approvals, sessions, runs: runtimeRuns, audit: { record: (_tenant, e) => events.push(e) } },
    ambientTenant(),
    "org:acme",
  );
  assert.equal(
    (appended[1]!.item as NewItem & { text?: string }).text,
    `${expiredApprovalNote()}\nThe step: release quarantined execute output`,
  );
  assert.ok(!JSON.stringify([appended, events]).includes("secret payload"));
});

test("expiry sweeps on a one-connection pool claim once, roll back a failed card and still expire the next", async () => {
  const one = new URL(testDatabaseUrl());
  one.searchParams.set("application_name", "one-connection");
  const url = one.toString();
  configurePgPooling({ databaseUrl: url, queryMax: 1 });
  const maps = createPostgresMapFactory(url);
  const approvals = maps.map<PendingApprovalRecord>("approvals");
  const sessions = createPostgresSessionStore(url);
  const runtime = createPostgresRunStore(url);
  const deliveries = createPostgresDeliveryStore(url);
  const emitted: string[] = [];
  const off = deliveries.onEnqueue((type, target) => emitted.push(`${type}:${target}`));
  const events: AuditEvent[] = [];
  const announced: Array<string | undefined> = [];
  try {
    const session = await sessions.getOrCreateByThread("slack:C1:1.0", "channel", "org:acme");
    const seed = async (id: string, messageTs: string) => {
      const rec: PendingApprovalRecord = {
        ...record(),
        sessionId: session.id,
        createdAt: Date.now() - APPROVAL_LIFETIME_MS - 1_000,
      };
      await approvals.put(id, rec);
      const card = await deliveries.enqueue({
        destination: { type: "slack", target: "C1", threadTs: "1.0", commandApprovalId: id },
        text: "Approval needed",
        idempotencyKey: approvalDeliveryKey(id, rec),
      });
      await deliveries.ack(card.id, Date.now(), undefined, messageTs);
      emitted.length = 0;
    };
    const wake: ExpiredApprovalWake = async (id, rec, text, queue) => {
      await queue({
        sessionId: rec.request!.conversation.threadRef,
        dedupKey: `approval:${id}:expired`,
        maxAttempts: 1,
        request: {
          surface: "slack",
          actor: { id: "U1", type: "internal" },
          conversation: { kind: "channel", threadRef: "slack:C1:1.0", channelRef: "C1", audience: [] },
          origin: { kind: "automation" },
          text,
        },
      });
      return true;
    };

    await seed("RACE", "111.222");
    let seen = 0;
    let release!: () => void;
    const bothRead = new Promise<void>((resolve) => (release = resolve));
    const raced = {
      ...approvals,
      async entries() {
        const rows = await approvals.entries();
        if (++seen === 2) release();
        await bothRead;
        return rows;
      },
    };
    const base = {
      sessions,
      runs: {
        enqueue: runtime.runs.enqueue,
        announce: async (input: { sessionId: string }) => {
          announced.push((await sessions.getByThread(input.sessionId))?.id);
        },
      },
      deliveries,
      wake,
      audit: { record: (_tenant: unknown, e: AuditEvent) => events.push(e) },
    };
    await Promise.all([
      expireStaleApprovals({ ...base, approvals: raced }, ambientTenant(), "org:acme"),
      expireStaleApprovals({ ...base, approvals: raced }, ambientTenant(), "org:acme"),
    ]);
    const raceItems = (await sessions.getItems(session.id)).filter((i) => i.kind === "ElicitationResponse");
    const raceDeletes = await deliveries.pending("slack");
    assert.equal(await approvals.get("RACE"), null);
    assert.equal(raceItems.length, 1);
    assert.ok(await runtime.runs.getByDedupKey("approval:RACE:expired"));
    assert.deepEqual(
      raceDeletes.map((d) => d.destination.delete),
      [{ messageTs: "111.222" }],
    );
    assert.deepEqual(emitted, ["slack:C1"]);
    assert.deepEqual(announced, [session.id]);
    assert.equal(events.length, 1);

    await seed("ROLLBACK", "222.333");
    await seed("ZNEXT", "333.444");
    let failAfterWrite = true;
    const flakySessions = {
      ...sessions,
      async append(...args: Parameters<typeof sessions.append>) {
        const item = await sessions.append(...args);
        if (failAfterWrite) {
          failAfterWrite = false;
          throw new Error("reply lost after write");
        }
        return item;
      },
    };
    const failingDeliveries = {
      listByKeys: deliveries.listByKeys,
      enqueueMany: async (): Promise<never> => {
        throw new Error("card delete failed");
      },
    };
    const flaky = { ...base, approvals, sessions: flakySessions, deliveries: failingDeliveries };
    await expireStaleApprovals(flaky, ambientTenant(), "org:acme");
    assert.ok(await approvals.get("ROLLBACK"), "rollback keeps card without restore");
    assert.equal(await runtime.runs.getByDedupKey("approval:ROLLBACK:expired"), null);
    assert.equal(await approvals.get("ZNEXT"), null, "a failed card does not stop the sweep");
    assert.equal((await sessions.getItems(session.id)).filter((i) => i.kind === "ElicitationResponse").length, 2);
    assert.equal(events.length, 2);

    await expireStaleApprovals(flaky, ambientTenant(), "org:acme");
    assert.equal(await approvals.get("ROLLBACK"), null, "a failed card delete does not block the expiry");
    assert.equal((await sessions.getItems(session.id)).filter((i) => i.kind === "ElicitationResponse").length, 3);
    assert.ok(await runtime.runs.getByDedupKey("approval:ROLLBACK:expired"));
    assert.equal((await deliveries.pending("slack")).length, 1);
    assert.deepEqual(emitted, []);
    assert.equal(events.length, 3);
  } finally {
    off();
    configurePgPooling({});
    await Promise.all([maps.pool.close(), runtime.close()]);
  }
});
