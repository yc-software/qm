import "./support/auto-fake-sprites.ts";

import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { createServer } from "../src/api/server.ts";
import { buildApp, testCore } from "./support/build-app.ts";
import { testConfig } from "./support/test-config.ts";
import { createPostgresReplayDedupe } from "../src/auth/replay-dedupe.ts";
import { testDatabaseUrl } from "./support/test-database.ts";
import { browserImpersonationCookie, browserSessionCookie, browserSessionDeps } from "./support/browser-session.ts";
import { testTenant as tenant } from "./support/test-tenant.ts";
import { personalScope } from "../src/types.ts";

const SECRET = "core-signing-secret".repeat(3);

const built = buildApp(testConfig({ dataDir: mkdtempSync(join(tmpdir(), "webui-cron-")) }));
const core = createServer(built.app, {
  ...testCore(built),
  ...browserSessionDeps,
  replayDedupe: createPostgresReplayDedupe(testDatabaseUrl()),
  signingSecret: SECRET,
});
core.listen(0);
const coreBase = `http://localhost:${(core.address() as AddressInfo).port}`;

after(async () => {
  await new Promise<void>((r) => core.close(() => r()));
});

function asUser(user: string, init: RequestInit = {}): RequestInit {
  return {
    ...init,
    headers: {
      "content-type": "application/json",
      cookie: browserSessionCookie(user),
      origin: browserSessionDeps.portalUrl,
      ...init.headers,
    },
  };
}

interface CronBody {
  cron: { title?: string; enabled: boolean; archived?: boolean };
}

test("list, rename, archive, disable, enable, run, delete are owner-gated", async () => {
  const created = await built.app.createCron({
    title: "Inbox summary",
    action: "summarize my inbox",
    schedule: { everyMs: 3_600_000 },
    owner: "alice",
    createdBy: "alice",
    ownerScopeId: personalScope("alice"),
  });
  const id = created.id;

  const aliceList = (await (await fetch(`${coreBase}/api/crons`, asUser("alice"))).json()) as {
    crons: Array<{ id: string }>;
  };
  assert.equal(aliceList.crons.length, 1);
  assert.equal(aliceList.crons[0]?.id, id);

  const bobList = (await (await fetch(`${coreBase}/api/crons`, asUser("bob"))).json()) as { crons: unknown[] };
  assert.equal(bobList.crons.length, 0);
  for (const attempt of [
    fetch(`${coreBase}/api/crons/${id}/disable`, asUser("bob", { method: "POST" })),
    fetch(`${coreBase}/api/crons/${id}/enable`, asUser("bob", { method: "POST" })),
    fetch(`${coreBase}/api/crons/${id}/run`, asUser("bob", { method: "POST" })),
    fetch(
      `${coreBase}/api/crons/${id}`,
      asUser("bob", { method: "PATCH", body: JSON.stringify({ title: "Bob edit" }) }),
    ),
    fetch(`${coreBase}/api/crons/${id}`, asUser("bob", { method: "DELETE" })),
  ]) {
    assert.equal((await attempt).status, 404);
  }

  const aliceRename = await fetch(
    `${coreBase}/api/crons/${id}`,
    asUser("alice", { method: "PATCH", body: JSON.stringify({ title: "Inbox digest" }) }),
  );
  assert.equal(aliceRename.status, 200);
  assert.equal(((await aliceRename.json()) as CronBody).cron.title, "Inbox digest");

  const aliceDisable = await fetch(`${coreBase}/api/crons/${id}/disable`, asUser("alice", { method: "POST" }));
  assert.equal(aliceDisable.status, 200);
  let list = (await (await fetch(`${coreBase}/api/crons`, asUser("alice"))).json()) as {
    crons: Array<{ enabled: boolean; archived?: boolean; title?: string }>;
  };
  assert.equal(list.crons[0]?.enabled, false);
  assert.equal(list.crons[0]?.title, "Inbox digest");

  const aliceEnable = await fetch(`${coreBase}/api/crons/${id}/enable`, asUser("alice", { method: "POST" }));
  assert.equal(aliceEnable.status, 200);
  list = (await (await fetch(`${coreBase}/api/crons`, asUser("alice"))).json()) as {
    crons: Array<{ enabled: boolean; archived?: boolean; title?: string }>;
  };
  assert.equal(list.crons[0]?.enabled, true);

  const aliceRun = await fetch(`${coreBase}/api/crons/${id}/run`, asUser("alice", { method: "POST" }));
  assert.equal(aliceRun.status, 200);

  const aliceArchive = await fetch(
    `${coreBase}/api/crons/${id}`,
    asUser("alice", { method: "PATCH", body: JSON.stringify({ archived: true }) }),
  );
  assert.equal(aliceArchive.status, 200);
  const archived = (await aliceArchive.json()) as CronBody;
  assert.equal(archived.cron.archived, true);
  assert.equal(archived.cron.enabled, false);
  list = (await (await fetch(`${coreBase}/api/crons`, asUser("alice"))).json()) as {
    crons: Array<{ enabled: boolean; archived?: boolean; title?: string }>;
  };
  assert.equal(list.crons[0]?.archived, true);
  assert.equal(list.crons[0]?.enabled, false);

  const aliceDelete = await fetch(`${coreBase}/api/crons/${id}`, asUser("alice", { method: "DELETE" }));
  assert.equal(aliceDelete.status, 200);
  list = (await (await fetch(`${coreBase}/api/crons`, asUser("alice"))).json()) as {
    crons: Array<{ enabled: boolean; archived?: boolean; title?: string }>;
  };
  assert.equal(list.crons.length, 0);
});

