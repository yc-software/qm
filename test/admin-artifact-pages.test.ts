import { seedMembers, testMember } from "./support/directory-fixtures.ts";
import "./support/auto-fake-sprites.ts";
import { testTenant } from "./support/test-tenant.ts";

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { createInsecureTestServer } from "../src/api/server.ts";
import { buildApp, testCore } from "./support/build-app.ts";
import { testConfig } from "./support/test-config.ts";
import { runNowSettled } from "./support/settle.ts";
import { personalScope, scopeOwnerFilter } from "../src/types.ts";

function start() {
  const built = buildApp(testConfig({ dataDir: mkdtempSync(join(tmpdir(), "admin-artifacts-")) }));
  const server = createInsecureTestServer(built.app, testCore(built));
  server.listen(0);
  const base = `http://localhost:${(server.address() as AddressInfo).port}`;
  return { base, built, close: () => new Promise<void>((r) => server.close(() => r())) };
}

const ALICE_ADMIN = { "x-admin-actor": "admin-alice@default-org" };
const json = async (r: Response): Promise<any> => r.json();

test("per-kind artifact reads are scope-filtered, authz-gated, and audited", async () => {
  const s = start();
  try {
    const cron = await s.built.app.createCron({
      ownerScopeId: personalScope("U1"),
      owner: "U1",
      createdBy: "U1",
      schedule: { everyMs: 60_000 },
      action: "ping",
      destination: { type: "slack", target: "D1", audienceScopeId: personalScope("U1") },
    });
    await s.built.app.createCron({
      ownerScopeId: personalScope("OTHER"),
      owner: "U9",
      createdBy: "U9",
      schedule: { everyMs: 60_000 },
      action: "noise",
    });
    const madeSkill = await s.built.skills.create({
      scopeId: personalScope("U1"),
      manifest: { name: "summarize", description: "sum it up", requiredCapabilities: [], body: "..." },
      createdBy: "U1",
    });
    await s.built.skills.recordUse(madeSkill.id, 777);

    const crons = await json(await fetch(`${s.base}/v1/admin/crons?scope=personal:U1`, { headers: ALICE_ADMIN }));
    assert.equal(crons.crons.length, 1, "crons from other scopes are filtered out");
    assert.equal(crons.crons[0].action, "ping");
    const detail = await json(
      await fetch(`${s.base}/v1/admin/crons/${cron.id}?scope=personal:U1`, { headers: ALICE_ADMIN }),
    );
    assert.deepEqual(detail.cron, crons.crons[0], "the detail read carries the same row as the list");
    for (const path of [`${cron.id}?scope=personal:OTHER`, "gone?scope=personal:U1"])
      assert.equal(
        (await fetch(`${s.base}/v1/admin/crons/${path}`, { headers: ALICE_ADMIN })).status,
        404,
        "a cron outside the scope reads as absent, like the list",
      );
    const stranger = { "x-admin-actor": "nobody@default-org" };
    assert.equal(
      (await fetch(`${s.base}/v1/admin/crons/${cron.id}?scope=personal:U1`, { headers: stranger })).status,
      403,
    );
    assert.equal(crons.crons[0].createdBy, "U1");
    assert.equal(crons.crons[0].schedule.everyMs, 60_000);
    assert.deepEqual(crons.crons[0].destination, { type: "slack", target: "D1", audienceScopeId: personalScope("U1") });
    assert.ok(crons.crons[0].createdAt > 0, "rows carry createdAt for the dashboard");

    const skills = await json(await fetch(`${s.base}/v1/admin/skills?scope=personal:U1`, { headers: ALICE_ADMIN }));
    assert.equal(skills.skills.length, 1);
    assert.equal(skills.skills[0].name, "summarize");
    assert.equal(skills.skills[0].description, "sum it up");
    assert.equal(skills.skills[0].status, "draft");
    assert.equal(skills.skills[0].lastUsedAt, 777, "rows carry lastUsedAt for the recency sort");

    const publishedApps = await json(
      await fetch(`${s.base}/v1/admin/apps?scope=personal:U1`, { headers: ALICE_ADMIN }),
    );
    assert.deepEqual(
      publishedApps,
      { scopeId: personalScope("U1"), apps: [] },
      "a scope with no apps answers an honest empty list",
    );

    for (const kind of ["crons", "apps", "skills"]) {
      assert.equal(
        (await fetch(`${s.base}/v1/admin/${kind}`, { headers: ALICE_ADMIN })).status,
        400,
        `${kind}: scope is required`,
      );
      assert.equal(
        (
          await fetch(`${s.base}/v1/admin/${kind}?scope=personal:U1`, {
            headers: { "x-admin-actor": "nobody@default-org" },
          })
        ).status,
        403,
        `${kind}: admin-only`,
      );
      assert.ok(
        (await s.built.auditLog.events(testTenant)).some(
          (e) => e.action === `${kind}.read` && e.scopeLabel === personalScope("U1"),
        ),
        `${kind}: the read is audited`,
      );
    }
  } finally {
    await s.close();
  }
});

