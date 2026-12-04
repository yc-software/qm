import "./support/auto-fake-sprites.ts";

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildApp } from "./support/build-app.ts";
import { testConfig } from "./support/test-config.ts";
import { testTenant } from "./support/test-tenant.ts";
import { projectScopeId } from "../src/projects/project-store.ts";
import { principalDestination } from "../src/reach/reach.ts";
import { cronRevision } from "../src/cron/review.ts";
import { createCronStore } from "../src/cron/cron-store.ts";
import { createPostgresCronFireStore } from "../src/cron/fire-store.ts";
import { personalScope } from "../src/types.ts";
import { testDatabaseUrl, testMap } from "./support/test-database.ts";

test("a cron shared with a person starts paused even from an org admin, and source edits pause un-forked copies", async () => {
  const built = buildApp(
    testConfig({ dataDir: mkdtempSync(join(tmpdir(), "cron-share-")), adminGrants: "U1:org_admin" }),
  );
  const { app } = built;
  const source = await app.createCron({
    ownerScopeId: personalScope("U1"),
    owner: "U1",
    createdBy: "U1",
    title: "Weather",
    schedule: { cron: "0 9 * * *", timezone: "America/Los_Angeles" },
    action: "weather in SF",
  });

  const { copy } = await app.shareCron(source.id, "U2", "U1");
  const enable = async (id: string, actorId: string) => {
    const current = (await app.getCron(id))!;
    return app.updateCron(
      id,
      { enabled: true, reviewedRevision: cronRevision(current) },
      { actorId, personAuthority: true },
    );
  };
  assert.equal(copy.owner, "U2");
  assert.equal(copy.ownerScopeId, personalScope("U2"));
  assert.equal(copy.enabled, false);
  assert.equal(copy.destination?.type, "web");
  const noticesFor = async (target: string | undefined) =>
    (await app.pendingDeliveries("web")).filter((d) => d.destination.target === target);
  assert.match((await noticesFor(copy.destination?.target))[0]?.text ?? "", new RegExp(`turning cron ${copy.id} on`));
  assert.equal((await app.shareCron(source.id, "U2", "U1")).copy.id, copy.id);

  const { cron: directCopy } = await built.crons.createSharedCopy(
    {
      ownerScopeId: personalScope("U4"),
      owner: "U4",
      createdBy: "U4",
      schedule: { everyMs: 60_000 },
      sharedFrom: source.id,
      sharedOrigin: { ownerScopeId: source.ownerScopeId },
    },
    source,
  );

  await enable(copy.id, "U2");
  await app.updateCron(source.id, { enabled: false }, { actorId: "U1" });
  assert.equal((await app.getCron(copy.id))?.enabled, true);

  for (const [patch, check] of [
    [{ action: "weather in Oakland" }, (c: typeof copy) => c.action === "weather in Oakland"],
    [{ title: "Bay weather" }, (c: typeof copy) => c.title === "Bay weather"],
    [{ schedule: { everyMs: 120_000 } }, (c: typeof copy) => c.schedule.everyMs === 120_000],
    [
      { runtime: { modelId: "claude-sonnet-5-5", effortLevel: "low" } },
      (c: typeof copy) => c.runtime?.modelId === "claude-sonnet-5-5",
    ],
    [{ action: null, message: "Sunny today", runtime: null }, (c: typeof copy) => c.message === "Sunny today"],
  ] as const) {
    await enable(copy.id, "U2");
    await app.updateCron(source.id, patch, { actorId: "U1" });
    const after = (await app.getCron(copy.id))!;
    assert.equal(after.enabled, false);
    assert.ok(check(after));
  }
  const updateNotices = (await noticesFor(copy.destination?.target)).filter((d) =>
    d.idempotencyKey.startsWith(`cron-linked-update:${copy.id}:`),
  );
  assert.equal(updateNotices.length, 5);
  assert.match(updateNotices.at(-1)?.text ?? "", /paused until you review it/);

  await enable(copy.id, "U2");
  await built.crons.updateLinked(source.id, { message: "Forced" });
  assert.equal((await app.getCron(copy.id))?.enabled, false);

  await enable(copy.id, "U2");
  await app.updateCron(copy.id, { title: "My weather" }, { actorId: "U2" });
  await app.updateCron(source.id, { message: "weather in Berkeley" }, { actorId: "U1" });
  const forked = await app.getCron(copy.id);
  assert.ok(forked?.forkedAt);
  assert.equal(forked.enabled, true);
  assert.equal(forked.message, "Forced");
  const { owned } = await app.listCronsForViewer("U1");
  assert.deepEqual(
    owned
      .find((c) => c.id === source.id)
      ?.copies?.map((c) => [c.owner, c.status, c.deliversTo])
      .toSorted((a, b) => String(a[0]).localeCompare(String(b[0]))),
    [
      ["U2", "edited", "web"],
      ["U4", "paused", undefined],
    ],
  );

  const principalNoticesFor = async (cronId: string) =>
    (await app.pendingDeliveries("principal")).filter((d) =>
      d.idempotencyKey.startsWith(`cron-linked-update:${cronId}:`),
    );
  const beforeArchive = (await principalNoticesFor(directCopy.id)).length;
  assert.ok(beforeArchive > 0);
  await app.updateCron(directCopy.id, { archived: true }, { actorId: "U4" });

  const retargeted = (await app.shareCron(source.id, "U6", "U1")).copy;
  const sharedWeb = { type: "web" as const, target: "web:shared:1", audienceScopeId: "group:G1" as const };
  await app.setCronDestination(retargeted.id, sharedWeb, { actorId: "U6" });
  await enable(retargeted.id, "U6");
  await app.updateCron(source.id, { message: "After retarget" }, { actorId: "U1" });
  assert.equal((await app.getCron(retargeted.id))?.enabled, false);
  assert.equal((await principalNoticesFor(directCopy.id)).length, beforeArchive);
  assert.equal((await noticesFor(sharedWeb.target)).length, 0);
  assert.equal((await principalNoticesFor(retargeted.id)).length, 1);

  const failing = (await app.shareCron(source.id, "U5", "U1")).copy;
  await enable(failing.id, "U5");
  const enqueueBatch = app.enqueueDeliveries.bind(app);
  app.enqueueDeliveries = async (inputs) => {
    if (inputs.some((i) => i.idempotencyKey.startsWith(`cron-linked-update:${failing.id}:`)))
      throw new Error("delivery down");
    return enqueueBatch(inputs);
  };
  await app.updateCron(source.id, { message: "After failure" }, { actorId: "U1" });
  assert.equal((await app.getCron(failing.id))?.enabled, false);
  assert.ok((await built.errors.list(testTenant)).some((e) => e.code === "linked_pause_notice_failed"));
});

