import assert from "node:assert/strict";
import { test } from "node:test";
import { configurePgPooling, connectionShare, createPgPool, queryPoolSize } from "../src/persistence/pg-pool.ts";

const url = process.env.DATABASE_URL;
const skip = url ? false : "set DATABASE_URL (a Postgres) to run the pool sizing tests";

test("every process can fill both pools without exceeding the server's non-reserved connections", () => {
  const server = { maxConnections: 790, reserved: 5 };
  for (const processes of [1, 2, 6, 9]) {
    const share = connectionShare(server, processes);
    assert.ok(processes * 2 * share <= server.maxConnections - server.reserved, `${processes} processes`);
  }
  assert.equal(connectionShare(server, 6), 65);
  assert.equal(connectionShare({ maxConnections: 4, reserved: 3 }, 2), 1);
});

test("pools size from the server's max_connections, capped by what the workers can use", { skip }, async () => {
  configurePgPooling({ workers: 2, processes: 1 });
  const store = createPgPool(url!);
  try {
    const [setting] = await store.q(
      `SELECT current_setting('max_connections')::int AS max,
              current_setting('superuser_reserved_connections')::int
                + coalesce(current_setting('reserved_connections', true)::int, 0) AS reserved`,
    );
    const share = connectionShare({ maxConnections: setting!.max as number, reserved: setting!.reserved as number }, 1);
    assert.equal((await store.pool()).options.max, Math.min(4, share));
    assert.equal(queryPoolSize(), Math.min(4, share));
    assert.equal((await store.sessionPool()).options.max, Math.min(64, share));
  } finally {
    await store.close();
    configurePgPooling({});
  }
});