test("an admin can edit and clear a cron destination inside the administered scope", async () => {
  const s = start();
  try {
    const cron = await s.built.app.createCron({
      ownerScopeId: personalScope("U1"),
      owner: "U1",
      createdBy: "U1",
      schedule: { everyMs: 60_000 },
      action: "ping",
    });

    const set = await fetch(`${s.base}/v1/admin/crons/${encodeURIComponent(cron.id)}/destination?scope=personal:U1`, {
      method: "PUT",
      headers: { ...ALICE_ADMIN, "content-type": "application/json" },
      body: JSON.stringify({
        destination: { type: "principal", target: "U2", onBehalfOf: "U1" },
      }),
    });
    assert.equal(set.status, 200);
    assert.deepEqual((await s.built.app.getCron(cron.id))?.destination, {
      type: "principal",
      target: "U2",
      audienceScopeId: personalScope("U2"),
      onBehalfOf: "U1",
    });

    const invalid = await fetch(
      `${s.base}/v1/admin/crons/${encodeURIComponent(cron.id)}/destination?scope=personal:U1`,
      {
        method: "PUT",
        headers: { ...ALICE_ADMIN, "content-type": "application/json" },
        body: JSON.stringify({ destination: { type: "email", target: "ops@example.com" } }),
      },
    );
    assert.equal(invalid.status, 400, "admin destination edits stay limited to current destination shapes");

    const outsideScope = await fetch(
      `${s.base}/v1/admin/crons/${encodeURIComponent(cron.id)}/destination?scope=channel:C9`,
      {
        method: "PUT",
        headers: { ...ALICE_ADMIN, "content-type": "application/json" },
        body: JSON.stringify({ destination: { type: "slack", target: "C9", audienceScopeId: "channel:C9" } }),
      },
    );
    assert.equal(outsideScope.status, 403, "a scoped admin route cannot edit another scope's cron");

    const clear = await fetch(`${s.base}/v1/admin/crons/${encodeURIComponent(cron.id)}/destination?scope=personal:U1`, {
      method: "PUT",
      headers: { ...ALICE_ADMIN, "content-type": "application/json" },
      body: JSON.stringify({ destination: null }),
    });
    assert.equal(clear.status, 200);
    assert.equal((await s.built.app.getCron(cron.id))?.destination, undefined);
    assert.ok(
      (await s.built.auditLog.events(testTenant)).some(
        (e) => e.action === "cron.destination.update" && e.scopeLabel === personalScope("U1"),
      ),
      "the admin edit is audited",
    );
  } finally {
    await s.close();
  }
});