test("updateLinked handles concurrent copy or source deletion without throwing or upserting partial rows", async () => {
  const backing = testMap<import("../src/triggers/types.ts").Cron>(["sharedFrom"]);
  let deleteBeforeMutate: string | undefined;
  const racing: typeof backing = {
    ...backing,
    withLockedRow: async (...args) => {
      if (deleteBeforeMutate) {
        const target = deleteBeforeMutate;
        deleteBeforeMutate = undefined;
        await backing.delete(target);
      }
      return backing.withLockedRow(...args);
    },
  };
  const crons = createCronStore(racing, { fires: createPostgresCronFireStore(testDatabaseUrl()) });
  const source = await crons.create({
    ownerScopeId: personalScope("U1"),
    owner: "U1",
    createdBy: "U1",
    schedule: { everyMs: 60_000 },
    action: "v1",
  });
  const copyA = (
    await crons.createSharedCopy(
      {
        ownerScopeId: personalScope("U2"),
        owner: "U2",
        createdBy: "U2",
        schedule: { everyMs: 60_000 },
        action: "v1",
        sharedFrom: source.id,
        sharedOrigin: { ownerScopeId: personalScope("U1") },
      },
      source,
    )
  ).cron;
  const copyB = (
    await crons.createSharedCopy(
      {
        ownerScopeId: personalScope("U3"),
        owner: "U3",
        createdBy: "U3",
        schedule: { everyMs: 60_000 },
        action: "v1",
        sharedFrom: source.id,
        sharedOrigin: { ownerScopeId: personalScope("U1") },
      },
      source,
    )
  ).cron;
  await crons.updateLinked(
    copyA.id,
    { enabled: true, reviewedRevision: cronRevision((await crons.get(copyA.id))!) },
    { actor: { actorId: copyA.owner, personAuthority: true } },
  );
  await crons.updateLinked(
    copyB.id,
    { enabled: true, reviewedRevision: cronRevision((await crons.get(copyB.id))!) },
    { actor: { actorId: copyB.owner, personAuthority: true } },
  );

  deleteBeforeMutate = copyA.id;
  const rows = await crons.updateLinked(source.id, { action: "v2" });
  assert.deepEqual(
    rows.map((c) => c.id),
    [source.id, copyB.id],
  );
  assert.equal(await crons.get(copyA.id), null);
  assert.equal((await crons.get(copyB.id))?.enabled, false);
  assert.equal((await crons.get(copyB.id))?.action, "v2");

  await crons.updateLinked(
    copyB.id,
    { enabled: true, reviewedRevision: cronRevision((await crons.get(copyB.id))!) },
    { actor: { actorId: copyB.owner, personAuthority: true } },
  );
  deleteBeforeMutate = source.id;
  assert.deepEqual(await crons.updateLinked(source.id, { action: "v3" }), []);
  assert.equal(await crons.get(source.id), null);
  assert.equal((await crons.get(copyB.id))?.enabled, true);
  assert.equal((await crons.get(copyB.id))?.action, "v2");

  const switched = await crons.create({
    ownerScopeId: personalScope("U1"),
    owner: "U1",
    createdBy: "U1",
    schedule: { everyMs: 60_000 },
    message: "text-mode",
  });
  const drifted = (
    await crons.createSharedCopy(
      {
        ownerScopeId: personalScope("U2"),
        owner: "U2",
        createdBy: "U2",
        schedule: { everyMs: 60_000 },
        action: "stale-task",
        runtime: { modelId: "claude-sonnet-5-5" },
        sharedFrom: switched.id,
        sharedOrigin: { ownerScopeId: personalScope("U1") },
      },
      switched,
    )
  ).cron;
  await crons.updateLinked(
    drifted.id,
    { enabled: true, reviewedRevision: cronRevision((await crons.get(drifted.id))!) },
    { actor: { actorId: drifted.owner, personAuthority: true } },
  );
  await backing.merge(drifted.id, { action: "stale-task", runtime: { modelId: "claude-sonnet-5-5" } });
  await crons.updateLinked(switched.id, { message: "text-mode-2" });
  const healed = await crons.get(drifted.id);
  assert.equal(healed?.enabled, false);
  assert.equal(healed?.message, "text-mode-2");
  assert.equal(healed?.action, undefined);
  assert.equal(healed?.runtime, undefined);

  const staleSrc = await crons.create({
    ownerScopeId: personalScope("U1"),
    owner: "U1",
    createdBy: "U1",
    schedule: { everyMs: 3_600_000, firstFireAt: 1_700_000_000_000 },
    action: "daily digest",
    enabled: false,
  });
  const activeCopy = (
    await crons.createSharedCopy(
      {
        ownerScopeId: personalScope("U2"),
        owner: "U2",
        createdBy: "U2",
        schedule: { everyMs: 3_600_000 },
        action: "daily digest",
        sharedFrom: staleSrc.id,
        sharedOrigin: { ownerScopeId: personalScope("U1") },
      },
      staleSrc,
    )
  ).cron;
  await crons.updateLinked(
    activeCopy.id,
    { enabled: true, reviewedRevision: cronRevision((await crons.get(activeCopy.id))!) },
    { actor: { actorId: activeCopy.owner, personAuthority: true } },
  );
  const copyNextBefore = (await crons.get(activeCopy.id))!.nextFireAt!;
  await backing.merge(staleSrc.id, { nextFireAt: copyNextBefore - 30 * 86_400_000 });
  await crons.updateLinked(staleSrc.id, { title: "Daily digest" });
  const copyAfterTitle = (await crons.get(activeCopy.id))!;
  assert.equal(copyAfterTitle.enabled, false);
  assert.equal(copyAfterTitle.nextFireAt, copyNextBefore);
  assert.deepEqual(copyAfterTitle.schedule, activeCopy.schedule);
});

