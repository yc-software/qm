import { test, before } from "node:test";
import { testTenant } from "./support/test-tenant.ts";
import assert from "node:assert/strict";
import { createPostgresAuditLog } from "../src/admin/postgres-audit-log.ts";
import type { AuditEvent } from "../src/audit/audit-log.ts";
import { scopeId } from "../src/types.ts";

const URL = process.env.DATABASE_URL;
const skip = URL ? false : "set DATABASE_URL (a Postgres) to run the Postgres audit-log tests";

async function reset(): Promise<void> {
  if (!URL) return;
  const pg = (await import("pg")).default;
  const p = new pg.Pool({ connectionString: URL });
  await p.query("DELETE FROM audit_log");
  await p.query("DELETE FROM audit_resources");
  await p.end();
}

function ev(at: number, action: string, scope = scopeId("personal", "U1")): AuditEvent {
  return { at, principalId: "U1", action, resource: `r-${action}`, scopeLabel: scope };
}

before(() => reset());

test("pg audit log: tail returns newest `limit`, scoped, and reads-its-writes", { skip }, async () => {
  await reset();
  const log = createPostgresAuditLog(URL!);
  const s1 = scopeId("personal", "U1");
  const s2 = scopeId("channel", "C1");
  for (let i = 1; i <= 5; i++) log.record(testTenant, ev(i, `a${i}`, i % 2 === 0 ? s2 : s1));

  const tail = await log.tail(testTenant, { limit: 2 });
  assert.deepEqual(
    tail.map((e) => e.action),
    ["a5", "a4"],
    "newest-first, limited",
  );

  const scoped = await log.tail(testTenant, { limit: 10, scopeLabel: s1 });
  assert.deepEqual(
    scoped.map((e) => e.action),
    ["a5", "a3", "a1"],
    "scope filter",
  );

  const byActions = await log.tail(testTenant, { limit: 10, action: ["a1", "a4"] });
  assert.deepEqual(
    byActions.map((e) => e.action),
    ["a4", "a1"],
    "action list filter",
  );

  const all = await log.events(testTenant);
  assert.deepEqual(
    all.map((e) => e.action),
    ["a1", "a2", "a3", "a4", "a5"],
    "events() oldest-first",
  );

  log.record(testTenant, ev(6, "a6", s1));
  assert.equal((await log.tail(testTenant, { limit: 1 }))[0]!.action, "a6", "read-your-write");
});

test("pg audit log: recordOnce is durable and idempotent across instances", { skip }, async () => {
  await reset();
  const first = createPostgresAuditLog(URL!);
  const second = createPostgresAuditLog(URL!);
  await first.recordOnce!(testTenant, "deployment-layer:org:default-org:1", ev(1, "layer-updated"));
  await second.recordOnce!(testTenant, "deployment-layer:org:default-org:1", ev(2, "duplicate"));
  const events = await first.events(testTenant);
  assert.equal(events.length, 1);
  assert.equal(events[0]?.action, "layer-updated");
});

test("pg audit log: filtered tails find older matches and break ties by insertion order", { skip }, async () => {
  await reset();
  const log = createPostgresAuditLog(URL!);
  const action = "file.read";
  const resourceContains = "a_b%\\x";
  const read = () => log.tail(testTenant, { action, resourceContains, limit: 1 });
  log.record(testTenant, { ...ev(1, action), resource: resourceContains });
  for (let i = 0; i < 10; i++) log.record(testTenant, ev(2, action));
  assert.equal((await read())[0]?.at, 1);
  log.record(testTenant, { ...ev(2, action), resource: resourceContains + "-new" });
  log.record(testTenant, { ...ev(3, "other"), resource: resourceContains });
  assert.deepEqual(
    (await read()).map((e) => e.resource),
    [resourceContains + "-new"],
  );
});