test("cron routes require a signed-in principal (401 without a cookie)", async () => {
  assert.equal((await fetch(`${coreBase}/api/crons`)).status, 401);
});

test("retained cron runs are private to people who can manage the cron", async () => {
  const cron = await built.app.createCron({
    title: "Private report",
    action: "compile a private report",
    schedule: { everyMs: 3_600_000 },
    owner: "run-owner",
    createdBy: "run-owner",
    ownerScopeId: personalScope("run-owner"),
  });
  const firedAt = Date.now();
  for (let i = 0; i < 21; i++)
    await built.crons.recordFire(cron.id, {
      fireKey: `private-fire-${i}`,
      threadRef: `cron:private-fire-${i}`,
      firedAt: firedAt + i,
      status: "ok",
      reply: `private result ${i}`,
      sessionId: "private-session",
    });

  const page = await fetch(`${coreBase}/api/crons/${cron.id}/runs?limit=20`, asUser("run-owner"));
  assert.equal(page.status, 200);
  const { runs, total } = (await page.json()) as { runs: Array<{ reply?: string }>; total: number };
  assert.deepEqual([runs.length, total, runs.at(-1)?.reply], [20, 21, "private result 20"]);
  const huge = await fetch(`${coreBase}/api/crons/${cron.id}/runs?limit=99999999999999999999`, asUser("run-owner"));
  assert.equal(huge.status, 400);
  assert.equal((await fetch(`${coreBase}/api/crons/${cron.id}/runs`, asUser("other-user"))).status, 404);

  await built.app.deleteCron(cron.id, { actorId: cron.owner });
});

