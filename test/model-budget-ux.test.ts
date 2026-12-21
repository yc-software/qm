import { test } from "node:test";
import assert from "node:assert/strict";
import { handleModelBudgetCap } from "../src/core/orchestrator/model-budget.ts";
import { MODEL_BUDGET_TEXT } from "../src/core/turn-error.ts";
import { createMemoryDeliveryStore } from "../src/delivery/delivery-store.ts";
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
    const deliveries = createMemoryDeliveryStore();
    const deps = { admin: fakeAdmin, deliveries, chatWebUrl: URL, userModelCredentials: userCreds };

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

test("cap hit after the workspace's own key also failed names the provider and why, and DMs admins with the fix link", () =>
  withTenant(TEST_TENANT, async (tenant) => {
    const deliveries = createMemoryDeliveryStore();
    const cause = {
      ownKeyFailure: { provider: "openai", code: "account" as const, message: "You exceeded your current quota." },
      supportUrl: "https://example.slack.com/archives/C1",
    };
    const msg = await handleModelBudgetCap(
      { admin: fakeAdmin, deliveries, chatWebUrl: URL, ownModelProviders: async () => new Set(["openai"]) },
      tenant,
      { kind: "dm" },
      member,
      false,
      undefined,
      cause,
    );
    assert.equal(
      msg,
      "This workspace's included model budget is used up, and its OpenAI API key is out of quota or credits. Pick another model, or check the OpenAI key.",
    );
    const dms = await deliveries.claimPending("principal", 60_000);
    assert.equal(dms.length, 3);
    assert.equal(
      dms[0]!.text,
      "This workspace's included model budget is used up, and its OpenAI API key is out of quota or credits. OpenAI said: You exceeded your current quota.\nFix or replace the key: https://qm.example.com/settings/onboarding Questions: https://example.slack.com/archives/C1",
    );
  }));

test("a cap hit in a host app's chat links nowhere, and the admin who hit it still gets the own-key details by DM", () =>
  withTenant(TEST_TENANT, async (tenant) => {
    const deliveries = createMemoryDeliveryStore();
    const deps = {
      admin: fakeAdmin,
      deliveries,
      chatWebUrl: URL,
      userModelCredentials: userCreds,
      ownModelProviders: async () => new Set(["openai"]),
    };
    const cause = {
      hostChat: true,
      ownKeyFailure: { provider: "openai", code: "account" as const, message: "You exceeded your current quota." },
    };
    for (const who of [admin1, member]) {
      const reply = await handleModelBudgetCap(deps, tenant, { kind: "dm" }, who, false, undefined, cause);
      assert.equal(reply, "I've reached the usage limit for your team, so I can't reply right now.");
      const dms = await deliveries.claimPending("principal", 60_000);
      if (who === admin1) assert.match(dms.find((d) => d.destination.target === admin1.id)!.text, /OpenAI said/);
    }
  }));
