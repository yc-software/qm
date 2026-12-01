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
import { personalScope } from "../src/types.ts";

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
  assert.equal(copy.owner, "U2");
  assert.equal(copy.ownerScopeId, personalScope("U2"));
  assert.equal(copy.enabled, false);
  assert.equal(copy.destination?.type, "web");
  const noticesFor = async (target: string | undefined) =>
    (await app.pendingDeliveries("web")).filter((d) => d.destination.target === target);
  assert.match((await noticesFor(copy.destination?.target))[0]?.text ?? "", new RegExp(`turning cron ${copy.id} on`));
  assert.equal((await app.shareCron(source.id, "U2", "U1")).copy.id, copy.id);

  const directCopy = await built.crons.create({
    ownerScopeId: personalScope("U4"),
    owner: "U4",
    createdBy: "U4",
    schedule: { everyMs: 60_000 },
    action: "direct",
    enabled: true,
    sharedFrom: source.id,
  });
  assert.equal(directCopy.enabled, false);

  await app.updateCron(copy.id, { enabled: true }, { actorId: "U2" });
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
    await app.updateCron(copy.id, { enabled: true }, { actorId: "U2" });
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

  await app.updateCron(copy.id, { enabled: true }, { actorId: "U2" });
  await built.crons.updateLinked(source.id, { message: "Forced" }, { message: "Forced", enabled: true });
  assert.equal((await app.getCron(copy.id))?.enabled, false);

  await app.updateCron(copy.id, { enabled: true }, { actorId: "U2" });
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

  await app.updateCron(directCopy.id, { archived: true }, { actorId: "U4" });
  const failing = (await app.shareCron(source.id, "U5", "U1")).copy;
  await app.updateCron(failing.id, { enabled: true }, { actorId: "U5" });
  const enqueue = app.enqueueDelivery.bind(app);
  app.enqueueDelivery = async (input) => {
    if (input.idempotencyKey.startsWith(`cron-linked-update:${failing.id}:`)) throw new Error("delivery down");
    return enqueue(input);
  };
  await app.updateCron(source.id, { message: "After archive" }, { actorId: "U1" });
  assert.equal((await app.getCron(failing.id))?.enabled, false);
  assert.equal(
    (await app.pendingDeliveries("web")).some((d) =>
      d.idempotencyKey.startsWith(`cron-linked-update:${directCopy.id}:`),
    ),
    false,
  );
  assert.ok((await built.errors.list(testTenant)).some((e) => e.code === "linked_pause_notice_failed"));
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
  await app.updateCron(accepted.id, { enabled: true }, { actorId: "U3" });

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
  assert.match(note ?? "", /posts as the persona Ada: they now have read access/);
  assert.equal(await app.personas!.role("U2", personaId), "read");
  assert.deepEqual(await app.cronOrigin(copy), { personaId, project: { id: project.id, name: "Launch" } });
});
