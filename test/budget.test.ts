import "./support/auto-fake-sprites.ts";

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { estimateCostUsd } from "../src/ratelimit/budget.ts";
import { DEFAULT_AGENT_INPUT_USD_PER_MTOK } from "../src/model/pi-models.ts";
import { buildApp } from "./support/build-app.ts";
import type { TurnRequest } from "../src/types.ts";
import { testConfig } from "./support/test-config.ts";
import { createPostgresBudgetTracker } from "../src/ratelimit/postgres-budget.ts";
import { testDatabaseUrl } from "./support/test-database.ts";
import { testTenant as tenant } from "./support/test-tenant.ts";

test("budget tracker accumulates per-principal and trips at the limit", async () => {
  const b = createPostgresBudgetTracker(testDatabaseUrl(), { limitUsd: 1, windowMs: 60_000 });
  assert.equal((await b.check(tenant, "U1")).allowed, true);
  await b.record(tenant, "U1", 0.6, 1000);
  assert.equal((await b.check(tenant, "U1", 1000)).allowed, true);
  await b.record(tenant, "U1", 0.6, 1000);
  assert.equal((await b.check(tenant, "U1", 1000)).allowed, false);
  assert.equal((await b.check(tenant, "U2", 1000)).allowed, true);
  assert.equal((await b.check(tenant, "U1", 1000 + 61_000)).allowed, true);
});

test("caps are opt-in: an unconfigured tracker never refuses, a configured one does", async () => {
  const unbounded = createPostgresBudgetTracker(testDatabaseUrl());
  await unbounded.record(tenant, "U1", 1_000_000);
  assert.equal((await unbounded.check(tenant, "U1")).allowed, true, "no configured cap = unlimited (upgrade safety)");
  const capped = createPostgresBudgetTracker(testDatabaseUrl(), { limitUsd: 25 });
  await capped.record(tenant, "U1", 26);
  assert.equal((await capped.check(tenant, "U1")).allowed, false);
  assert.equal(estimateCostUsd(1000) > 0, true);
  assert.equal(estimateCostUsd(1_000_000), DEFAULT_AGENT_INPUT_USD_PER_MTOK);
});

test("the org cap holds across principals", async () => {
  const b = createPostgresBudgetTracker(testDatabaseUrl(), { limitUsd: 100, orgLimitUsd: 1, windowMs: 60_000 });
  await b.record(tenant, "U1", 0.6, 1000);
  await b.record(tenant, "U2", 0.6, 1000);
  assert.equal((await b.check(tenant, "U3", 1000)).allowed, false);
});

test("a principal over budget is refused by the app", async () => {
  const config = testConfig({
    dataDir: mkdtempSync(join(tmpdir(), "ap-bud-")),
    budgetUsdPerWindow: 0.00001,
  });
  const { app } = buildApp(config);
  const dm = (text: string): TurnRequest => ({
    surface: "test",
    actor: { externalId: "U1" },
    conversation: { kind: "dm", threadRef: "dm:U1:t1" },
    text,
  });

  const first = await app.turn(dm("hello"));
  assert.equal(first.status, "ok");
  const second = await app.turn(dm("again"));
  assert.equal(second.status, "refused");
  assert.match(second.reason ?? "", /budget exceeded/);
  const send = await app.turn({ ...dm(""), draftSend: { seq: 1, index: 0, base: "Hi", text: "Hi" } });
  assert.equal(send.reason, "This draft can no longer be changed from here.");
});