test("a single skill drills in to its body, capabilities, and approvals — scope-pinned and audited", async () => {
  const s = start();
  try {
    const made = await s.built.skills.create({
      scopeId: personalScope("U1"),
      manifest: {
        name: "summarize",
        description: "sum it up",
        requiredCapabilities: ["egress:example.com"],
        body: "# Summarize\nDo the thing.",
      },
      createdBy: "U1",
    });

    const got = await json(
      await fetch(`${s.base}/v1/admin/skills/${made.id}?scope=personal:U1`, { headers: ALICE_ADMIN }),
    );
    assert.equal(got.name, "summarize");
    assert.equal(got.body, "# Summarize\nDo the thing.", "the full SKILL.md body comes back for the drill-in");
    assert.deepEqual(got.requiredCapabilities, ["egress:example.com"]);
    assert.ok(
      (await s.built.auditLog.events(testTenant)).some(
        (e) => e.action === "skill.read" && e.scopeLabel === personalScope("U1"),
      ),
      "the read is audited",
    );

    const mismatched = await json(
      await fetch(`${s.base}/v1/admin/skills/${made.id}?scope=channel:C9`, { headers: ALICE_ADMIN }),
    );
    assert.equal(
      mismatched.id,
      made.id,
      "a skill deep link resolves by id even when the scope filter doesn't match (grants are org-wide)",
    );
    assert.equal(mismatched.ownerScopeId, personalScope("U1"), "the response reports the skill's own scope");
    const orgGot = await json(
      await fetch(`${s.base}/v1/admin/skills/${made.id}?scope=org:default-org`, { headers: ALICE_ADMIN }),
    );
    assert.equal(orgGot.id, made.id, "an org scope reads any skill");
    assert.equal(
      (await fetch(`${s.base}/v1/admin/skills/does-not-exist?scope=org:default-org`, { headers: ALICE_ADMIN })).status,
      404,
    );
    assert.equal(
      (
        await fetch(`${s.base}/v1/admin/skills/${made.id}?scope=personal:U1`, {
          headers: { "x-admin-actor": "nobody@default-org" },
        })
      ).status,
      403,
      "admin-only",
    );
  } finally {
    await s.close();
  }
});

test('an org scope reads everything — the dashboard\'s default "All scopes" view', async () => {
  const s = start();
  try {
    await s.built.app.createCron({
      ownerScopeId: personalScope("U1"),
      owner: "U1",
      createdBy: "U1",
      schedule: { everyMs: 60_000 },
      action: "ping",
    });
    await s.built.app.createCron({
      ownerScopeId: "channel:C9",
      owner: "U2",
      createdBy: "U2",
      schedule: { everyMs: 60_000 },
      action: "digest",
    });
    await s.built.skills.create({
      scopeId: personalScope("U1"),
      manifest: { name: "summarize", description: "sum it up", requiredCapabilities: [], body: "..." },
      createdBy: "U1",
    });
    s.built.errors.record(testTenant, {
      category: "turn",
      code: "boom",
      message: "redacted",
      scopeLabel: personalScope("U1"),
      sessionId: "sess-1",
    });
    s.built.errors.record(testTenant, {
      category: "turn",
      code: "bang",
      message: "redacted",
      scopeLabel: "channel:C9",
    });

    const crons = await json(await fetch(`${s.base}/v1/admin/crons?scope=org:default-org`, { headers: ALICE_ADMIN }));
    assert.deepEqual(
      crons.crons.map((c: any) => c.ownerScopeId).sort(),
      ["channel:C9", personalScope("U1")],
      "org scope lists every scope's crons, labelled with their owner scope",
    );

    const skills = await json(await fetch(`${s.base}/v1/admin/skills?scope=org:default-org`, { headers: ALICE_ADMIN }));
    assert.ok(
      skills.skills.some((k: any) => k.ownerScopeId === personalScope("U1")),
      "org scope includes other scopes' skills (alongside the seeded org ones)",
    );

    const errors = await json(await fetch(`${s.base}/v1/admin/errors?scope=org:default-org`, { headers: ALICE_ADMIN }));
    assert.deepEqual(
      errors.errors.map((e: any) => e.scopeLabel).sort(),
      ["channel:C9", personalScope("U1")],
      "org scope sees every scope's errors",
    );
    const scoped = await json(await fetch(`${s.base}/v1/admin/errors?scope=personal:U1`, { headers: ALICE_ADMIN }));
    assert.deepEqual(
      scoped.errors.map((e: any) => e.scopeLabel),
      [personalScope("U1")],
      "a non-org scope still filters",
    );
    const bySession = await json(
      await fetch(`${s.base}/v1/admin/errors?scope=org:default-org&sessionId=sess-1`, { headers: ALICE_ADMIN }),
    );
    assert.deepEqual(
      bySession.errors.map((e: any) => e.code),
      ["boom"],
      "sessionId narrows to that session's errors (the transcript error strip)",
    );
    const noSession = await json(
      await fetch(`${s.base}/v1/admin/errors?scope=org:default-org&sessionId=sess-none`, { headers: ALICE_ADMIN }),
    );
    assert.deepEqual(noSession.errors, [], "an unknown sessionId matches nothing");

    const audit = await json(await fetch(`${s.base}/v1/admin/audit?scope=org:default-org`, { headers: ALICE_ADMIN }));
    assert.ok(
      audit.events.some((e: any) => e.scopeLabel !== "org:default-org"),
      "org scope sees admin activity on every scope, not just org-labelled events",
    );
  } finally {
    await s.close();
  }
});

