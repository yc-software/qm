import { test } from "node:test";
import assert from "node:assert/strict";
import { createCronStore } from "../src/cron/cron-store.ts";
import { createSkillStore, type Skill } from "../src/skills/skill-store.ts";
import { createDeployStore, type PublishedApp } from "../src/deploy/deploy-store.ts";
import type { Cron } from "../src/triggers/types.ts";
import { scopeId } from "../src/types.ts";
import { testMap, testAdvisoryLock, testDatabaseUrl, testDeployBackings } from "./support/test-database.ts";
import { createPostgresCronFireStore } from "../src/cron/fire-store.ts";

test("crons persist to the backing map (a second store instance reads them back)", async () => {
  const map = testMap<Cron>();
  const s1 = createCronStore(map, { fires: createPostgresCronFireStore(testDatabaseUrl()) });
  const c = await s1.create({
    schedule: { everyMs: 60_000 },
    action: "summarize signups",
    ownerScopeId: scopeId("personal", "U1"),
    owner: "U1",
    createdBy: "U1",
    destination: { type: "dm", target: "U1" },
  });
  await s1.claimSlot(c.id, c.nextFireAt!, 123);

  const s2 = createCronStore(map, { fires: createPostgresCronFireStore(testDatabaseUrl()) });
  const got = await s2.get(c.id);
  assert.equal(got?.action, "summarize signups");
  assert.equal(got?.lastFiredAt, 123);
});

test("skills persist AND verify with a stable signing secret across store instances", async () => {
  const map = testMap<Skill>();
  const secret = "stable-test-secret";
  const s1 = createSkillStore({ advisoryLock: testAdvisoryLock(), signingSecret: secret, backing: map });
  const sk = await s1.create({
    scopeId: scopeId("personal", "U1"),
    manifest: { name: "digest", description: "make a digest", requiredCapabilities: [], body: "..." },
    createdBy: "U1",
  });

  const s2 = createSkillStore({ advisoryLock: testAdvisoryLock(), signingSecret: secret, backing: map });
  const got = await s2.get(sk.id);
  assert.ok(got, "skill is readable through a second store instance");
  assert.equal(got!.manifest.name, "digest");
  assert.equal(s2.verify(got!), true);
});

test("skill mutations reject names that could escape or collide when materialized", async () => {
  const backing = testMap<Skill>();
  const skills = createSkillStore({ advisoryLock: testAdvisoryLock(), backing });
  const manifest = (name: string) => ({ name, description: "d", requiredCapabilities: [], body: "b" });
  for (const name of ["..", "foo/bar", "foo\\bar", "foo bar", ".hidden", "foo."]) {
    await assert.rejects(
      () => skills.create({ scopeId: scopeId("personal", "U1"), manifest: manifest(name), createdBy: "U1" }),
      /skill name must/,
    );
  }

  const legacy = await skills.create({
    scopeId: scopeId("personal", "U1"),
    manifest: manifest("safe-name"),
    createdBy: "U1",
  });
  await backing.merge(legacy.id, { manifest: manifest("foo/bar"), status: "reviewed" });
  await assert.rejects(() => skills.publish(legacy.id), /skill name must/);
  assert.equal(
    (await skills.visibleFor([scopeId("personal", "U1")])).length,
    0,
    "legacy unsafe records never reach materialization",
  );
});

test("apps persist with immutable versions across store instances", async () => {
  const map = testMap<PublishedApp>();
  const s1 = createDeployStore(testDeployBackings({ deployments: map }));
  const d = await s1.create({
    ownerScopeId: scopeId("team", "T1"),
    createdBy: "U1",
    entrypoint: "node server.js",
    snapshotDir: "/snap/1",
  });
  await s1.addVersion(d.id, { entrypoint: "node server.js --v2", snapshotDir: "/snap/2" });

  const s2 = createDeployStore(testDeployBackings({ deployments: map }));
  const got = await s2.get(d.id);
  assert.equal(got?.versions.length, 2);
  assert.equal(got?.currentVersion, 2);
  assert.equal((await s2.versionOf(d.id, 1))?.snapshotDir, "/snap/1");
});

test("map iteration is deterministic id order — metadata updates (recordUse-style merges) must not reorder", async () => {
  const map = testMap<{ name: string; lastUsedAt?: number }>();
  await map.put("b", { name: "beta" });
  await map.put("c", { name: "gamma" });
  await map.put("a", { name: "alpha" });
  await map.merge("b", { lastUsedAt: Date.now() });
  assert.deepEqual(
    (await map.all()).map((v) => v.name),
    ["alpha", "beta", "gamma"],
  );
  assert.deepEqual(
    (await map.entries()).map(([id]) => id),
    ["a", "b", "c"],
  );
});

interface SelectRow {
  id: string;
  owner: string;
  secretEnc?: string;
  nested: { keep: string };
}

test("map select filters case-insensitively on one field and strips omitted top-level keys", async () => {
  const map = testMap<SelectRow>();
  await map.put("b", { id: "b", owner: "U1", secretEnc: "enc-b", nested: { keep: "b" } });
  await map.put("a", { id: "a", owner: "u1", secretEnc: "enc-a", nested: { keep: "a" } });
  await map.put("c", { id: "c", owner: "Alice@X.com", secretEnc: "enc-c", nested: { keep: "c" } });

  const mine = await map.select({ omit: ["secretEnc"], where: { field: "owner", anyOfFold: ["U1"] } });
  assert.deepEqual(mine, [
    { id: "a", owner: "u1", nested: { keep: "a" } },
    { id: "b", owner: "U1", nested: { keep: "b" } },
  ]);

  const alice = await map.select({ where: { field: "owner", anyOfFold: ["alice@x.COM"] } });
  assert.equal(alice.length, 1);
  assert.equal(alice[0]!.secretEnc, "enc-c", "without omit the full value comes back");

  assert.deepEqual(await map.select({ where: { field: "owner", anyOfFold: [] } }), []);
  assert.equal((await map.select({})).length, 3, "no filter and no projection reads everything");
  assert.deepEqual(
    (await map.select({ where: { field: "owner", anyOfFold: ["U1"] }, limit: 1, afterId: "a" })).map((r) => r.id),
    ["b"],
  );
});

test("select sweeps non-ASCII field values into the candidate set — SQL and JS case folding disagree there, so the caller's exact refilter decides", async () => {
  const map = testMap<SelectRow>();
  await map.put("t", { id: "t", owner: "İstanbul@X.com", nested: { keep: "t" } });
  await map.put("u", { id: "u", owner: "U1", nested: { keep: "u" } });
  const candidates = await map.select({ where: { field: "owner", anyOfFold: ["no-such-owner"] } });
  assert.deepEqual(
    candidates.map((r) => r.id),
    ["t"],
    "a non-ASCII value is never silently dropped by the fold prefilter",
  );
});

test("map select returns clones — mutating a result cannot poison the store", async () => {
  const map = testMap<SelectRow>();
  await map.put("x", { id: "x", owner: "U1", nested: { keep: "x" } });
  const [row] = await map.select({ where: { field: "owner", anyOfFold: ["u1"] } });
  row!.nested.keep = "EVIL";
  assert.equal((await map.get("x"))!.nested.keep, "x");
});
