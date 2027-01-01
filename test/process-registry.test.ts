import { test } from "node:test";
import pg from "pg";
import assert from "node:assert/strict";
import {
  createPostgresProcessRegistry,
  isDeclaredKind,
  type ProcessRegistry,
} from "../src/processes/process-registry.ts";
import { createPostgresRunStore } from "../src/runs/postgres-run-store.ts";
import type { Principal } from "../src/types.ts";
import { testDatabaseUrl } from "./support/test-database.ts";
import { testTenant } from "./support/test-tenant.ts";
import { personalScope } from "../src/types.ts";

const make = (): ProcessRegistry => createPostgresProcessRegistry(testDatabaseUrl());

test(`register stamps expiry and liveByScope returns running+unexpired`, async () => {
  const reg = make();
  const rec = await reg.register({
    processId: id(1),
    scopeId: personalScope("U1"),
    sandboxId: "sandbox-1",
    kind: "build",
    command: "aws-sso: aws sso login",
    ttlMs: 60_000,
  });
  assert.equal(rec.status, "running");
  assert.ok(rec.expiresAt > rec.startedAt);

  const live = await reg.liveByScope(personalScope("U1"));
  assert.equal(live.length, 1);
  assert.equal(live[0]!.processId, id(1));
  assert.equal((await reg.liveByScope(personalScope("U2"))).length, 0);
});

test(`expired running sessions are not live; claimExpired surfaces them WITHOUT flipping status`, async () => {
  const reg = make();
  await reg.register({
    processId: id(2),
    scopeId: "s",
    sandboxId: "sandbox-1",
    kind: "build",
    command: "x",
    ttlMs: -1,
  });
  assert.equal((await reg.liveByScope("s")).length, 0, "an expired session is not live");

  const expired = await reg.claimExpired();
  assert.equal(expired.length, 1);
  assert.equal(expired[0]!.id, id(2));
  assert.equal((await reg.get(id(2)))!.status, "running", "marking dead happens only after a confirmed kill");

  await reg.markStatus(id(2), "reaped");
  assert.equal((await reg.get(id(2)))!.status, "reaped");
  assert.equal((await reg.claimExpired()).length, 0);
});

test(`markStatus and delete`, async () => {
  const reg = make();
  await reg.register({
    processId: id(3),
    scopeId: "s",
    sandboxId: "sandbox-1",
    kind: "build",
    command: "make",
    ttlMs: 60_000,
  });
  await reg.markStatus(id(3), "exited");
  assert.equal((await reg.liveByScope("s")).length, 0);
  assert.equal((await reg.get(id(3)))!.status, "exited");
  await reg.delete(id(3));
  assert.equal(await reg.get(id(3)), null);
});

test(`only declared kinds may be registered`, async () => {
  const reg = make();
  await assert.rejects(
    reg.register({
      processId: id(4),
      scopeId: "s",
      sandboxId: "sandbox-1",
      kind: "shell" as never,
      command: "sh",
      ttlMs: 1000,
    }),
    /not declared/,
  );
});

test("isDeclaredKind gates which kinds may outlive a turn", () => {
  assert.equal(isDeclaredKind("build"), true);
  assert.equal(isDeclaredKind("auth"), false);
  assert.equal(isDeclaredKind("dev-server"), true);
  assert.equal(isDeclaredKind("browser-login"), false);
  assert.equal(isDeclaredKind("browser-agent"), false);
  assert.equal(isDeclaredKind("background"), true);
  assert.equal(isDeclaredKind("shell"), false);
});

test(`a background kind registers and stamps expiresAt=now+ttlMs`, async () => {
  const reg = make();
  const before = Date.now();
  const rec = await reg.register({
    processId: id(7),
    scopeId: personalScope("U1"),
    sandboxId: "sandbox-1",
    kind: "background",
    command: "bg: npm test",
    ttlMs: 1_800_000,
  });
  assert.equal(rec.status, "running");
  assert.equal(rec.kind, "background");
  assert.ok(rec.expiresAt >= before + 1_800_000);
  assert.ok(rec.expiresAt <= Date.now() + 1_800_000);
  assert.equal((await reg.liveByScope(personalScope("U1"))).length, 1);
});