test("the skills list + detail link an imported skill to its pack; built-in/personal skills don't", async () => {
  const s = start();
  try {
    const pack = await s.built.app.registerSkillPack({
      kind: "git",
      url: "https://github.com/acme/skills-pack.git",
      ref: "main",
      syncMode: "pinned",
      trustTier: "third-party",
      targetScopeId: "org:default-org",
      subset: "all",
      createdBy: "admin-alice",
    });
    const imported = await s.built.skills.create({
      scopeId: "org:default-org",
      manifest: { name: "from-pack", description: "imported", requiredCapabilities: [], body: "..." },
      createdBy: `pack:${pack.id}`,
      pack: { packId: pack.id, commit: "abc123", upstreamName: "from-pack" },
    });
    await s.built.skills.create({
      scopeId: "org:default-org",
      manifest: { name: "homegrown", description: "local", requiredCapabilities: [], body: "..." },
      createdBy: "system:plugin-skills",
    });

    const list = await json(await fetch(`${s.base}/v1/admin/skills?scope=org:default-org`, { headers: ALICE_ADMIN }));
    const listImported = list.skills.find((k: any) => k.name === "from-pack");
    assert.deepEqual(
      listImported.pack,
      { id: pack.id, url: "https://github.com/acme/skills-pack.git" },
      "an imported skill carries its pack {id,url} so Created-by can link to it",
    );
    const listSeeded = list.skills.find((k: any) => k.name === "homegrown");
    assert.equal(
      listSeeded.pack,
      undefined,
      "a built-in/personal skill has no pack — the column falls back to createdBy",
    );

    const detail = await json(
      await fetch(`${s.base}/v1/admin/skills/${imported.id}?scope=org:default-org`, { headers: ALICE_ADMIN }),
    );
    assert.deepEqual(
      detail.pack,
      { id: pack.id, url: "https://github.com/acme/skills-pack.git" },
      "the drill-in detail carries the same pack provenance",
    );
  } finally {
    await s.close();
  }
});

test("scoped cron list and detail agree for every owner scope kind, archived crons included", async () => {
  const s = start();
  try {
    const made = [];
    for (const ownerScopeId of [personalScope("U1"), "channel:C1", "group:G1", "team:T1", "persona:P1"])
      made.push(
        await s.built.crons.create({
          ownerScopeId,
          owner: "U1",
          createdBy: "U1",
          schedule: { everyMs: 60_000 },
          action: "go",
        }),
      );
    await s.built.crons.update(made[1]!.id, { archived: true });
    const get = (path: string) => fetch(`${s.base}/v1/admin/crons${path}`, { headers: ALICE_ADMIN });
    for (const cron of made) {
      const listed = (await json(await get(`?scope=${cron.ownerScopeId}`))).crons.map((c: { id: string }) => c.id);
      assert.deepEqual(listed, [cron.id], cron.ownerScopeId);
      assert.equal((await get(`/${cron.id}?scope=${cron.ownerScopeId}`)).status, 200, cron.ownerScopeId);
      assert.equal((await get(`/${cron.id}?scope=channel:ELSEWHERE`)).status, 404, cron.ownerScopeId);
      assert.equal((await get(`/${cron.id}?scope=org:default-org`)).status, 200, cron.ownerScopeId);
    }
    const all = (await json(await get("?scope=org:default-org"))).crons.map((c: { id: string }) => c.id);
    assert.deepEqual(all.sort(), made.map((c) => c.id).sort());
    assert.equal(scopeOwnerFilter("").includes("channel:C1"), false, "only an org scope sees every owner");
  } finally {
    await s.close();
  }
});