test("unsharing a cron detaches each copy and leaves it with its owner", async () => {
  const { app } = buildApp(testConfig({ dataDir: mkdtempSync(join(tmpdir(), "cron-unshare-")) }));
  const source = await app.createCron({
    ownerScopeId: personalScope("U1"),
    owner: "U1",
    createdBy: "U1",
    schedule: { cron: "0 9 * * *", timezone: "America/Los_Angeles" },
    action: "weather in SF",
  });
  const paused = (await app.shareCron(source.id, "U2", "U1")).copy;
  const accepted = (await app.shareCron(source.id, "U3", "U1")).copy;
  await app.updateCron(
    accepted.id,
    { enabled: true, reviewedRevision: cronRevision(accepted) },
    { actorId: "U3", personAuthority: true },
  );

  await app.unshareCron(source.id, "U2");
  await app.unshareCron(source.id, "U3");
  assert.equal((await app.getCron(paused.id))?.sharedFrom, undefined);
  assert.equal((await app.getCron(accepted.id))?.enabled, true);
  assert.deepEqual(await app.cronCopies(source.id), []);
});

test("a copy of a project cron keeps its persona and project, and the persona's owner lends it to the recipient", async () => {
  const built = buildApp(testConfig({ dataDir: mkdtempSync(join(tmpdir(), "cron-share-origin-")) }));
  const { app } = built;
  for (const who of ["U1", "U2"]) await built.featureFlags.setEnabled("personas", personalScope(who), true, "admin");
  const project = (await app.createProject("U1", "Launch"))!;
  const persona = await app.personas!.create("U1", { name: "Ada" });
  assert.equal(persona.status, "ok");
  const personaId = (persona as { value: { id: string } }).value.id;
  const { session } = (await app.spawnSession("U1", { scopeId: projectScopeId(project.id), title: "Launch" }))!;
  await built.sessions.setPersona(session.id, personaId);
  const source = await app.createCron({
    ownerScopeId: projectScopeId(project.id),
    owner: "U1",
    createdBy: "U1",
    sessionRef: session.threadRef,
    destination: principalDestination("U1", "U1"),
    schedule: { cron: "0 9 * * *", timezone: "America/Los_Angeles" },
    action: "launch status",
  });

  const { copy, note } = await app.shareCron(source.id, "U2", "U1");
  assert.deepEqual(copy.sharedOrigin, { ownerScopeId: projectScopeId(project.id), personaId });
  await built.sessions.setPersona(session.id, null);
  assert.match(note ?? "", /posts as the persona Ada: they now have read access/);
  assert.equal(await app.personas!.role("U2", personaId), "read");
  const expected = { personaId, project: { id: project.id, name: "Launch" } };
  assert.deepEqual(await app.cronOrigin(copy), expected);
  const fork = (await app.updateCron(copy.id, { title: "My launch" }, { actorId: "U2" }))!;
  assert.deepEqual(await app.cronOrigin(fork), expected);
  await app.unshareCron(source.id, "U2");
  assert.deepEqual(await app.cronOrigin((await app.getCron(copy.id))!), expected);
});