test("list splits owned crons from ones visible through shared scopes, and visibility never grants administration", async () => {
  await built.app.upsertDirectory([
    { principalId: "alice", displayName: "Alice", type: "internal" },
    { principalId: "bob", displayName: "Bob", type: "internal" },
  ]);
  await built.app.upsertChannels(
    [
      { channelId: "C9", name: "general", isPrivate: false },
      { channelId: "P1", name: "secret", isPrivate: true },
    ],
    [{ channelId: "P1", principalId: "bob" }],
  );

  const mk = (extra: Record<string, unknown>) =>
    built.app.createCron({
      schedule: { everyMs: 3_600_000 },
      action: "tick",
      owner: "bob",
      createdBy: "bob",
      ownerScopeId: personalScope("bob"),
      ...extra,
    } as never);
  const publicCron = await mk({ ownerScopeId: "channel:C9" });
  const privateCron = await mk({ ownerScopeId: "channel:P1" });
  const dmCron = await mk({
    destination: { type: "principal", target: "alice", audienceScopeId: personalScope("alice") },
  });
  const personalCron = await mk({});

  const aliceList = (await (await fetch(`${coreBase}/api/crons`, asUser("alice"))).json()) as {
    crons: Array<{ id: string; permission?: string }>;
    visible: Array<{ id: string; owner: string; scopeName?: string; permission?: string }>;
  };
  assert.equal(aliceList.crons.length, 0);
  const visibleIds = aliceList.visible.map((c) => c.id);
  assert.ok(visibleIds.includes(publicCron.id));
  assert.ok(visibleIds.includes(dmCron.id));
  assert.ok(!visibleIds.includes(privateCron.id), "private channel crons stay hidden from non-members");
  assert.ok(!visibleIds.includes(personalCron.id), "someone else's personal cron stays hidden");
  assert.equal(aliceList.visible.find((c) => c.id === publicCron.id)?.scopeName, "general");
  assert.equal(aliceList.visible.find((c) => c.id === publicCron.id)?.permission, "read");

  const bobList = (await (await fetch(`${coreBase}/api/crons`, asUser("bob"))).json()) as {
    crons: Array<{ id: string }>;
    visible: unknown[];
  };
  const bobOwned = bobList.crons.map((c) => c.id);
  for (const id of [publicCron.id, privateCron.id, dmCron.id, personalCron.id]) assert.ok(bobOwned.includes(id));
  assert.equal(bobList.visible.length, 0);

  for (const attempt of [
    fetch(`${coreBase}/api/crons/${publicCron.id}/disable`, asUser("alice", { method: "POST" })),
    fetch(`${coreBase}/api/crons/${publicCron.id}/run`, asUser("alice", { method: "POST" })),
    fetch(
      `${coreBase}/api/crons/${publicCron.id}`,
      asUser("alice", { method: "PATCH", body: JSON.stringify({ archived: true }) }),
    ),
    fetch(`${coreBase}/api/crons/${publicCron.id}`, asUser("alice", { method: "DELETE" })),
  ]) {
    assert.equal((await attempt).status, 404);
  }

  for (const id of [publicCron.id, privateCron.id, dmCron.id, personalCron.id])
    await built.app.deleteCron(id, { actorId: "bob" });
});

test("a channel member sees a teammate's cron read-only via the web until the owner shares write access", async () => {
  await built.app.upsertDirectory([
    { principalId: "alice", displayName: "Alice", type: "internal" },
    { principalId: "bob", displayName: "Bob", type: "internal" },
  ]);
  await built.app.upsertChannels(
    [{ channelId: "PRIV", name: "secret", isPrivate: true }],
    [
      { channelId: "PRIV", principalId: "alice" },
      { channelId: "PRIV", principalId: "bob" },
    ],
  );
  const privCron = await built.app.createCron({
    schedule: { everyMs: 3_600_000 },
    action: "tick",
    owner: "bob",
    createdBy: "bob",
    ownerScopeId: "channel:PRIV",
  } as never);
  const aliceView = async () =>
    (
      (await (await fetch(`${coreBase}/api/crons`, asUser("alice"))).json()) as {
        visible: Array<{ id: string; permission?: string }>;
      }
    ).visible.find((candidate) => candidate.id === privCron.id)?.permission;

  assert.equal(await aliceView(), "read");
  const denied = await fetch(`${coreBase}/api/crons/${privCron.id}/disable`, asUser("alice", { method: "POST" }));
  assert.equal(denied.status, 404, "a member can't change someone else's cron");
  const carolPriv = await fetch(`${coreBase}/api/crons/${privCron.id}`, asUser("carol", { method: "DELETE" }));
  assert.equal(carolPriv.status, 404, "a non-member is denied");

  await built.app.grant(tenant, {
    ownerScopeId: "channel:PRIV",
    ref: `cron:${privCron.id}`,
    granteeScopeId: personalScope("alice"),
    permission: "write",
    grantedBy: "bob",
  });
  assert.equal(await aliceView(), "manage");
  const aliceDisable = await fetch(`${coreBase}/api/crons/${privCron.id}/disable`, asUser("alice", { method: "POST" }));
  assert.equal(aliceDisable.status, 200, "a write grantee manages it");
  assert.equal((await built.app.getCron(privCron.id))!.owner, "bob");

  const rescheduled = await fetch(
    `${coreBase}/api/crons/${privCron.id}`,
    asUser("alice", { method: "PATCH", body: JSON.stringify({ schedule: { everyMs: 1_800_000 } }) }),
  );
  assert.equal(rescheduled.status, 200, await rescheduled.clone().text());
  const afterSchedule = (await built.app.getCron(privCron.id))!;
  assert.equal(afterSchedule.owner, "bob", "changing when it fires does not change whose words run");
  assert.equal((afterSchedule.schedule as { everyMs?: number }).everyMs, 1_800_000);
  const retasked = await fetch(
    `${coreBase}/api/crons/${privCron.id}`,
    asUser("alice", { method: "PATCH", body: JSON.stringify({ task: "tock" }) }),
  );
  assert.equal(retasked.status, 200, await retasked.clone().text());
  const afterTask = (await built.app.getCron(privCron.id))!;
  assert.equal(afterTask.owner, "alice", "whoever rewrites a shared cron's task becomes its owner");
  assert.equal(afterTask.action, "tock");
  assert.equal(afterTask.ownerScopeId, "channel:PRIV", "the cron stays where it lives");
  const bobList = (await (await fetch(`${coreBase}/api/crons`, asUser("bob"))).json()) as {
    crons: Array<{ id: string }>;
    visible: Array<{ id: string; owner: string }>;
  };
  assert.ok(!bobList.crons.some((c) => c.id === privCron.id), "the former owner no longer lists it as theirs");
  assert.equal(bobList.visible.find((c) => c.id === privCron.id)?.owner, "alice");

  await built.app.deleteCron(privCron.id, { actorId: privCron.owner });
});