test("admin cron runtime edits preserve task authority and reject unavailable or out-of-scope choices", async () => {
  const s = start();
  try {
    const cron = await s.built.crons.create({
      ownerScopeId: personalScope("U1"),
      owner: "U1",
      createdBy: "U1",
      schedule: { everyMs: 60_000 },
      action: "run the existing script",
      destination: { type: "principal", target: "U1" },
    });
    const runtime = { modelId: "claude-sonnet-5" };
    const put = (body: unknown, scope = personalScope("U1"), actor = ALICE_ADMIN) =>
      fetch(`${s.base}/v1/admin/crons/${cron.id}/runtime?scope=${scope}`, {
        method: "PUT",
        headers: { ...actor, "content-type": "application/json" },
        body: JSON.stringify(body),
      });
    assert.equal((await put({ runtime }, personalScope("U1"), { "x-admin-actor": "nobody@default-org" })).status, 403);
    assert.equal((await put({ runtime }, "channel:C9")).status, 403);
    assert.equal((await put({ runtime: { ...runtime, modelId: "unavailable" } })).status, 400);
    assert.equal((await put({ runtime, action: "replace the task" })).status, 400);
    assert.equal((await put({})).status, 400);
    const result = await put({ runtime });
    assert.equal(result.status, 200);
    assert.deepEqual(await result.json(), { cron: { id: cron.id, runtime } });
    const updated = await s.built.app.getCron(cron.id);
    assert.deepEqual(updated, { ...cron, runtime });
    const listed = await json(await fetch(`${s.base}/v1/admin/crons?scope=personal:U1`, { headers: ALICE_ADMIN }));
    assert.deepEqual(listed.crons[0].runtime, runtime);
    const copy = (await s.built.app.shareCron(cron.id, "U2", "U1")).copy;
    await s.built.app.updateCron(copy.id, { enabled: true }, { actorId: "U2" });
    assert.equal((await put({ runtime: null })).status, 200);
    assert.deepEqual(await s.built.app.getCron(cron.id), { ...cron, runtime: null });
    assert.equal((await s.built.app.getCron(copy.id))?.enabled, false);
    assert.equal((await s.built.app.getCron(copy.id))?.runtime, null);
    const audit = (await s.built.auditLog.events(testTenant)).filter((event) => event.action === "cron.runtime.update");
    assert.equal(audit.length, 2);
    assert.ok(audit.every((event) => event.principalId === "admin-alice" && event.resource === cron.id));
  } finally {
    await s.close();
  }
});

