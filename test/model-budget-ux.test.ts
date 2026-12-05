import { test } from "node:test";
import assert from "node:assert/strict";
import { handleModelBudgetCap } from "../src/core/orchestrator/model-budget.ts";
import { MODEL_BUDGET_TEXT } from "../src/core/turn-error.ts";
import { gatewayDailyBudgetReset } from "../src/model/gateway-budget.ts";
import { createDeliveryStore } from "../src/delivery/delivery-store.ts";
import type { AdminGrant, AdminService } from "../src/admin/admin-service.ts";
import { withTenant } from "../src/tenants/context.ts";
import { TEST_TENANT } from "./support/test-tenant.ts";
import { scopeId, type Principal } from "../src/types.ts";

const URL = "https://qm.example.com";
const admin1: Principal = { id: "admin1@example.com", type: "internal" };
const member: Principal = { id: "member@example.com", type: "internal" };
const guest: Principal = { id: "guest@other.com", type: "guest" };
const ADA = { id: "p1", name: "Ada" };
const grants: AdminGrant[] = [
  { principalId: "admin1@example.com", role: "org_admin", scopeId: scopeId("org", "acme") },
  { principalId: "owner1@example.com", role: "owner", scopeId: scopeId("org", "acme") },
  { principalId: "dev1@example.com", role: "developer", scopeId: scopeId("org", "acme") },
];
const fakeAdmin = {
  listGrants: async () => grants,
} as Pick<AdminService, "listGrants"> as AdminService;
const userCreds = {} as NonNullable<Parameters<typeof handleModelBudgetCap>[0]["userModelCredentials"]>;

test("cap hit in DM tailors copy for admin vs member, notifies admins once per day, and shields external audiences", () =>
  withTenant(TEST_TENANT, async (tenant) => {
    const deliveries = createDeliveryStore();
    const deps = { admin: fakeAdmin, deliveries, publicWebUrl: URL, userModelCredentials: userCreds };

    const adminMsg = await handleModelBudgetCap(deps, tenant, { kind: "dm" }, admin1, false, {
      ...ADA,
      app: "persona:p1",
    });
    assert.match(adminMsg, /https:\/\/qm\.example\.com\/settings\/onboarding/);
    const afterAdmin = await deliveries.claimPending("principal", 60_000);
    assert.deepEqual(
      afterAdmin.map((d) => [d.destination.target, d.destination.persona, d.destination.account]),
      [
        ["owner1@example.com", undefined, { id: "persona:p1" }],
        ["dev1@example.com", undefined, { id: "persona:p1" }],
      ],
      "a persona with its own app sends the notice through that app, under the app's own name",
    );

    const memberMsg = await handleModelBudgetCap(deps, tenant, { kind: "dm" }, member, false, ADA);
    assert.match(memberMsg, /https:\/\/qm\.example\.com\/settings\b/);
    assert.match(memberMsg, /Claude or ChatGPT/);
    const afterMember = await deliveries.claimPending("principal", 60_000);
    assert.deepEqual(
      afterMember.map((d) => [d.destination.target, d.destination.persona, d.destination.account]),
      [["admin1@example.com", undefined, undefined]],
      "owner1 already notified today; admin1 now gets the DM, from the shared bot as itself for a persona with no app",
    );

    const extMsg = await handleModelBudgetCap(deps, tenant, { kind: "channel" }, guest, true, undefined);
    assert.equal(extMsg, MODEL_BUDGET_TEXT);
    assert.doesNotMatch(extMsg, /qm\.example\.com/);
  }));

test("a daily gateway cap in a host app's chat says when it resets and links nowhere", () =>
  withTenant(TEST_TENANT, async (tenant) => {
    const resetAt = new Date(Date.now() + 3 * 3_600_000).toISOString();
    const info = {
      budget_limits: [{ reset_at: resetAt, max_budget: 1e-6, budget_duration: "1d" }],
      budget_limits_usage: { "1d": { current_spend: 0.0001 } },
    };
    const gateway = { url: "https://gw.example.com/v1", apiKey: "k", apiKeyHeader: "authorization", models: {} };
    const fetcher = (async () => Response.json({ info })) as typeof fetch;
    const deps = { admin: fakeAdmin, deliveries: createDeliveryStore(), publicWebUrl: URL };
    const daily = { ...deps, gatewayDailyBudgetReset: () => gatewayDailyBudgetReset(gateway, fetcher) };
    const reply = await handleModelBudgetCap(daily, tenant, { kind: "dm" }, admin1, false, undefined, true);
    assert.equal(
      reply,
      "I've reached today's usage limit for your team, so I can't reply right now. It resets in about 3 hours.",
    );
    const unknown = await handleModelBudgetCap(deps, tenant, { kind: "dm" }, admin1, false, undefined, true);
    assert.equal(unknown, "I've reached the usage limit for your team, so I can't reply right now.");
  }));