test("cron runtime patches pass through the web API, validate, and clear", async () => {
  const cron = await built.app.createCron({
    title: "runtime",
    action: "check",
    schedule: { everyMs: 60_000 },
    owner: "alice",
    createdBy: "alice",
    ownerScopeId: personalScope("alice"),
  });
  const runtime = { modelId: "claude-sonnet-5" };
  const patch = (value: unknown) =>
    fetch(
      `${coreBase}/api/crons/${cron.id}`,
      asUser("alice", { method: "PATCH", body: JSON.stringify({ runtime: value }) }),
    );
  const selected = await patch(runtime);
  assert.equal(selected.status, 200, await selected.clone().text());
  assert.deepEqual((await built.app.getCron(cron.id))?.runtime, runtime);
  assert.equal((await patch({ modelId: "does-not-exist" })).status, 400);
  assert.equal((await patch({ ...runtime, modelId: "does-not-exist" })).status, 400);
  assert.equal((await patch(null)).status, 200);
  assert.equal((await built.app.getCron(cron.id))?.runtime, null);
});

test("a browser cron edit accepts only the fields the web app edits", async () => {
  const cron = await built.app.createCron({
    title: "fields",
    action: "check",
    schedule: { everyMs: 60_000 },
    owner: "alice",
    createdBy: "alice",
    ownerScopeId: personalScope("alice"),
    destination: { type: "principal", target: "alice", audienceScopeId: personalScope("alice") },
  } as never);
  const patch = (body: unknown) =>
    fetch(`${coreBase}/api/crons/${cron.id}`, asUser("alice", { method: "PATCH", body: JSON.stringify(body) }));
  for (const body of [
    { unfurlLinks: false },
    { session: false },
    { action: "renamed task" },
    { title: "ok", note: "extra" },
    { task: "   " },
    {},
  ]) {
    const refused = await patch(body);
    assert.equal(refused.status, 400, JSON.stringify(body));
    assert.match(((await refused.json()) as { message: string }).message, /^expected a cron patch: title/);
  }
  const after = (await built.app.getCron(cron.id))!;
  assert.deepEqual([after.action, after.destination?.unfurlLinks], ["check", undefined]);
  const edited = await patch({ title: "renamed", task: "check twice", enabled: false });
  assert.equal(edited.status, 200);
  assert.deepEqual(((await edited.json()) as CronBody).cron.enabled, false);
  assert.equal((await built.app.getCron(cron.id))!.owner, "alice", "an owner editing their own task stays owner");
  await built.app.deleteCron(cron.id, { actorId: cron.owner });
});