test("a long-running interval cron and a copy whose source was deleted can still be shared", async () => {
  const built = buildApp(testConfig({ dataDir: mkdtempSync(join(tmpdir(), "cron-share-old-")) }));
  const { app } = built;
  const source = await app.createCron({
    ownerScopeId: personalScope("U1"),
    owner: "U1",
    createdBy: "U1",
    schedule: { everyMs: 60_000 },
    action: "digest",
  });
  await built.crons.update(source.id, { schedule: { everyMs: 60_000, firstFireAt: Date.now() - 3_600_000 } });
  const { copy } = await app.shareCron(source.id, "U2", "U1");
  assert.ok(copy.nextFireAt! > Date.now());
  const recipient = { actorId: "U2", personAuthority: true };
  await app.updateCron(copy.id, { enabled: true, reviewedRevision: copy.reviewRevision }, recipient);
  await app.updateCron(copy.id, { archived: true }, recipient);
  const restored = await app.updateCron(copy.id, { archived: false }, recipient);
  assert.deepEqual([restored?.archived, restored?.enabled], [false, false]);
  await app.deleteCron(source.id, { actorId: "U1" });
  const reshared = await app.shareCron(copy.id, "U3", "U2");
  assert.equal(reshared.copy.sharedFrom, copy.id);
});

