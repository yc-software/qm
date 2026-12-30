import { test } from "node:test";
import assert from "node:assert/strict";
import { createCronStore } from "../../src/cron/cron-store.ts";
import { createPostgresCronFireStore } from "../../src/cron/fire-store.ts";
import type { DurableMap } from "../../src/persistence/durable-map.ts";
import { scopeId } from "../../src/types.ts";
import type { Cron } from "../../src/triggers/types.ts";
import { testDatabaseUrl, testMap } from "../support/test-database.ts";

const base = { action: "x", owner: "U1", createdBy: "U1", ownerScopeId: scopeId("personal", "U1") };

test("invariant: a deleted cron stays deleted when a linked update races the delete", async () => {
  const backing = testMap<Cron>();
  let deleteDuringUpdate: (() => Promise<void>) | undefined;
  const racing: DurableMap<Cron> = {
    ...backing,
    async select(query) {
      const rows = await backing.select(query);
      await deleteDuringUpdate?.();
      return rows;
    },
  };
  const store = createCronStore(racing, { fires: createPostgresCronFireStore(testDatabaseUrl()) });
  const cron = await store.create({ ...base, schedule: { everyMs: 60_000 } });
  deleteDuringUpdate = async () => {
    deleteDuringUpdate = undefined;
    await store.delete(cron.id);
  };

  await store.updateLinked(cron.id, { title: "renamed", enabled: true }, {});

  const after = await backing.get(cron.id);
  assert.equal(after, null, `deleted cron came back as ${JSON.stringify(after)}`);
});

test("invariant: one cron row the scheduler cannot read does not stop every other cron in the tenant", async () => {
  const backing = testMap<Cron>();
  let deleteDuringUpdate: (() => Promise<void>) | undefined;
  const racing: DurableMap<Cron> = {
    ...backing,
    async select(query) {
      const rows = await backing.select(query);
      await deleteDuringUpdate?.();
      return rows;
    },
  };
  const store = createCronStore(racing, { fires: createPostgresCronFireStore(testDatabaseUrl()) });
  const healthy = await store.create({ ...base, schedule: { firstFireAt: 1 } });
  const doomed = await store.create({ ...base, schedule: { everyMs: 60_000 } });
  deleteDuringUpdate = async () => {
    deleteDuringUpdate = undefined;
    await store.delete(doomed.id);
  };
  await store.updateLinked(doomed.id, { title: "renamed", enabled: true }, {});

  const due = await store.due(Date.now());
  assert.deepEqual(
    due.map((c) => c.id),
    [healthy.id],
  );
});