test("browser cron API exposes reviewRevision on copies, enforces 428/412/403, and keeps admin enable for noncopies", async () => {
  await built.app.upsertDirectory([
    { principalId: "alice", displayName: "Alice", type: "internal" },
    { principalId: "bob", displayName: "Bob", type: "internal" },
    { principalId: "admin-alice", displayName: "Org Admin", type: "internal" },
  ]);
  const source = await built.app.createCron({
    title: "Digest",
    action: "summarize",
    schedule: { everyMs: 3_600_000 },
    owner: "alice",
    createdBy: "alice",
    ownerScopeId: personalScope("alice"),
    enabled: false,
  });
  const { copy } = await built.app.shareCron(source.id, "bob", "alice");
  assert.ok(copy.reviewRevision);
  assert.equal("reviewRevision" in ((await built.crons.get(copy.id)) ?? {}), false);

  const bobList = (await (await fetch(`${coreBase}/api/crons`, asUser("bob"))).json()) as {
    crons: Array<{ id: string; reviewRevision?: string }>;
  };
  assert.equal(bobList.crons.find((c) => c.id === copy.id)?.reviewRevision, copy.reviewRevision);
  const bobGet = (await (await fetch(`${coreBase}/api/crons/${copy.id}`, asUser("bob"))).json()) as {
    cron: { reviewRevision?: string };
  };
  assert.equal(bobGet.cron.reviewRevision, copy.reviewRevision);
  const aliceGet = (await (await fetch(`${coreBase}/api/crons/${source.id}`, asUser("alice"))).json()) as {
    cron: { reviewRevision?: string };
  };
  assert.equal(aliceGet.cron.reviewRevision, undefined);

  const missing = await fetch(`${coreBase}/api/crons/${copy.id}/enable`, asUser("bob", { method: "POST" }));
  assert.deepEqual([missing.status, ((await missing.json()) as { error: string }).error], [428, "review_required"]);
  const stale = await fetch(
    `${coreBase}/api/crons/${copy.id}/enable`,
    asUser("bob", { method: "POST", body: JSON.stringify({ reviewedRevision: "0".repeat(64) }) }),
  );
  assert.deepEqual([stale.status, ((await stale.json()) as { error: string }).error], [412, "review_changed"]);
  const adminCopyEnable = await fetch(
    `${coreBase}/api/crons/${copy.id}/enable`,
    asUser("admin-alice", { method: "POST", body: JSON.stringify({ reviewedRevision: copy.reviewRevision }) }),
  );
  assert.deepEqual(
    [adminCopyEnable.status, ((await adminCopyEnable.json()) as { error: string }).error],
    [403, "forbidden"],
  );
  const impersonated = await fetch(
    `${coreBase}/api/crons/${copy.id}/enable`,
    asUser("bob", {
      method: "POST",
      headers: {
        cookie: `${browserSessionCookie("admin-alice")}; ${browserImpersonationCookie("admin-alice", "bob")}`,
      },
      body: JSON.stringify({ reviewedRevision: copy.reviewRevision }),
    }),
  );
  assert.equal(impersonated.status, 403);
  const ok = await fetch(
    `${coreBase}/api/crons/${copy.id}/enable`,
    asUser("bob", { method: "POST", body: JSON.stringify({ reviewedRevision: copy.reviewRevision }) }),
  );
  assert.equal(ok.status, 200);
  const enabledBody = (await ok.json()) as { cron: { enabled: boolean; reviewRevision?: string } };
  assert.equal(enabledBody.cron.enabled, true);
  assert.ok(enabledBody.cron.reviewRevision && enabledBody.cron.reviewRevision !== copy.reviewRevision);

  const noopStale = await fetch(
    `${coreBase}/api/crons/${copy.id}`,
    asUser("bob", { method: "PATCH", body: JSON.stringify({ enabled: true, reviewedRevision: copy.reviewRevision }) }),
  );
  assert.equal(noopStale.status, 412);
  const adminDisable = await fetch(
    `${coreBase}/api/crons/${copy.id}/disable`,
    asUser("admin-alice", { method: "POST" }),
  );
  assert.equal(adminDisable.status, 200);
  const adminNonCopyEnable = await fetch(
    `${coreBase}/api/crons/${source.id}/enable`,
    asUser("admin-alice", { method: "POST" }),
  );
  assert.equal(adminNonCopyEnable.status, 200);

  await built.app.deleteCron(copy.id, { actorId: "bob" });
  await built.app.deleteCron(source.id, { actorId: "alice" });
});