test("concurrent web shares send one invite to the committed chat and pause notices avoid multi-participant web DMs", async () => {
  const built = buildApp(testConfig({ dataDir: mkdtempSync(join(tmpdir(), "cron-share-race-")) }));
  const { app } = built;
  const source = await app.createCron({
    ownerScopeId: personalScope("U1"),
    owner: "U1",
    createdBy: "U1",
    schedule: { everyMs: 60_000 },
    action: "daily digest",
  });
  const [a, b] = await Promise.all([app.shareCron(source.id, "U4", "U1"), app.shareCron(source.id, "U4", "U1")]);
  assert.equal(a.copy.id, b.copy.id);
  assert.deepEqual([a.existed, b.existed].sort(), [false, true]);
  const invites = (await app.pendingDeliveries("web")).filter((d) => d.idempotencyKey === `cron-shared:${a.copy.id}`);
  assert.equal(invites.length, 1);
  assert.equal(invites[0]!.destination.target, a.copy.destination?.target);
  const dm = (await built.sessions.getByThread(a.copy.destination!.target))!;
  await built.sessions.addParticipant(dm.id, "U9");
  await app.updateCron(source.id, { action: "updated digest" }, { actorId: "U1" });
  assert.equal(
    (await app.pendingDeliveries("web")).filter((d) => d.idempotencyKey?.startsWith(`cron-linked-update:${a.copy.id}:`))
      .length,
    0,
  );
  const notices = (await app.pendingDeliveries("principal")).filter((d) =>
    d.idempotencyKey?.startsWith(`cron-linked-update:${a.copy.id}:`),
  );
  assert.equal(notices.length, 1);
  const { cron: preExisting } = await app.createSharedCron(
    {
      ownerScopeId: personalScope("U5"),
      owner: "U5",
      createdBy: "U5",
      schedule: { everyMs: 60_000 },
      action: "daily digest",
      enabled: false,
      sharedFrom: source.id,
      sharedOrigin: { ownerScopeId: source.ownerScopeId },
      destination: { type: "principal", target: "U5", audienceScopeId: personalScope("U5") },
    },
    (await app.getCron(source.id))!,
  );
  const recovered = await app.shareCron(source.id, "U5", "U1");
  assert.equal(recovered.existed, true);
  assert.equal(recovered.copy.id, preExisting.id);
  await app.shareCron(source.id, "U5", "U1");
  assert.equal(
    (await app.pendingDeliveries("principal")).filter((d) => d.idempotencyKey === `cron-shared:${preExisting.id}`)
      .length,
    1,
  );
});