test("background credential files survive a new registry until settled", async () => {
  const url = testDatabaseUrl();
  const reg = createPostgresProcessRegistry(url);
  const credentialFiles = {
    plan: { directory: "/tmp/qm-credentials.abc", credentials: [{ paths: [".aws/config"], roots: [] }] },
    sources: [{ credentialId: "c1", ownerId: "U1", service: "aws", fileHashes: { ".aws/config": "h1" } }],
  };
  const processId = id(Date.now() % 1_000_000);
  const reopened = createPostgresProcessRegistry(url);
  try {
    await reg.register({
      processId,
      scopeId: personalScope("U1"),
      sandboxId: "sandbox-1",
      kind: "background",
      command: "x",
      ttlMs: 60_000,
      credentialFiles,
    });
    assert.deepEqual(await reopened.credentialFiles(processId), credentialFiles);
    assert.equal((await reopened.get(processId))?.credentialsPending, true);
    await reopened.setCredentialFiles(processId, null);
    assert.equal(await reg.credentialFiles(processId), null);
    assert.equal((await reg.get(processId))?.credentialsPending, undefined);
  } finally {
    await reg.delete(processId);
    reopened.close?.();
    reg.close?.();
  }
});

function id(n: number): string {
  const s = n.toString(16).padStart(12, "0");
  return `00000000-0000-0000-0000-${s}`;
}

test("registry stores an optional purpose without replacing the command", async () => {
  const registry = make();
  for (const [processId, purpose] of [
    ["no-purpose", undefined],
    ["with-purpose", "Preview app server"],
  ] as const) {
    await registry.register({
      processId,
      scopeId: personalScope("U1"),
      sandboxId: "sandbox-1",
      kind: "background",
      command: "bg: node server.js",
      ttlMs: 60_000,
      ...(purpose ? { purpose } : {}),
    });
    assert.equal((await registry.get(processId))?.purpose, purpose);
    assert.equal((await registry.get(processId))?.command, "bg: node server.js");
  }
});

test("a running job whose run was a bot's turn is claimed as that bot's job, while a person's job and a job whose run Postgres can't read as JSON are not", async () => {
  const url = testDatabaseUrl();
  const { runs } = createPostgresRunStore(url);
  const registry = createPostgresProcessRegistry(url);
  const job = async (processId: string, actor: Principal, botActor: boolean) => {
    const threadRef = `slack:C1:${processId}`;
    const { run } = await runs.enqueue({
      sessionId: threadRef,
      request: {
        surface: "slack",
        actor,
        conversation: { kind: "channel", threadRef, channelRef: "C1", audience: [actor] },
        origin: { kind: "human", messageTs: "1700000000.000100" },
        ...(botActor ? { botActor: true } : {}),
        text: "run the build",
      },
    });
    await registry.register({
      processId,
      scopeId: "channel:C1",
      sandboxId: "sandbox-1",
      kind: "background",
      command: "npm run build",
      ttlMs: 600_000,
      runId: run.id,
    });
    return run.id;
  };
  await job("bot-job", { id: "release-bot", type: "internal" }, true);
  await job("person-job", { id: "alice", type: "internal" }, false);
  const unreadable = await job("unreadable-job", { id: "release-bot", type: "internal" }, true);
  await runs.markBotLimited(testTenant, await job("limited-job", { id: "alice", type: "internal" }, false));
  const raw = new pg.Pool({ connectionString: url, max: 1 });
  await raw.query("UPDATE runs SET request = $2 WHERE id = $1", [unreadable, '{"text":"\\u0000"}']);
  await raw.end();
  const claimed = (await registry.claimLiveBotJobs()).map((row) => row.id);
  assert.deepEqual(claimed.sort(), ["bot-job", "limited-job"]);
  assert.equal((await registry.get("bot-job"))?.botActor, "release-bot");
  assert.equal((await registry.get("limited-job"))?.botActor, "alice");
  assert.equal((await registry.get("person-job"))?.botActor, undefined);
});