test("an admin edit's destination audience follows its target and cannot be supplied by the caller", async () => {
  const s = start();
  try {
    const dm = { type: "slack", target: "D1:1.2", audienceScopeId: personalScope("U1") };
    const cron = await s.built.app.createCron({
      ownerScopeId: personalScope("U1"),
      owner: "U1",
      createdBy: "U1",
      schedule: { everyMs: 60_000 },
      action: "ping",
      destination: dm,
    });
    const put = (destination: unknown, id = cron.id) =>
      fetch(`${s.base}/v1/admin/crons/${encodeURIComponent(id)}/destination?scope=personal:U1`, {
        method: "PUT",
        headers: { ...ALICE_ADMIN, "content-type": "application/json" },
        body: JSON.stringify({ destination }),
      });
    const stored = async (id = cron.id) => (await s.built.app.getCron(id))?.destination;

    assert.equal((await put({ type: "slack", target: "C9", audienceScopeId: personalScope("U1") })).status, 400);
    assert.deepEqual(await stored(), dm, "a caller-supplied audience is refused and changes nothing");

    assert.equal((await put({ type: "slack", target: "D1:1.2" })).status, 200);
    assert.deepEqual(await stored(), dm, "saving the same target keeps the audience the server stamped on it");

    assert.equal((await put({ type: "slack", target: "D1:5.6" })).status, 200);
    assert.deepEqual(
      await stored(),
      { ...dm, target: "D1:5.6" },
      "another thread in the same conversation keeps the conversation's audience",
    );

    assert.equal((await put({ type: "slack", target: "C9:3.4" })).status, 200);
    assert.deepEqual(await stored(), { type: "slack", target: "C9:3.4", audienceScopeId: "channel:C9" });

    assert.equal((await put({ type: "principal", target: "oidc:H:alice" })).status, 200);
    assert.equal((await put({ type: "principal", target: "oidc:H:bob" })).status, 200);
    assert.deepEqual(
      await stored(),
      { type: "principal", target: "oidc:H:bob", audienceScopeId: personalScope("oidc:H:bob") },
      "a principal's audience is always that principal, even when its id contains a colon",
    );

    const groupCron = await s.built.app.createCron({
      ownerScopeId: personalScope("U1"),
      owner: "U1",
      createdBy: "U1",
      schedule: { everyMs: 60_000 },
      action: "ping",
      destination: { type: "group", target: "G1", audienceScopeId: "group:G1" },
    });
    assert.equal((await put({ type: "slack", target: "G1:3.4" }, groupCron.id)).status, 200);
    assert.deepEqual(
      await stored(groupCron.id),
      { type: "slack", target: "G1:3.4", audienceScopeId: "group:G1" },
      "a group DM cron saved from the editor keeps its group audience",
    );
  } finally {
    await s.close();
  }
});

test("an admin edit cannot aim a cron at a channel its owner can't see by labelling it the cron's home", async () => {
  const s = start();
  try {
    await seedMembers(s.built.app, [testMember("U1", "Una")]);
    await s.built.directory.replaceChannels(
      [
        { channelId: "C-home", name: "home", isPrivate: true },
        { channelId: "C-secret", name: "secret", isPrivate: true },
      ],
      [{ channelId: "C-home", principalId: "U1" }],
    );
    const homes = [
      {
        ownerScopeId: "channel:C-home",
        destination: { type: "slack", target: "C-home", audienceScopeId: "channel:C-home" },
      },
      {
        ownerScopeId: personalScope("U1"),
        destination: { type: "principal", target: "U1", audienceScopeId: personalScope("U1") },
      },
    ];
    const statuses: number[] = [];
    for (const home of homes) {
      const cron = await s.built.app.createCron({
        ...home,
        owner: "U1",
        createdBy: "U1",
        schedule: { everyMs: 3_600_000 },
        message: `numbers from ${home.ownerScopeId}`,
      });
      for (const destination of [
        { type: "slack", target: "C-secret", audienceScopeId: home.ownerScopeId },
        { type: "slack", target: "C-secret" },
      ]) {
        const put = await fetch(
          `${s.base}/v1/admin/crons/${encodeURIComponent(cron.id)}/destination?scope=${encodeURIComponent(home.ownerScopeId)}`,
          {
            method: "PUT",
            headers: { ...ALICE_ADMIN, "content-type": "application/json" },
            body: JSON.stringify({ destination }),
          },
        );
        statuses.push(put.status);
        await runNowSettled(s.built.scheduler, cron.id);
      }
    }
    assert.deepEqual(
      (await s.built.deliveries.pending("slack")).filter((d) => d.destination.target === "C-secret").map((d) => d.text),
      [],
      "neither cron's output reaches a channel its owner is not in",
    );
    assert.deepEqual(statuses, [400, 200, 400, 200], "the labelled edit is refused and the plain retarget is accepted");
  } finally {
    await s.close();
  }
});