test("pg audit log: broad and sparse filters preserve ties, repeated keys and other predicates", { skip }, async () => {
  await reset();
  const log = createPostgresAuditLog(URL!);
  const action = "download";
  const large = "file-" + "a".repeat(4000);
  log.recordMany!(
    testTenant,
    ["file-1", "file-2", "file-3", large, large].map((resource, i) => ({
      ...ev(10, action),
      resource,
      detail: String(i),
    })),
  );
  for (const [resourceContains, limit] of [
    ["file-", 2],
    [large, 5],
  ] as const) {
    const events = await log.tail(testTenant, {
      action,
      resourceContains,
      limit,
      scopeLabel: scopeId("personal", "U1"),
      principalId: "U1",
      since: 10,
    });
    assert.deepEqual(
      events.map((e) => e.detail),
      ["4", "3"],
    );
  }
  assert.deepEqual(await log.tail(testTenant, { action, resourceContains: "missing", limit: 1 }), []);
  log.recordMany!(
    testTenant,
    [5, 10, 10, 10].map((at, i) => ({ ...ev(at, action), resource: "busy", detail: `busy${i}` })),
  );
  for (const [limit, principalId, details] of [
    [2, undefined, ["busy3", "busy2"]],
    [4, undefined, ["busy3", "busy2", "busy1", "busy0"]],
    [2, "U1", ["busy3", "busy2"]],
    [2, "U2", []],
  ] as const) {
    const events = await log.tail(testTenant, { action, resourceContains: "busy", limit, principalId });
    assert.deepEqual(
      events.map((e) => e.detail),
      details,
    );
  }
  const wide = scopeId("channel", "C".repeat(1990));
  log.record(testTenant, { ...ev(20, action, wide), resource: "file-9", detail: "wide" });
  const scoped = await log.tail(testTenant, { action, resourceContains: "file-9", limit: 5, scopeLabel: wide });
  assert.deepEqual(
    scoped.map((e) => e.detail),
    ["wide"],
  );
});

test("pg audit log: busy keys page exactly whether the recent rate predicts the page or not", { skip }, async () => {
  for (const keys of [2, 30, 350]) {
    await reset();
    const log = createPostgresAuditLog(URL!);
    const ats = [
      ...Array.from({ length: 200 }, (_, i) => 1 + i * 5),
      ...Array.from({ length: 150 }, (_, i) => 5000 + (i >> 1)),
    ];
    const events = ats.map((at, i) => ({
      ...ev(at, "use", scopeId("personal", i % 3 ? "U1" : "U2")),
      principalId: i % 4 ? "U1" : "U2",
      resource: `key-${i % keys}`,
      detail: String(i),
    }));
    log.recordMany!(testTenant, events);
    log.record(testTenant, { ...ev(6000, "other"), resource: "key-1" });
    const expected = events.map((e, i) => ({ e, i })).sort((a, b) => b.e.at - a.e.at || b.i - a.i);
    const s2 = scopeId("personal", "U2");
    for (const [limit, principalId, scopeLabel, resourceContains = "key-"] of [
      [120],
      [250],
      [400],
      [500],
      [120, "U2"],
      [60, undefined, s2],
      [60, undefined, s2, "key-7"],
    ] as const) {
      const page = await log.tail(testTenant, {
        action: "use",
        resourceContains,
        limit,
        principalId,
        scopeLabel,
      });
      assert.deepEqual(
        page.map((e) => e.detail),
        expected
          .filter(({ e }) => principalId === undefined || e.principalId === principalId)
          .filter(({ e }) => scopeLabel === undefined || e.scopeLabel === scopeLabel)
          .filter(({ e }) => e.resource.includes(resourceContains))
          .slice(0, limit)
          .map(({ e }) => e.detail),
      );
    }
  }
});

test("pg audit log: filtered tails read one snapshot while new keys are written", { skip }, async () => {
  await reset();
  const writer = createPostgresAuditLog(URL!);
  const reader = createPostgresAuditLog(URL!);
  const total = 400;
  let written = 0;
  const writing = (async () => {
    for (; written < total; written++) {
      const resource = written % 25 ? "key-a" : `key-${written}`;
      await writer.recordOnce!(testTenant, `w${written}`, { ...ev(written + 1, "use"), resource });
    }
  })();
  while (written < total) {
    for (const limit of [1000, 2000]) {
      const ats = (await reader.tail(testTenant, { action: "use", resourceContains: "key-", limit })).map((e) => e.at);
      assert.deepEqual(
        ats,
        ats.map((_, i) => ats[0]! - i),
      );
    }
  }
  await writing;
});

test("pg audit log: resource filter treats % and _ as literal characters", { skip }, async () => {
  await reset();
  const log = createPostgresAuditLog(URL!);
  const s1 = scopeId("personal", "U1");
  log.record(testTenant, { ...ev(1, "file.read", s1), resource: "my_report.pdf" });
  log.record(testTenant, { ...ev(2, "file.read", s1), resource: "myXreport.pdf" });
  log.record(testTenant, { ...ev(3, "file.read", s1), resource: "100% done" });
  log.record(testTenant, { ...ev(4, "file.read", s1), resource: "100 done" });

  const underscore = await log.tail(testTenant, { limit: 10, resourceContains: "my_report" });
  assert.deepEqual(
    underscore.map((e) => e.resource),
    ["my_report.pdf"],
  );
  const percent = await log.tail(testTenant, { limit: 10, resourceContains: "100%" });
  assert.deepEqual(
    percent.map((e) => e.resource),
    ["100% done"],
  );
});
