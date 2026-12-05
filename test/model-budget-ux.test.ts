import { test } from "node:test";
import assert from "node:assert/strict";
import { handleModelBudgetCap } from "../src/core/orchestrator/model-budget.ts";
import { MODEL_BUDGET_TEXT } from "../src/core/turn-error.ts";
import { providerTurnError } from "../src/model/provider-error.ts";
import type { AssistantMessage } from "@earendil-works/pi-ai";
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

test("a gateway's daily cap hit in a host app's chat says when it resets and links nowhere", () =>
  withTenant(TEST_TENANT, async (tenant) => {
    const deps = { admin: fakeAdmin, deliveries: createDeliveryStore(), publicWebUrl: URL };
    const body = {
      message: "ExceededBudget: Key over 1d budget. Spend=$1000.0144, Limit=$1000.00",
      type: "budget_exceeded",
    };
    const err = providerTurnError({
      providerError: { status: 422, type: "budget_exceeded", body },
    } as AssistantMessage);
    const reply = await handleModelBudgetCap(deps, tenant, { kind: "dm" }, admin1, false, undefined, err, true);
    assert.match(
      reply,
      /^I've reached today's usage limit for your team, so I can't reply right now\. It resets at midnight UTC/,
    );
    assert.doesNotMatch(reply, /qm\.example\.com|API key|workspace/);
  }));
