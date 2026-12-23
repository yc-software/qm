import { test } from "node:test";
import assert from "node:assert/strict";
import { handleModelBudgetCap, sharedCredentialFailure } from "../src/core/orchestrator/model-budget.ts";
import { MODEL_BUDGET_TEXT, ProviderTurnError } from "../src/core/turn-error.ts";
import { fallbackFailed } from "../src/agent/turn-fallback.ts";
import type { ModelRoute } from "../src/model/model-route.ts";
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

test("cap hit after the workspace's own key also failed names the provider and why, DMs every admin the fix link, and links to settings in host chat only when its people can sign in there", () =>
  withTenant(TEST_TENANT, async (tenant) => {
    const deliveries = createMemoryDeliveryStore();
    const deps = { admin: fakeAdmin, deliveries, chatWebUrl: URL, ownModelProviders: async () => new Set(["openai"]) };
    const cause = {
      ownKeyFailure: { provider: "openai", code: "account" as const, message: "You exceeded your current quota." },
      supportUrl: "https://example.slack.com/archives/C1",
    };
    const inHostChat = (who: Principal, hostChat = {}) =>
      handleModelBudgetCap(deps, tenant, { kind: "dm" }, who, false, undefined, { ...cause, hostChat });
    const plain = "I've reached the usage limit for your team, so I can't reply right now.";
    assert.equal(await inHostChat(admin1), plain);
    const signIn = { webSignIn: { product: "QM", account: "Partner" } };
    const where =
      "[QM settings](https://qm.example.com/settings) (sign in with your Partner account; it takes about a minute)";
    const head =
      "This workspace has used up the AI budget it includes, so I can't reply right now. To keep going, connect";
    assert.equal(
      await inHostChat(admin1, signIn),
      `${head} your Claude or ChatGPT account in ${where} and choose Share with team so it covers your whole team, or add an organization API key in [Onboarding](https://qm.example.com/settings/onboarding). Then send your message again.`,
    );
    assert.equal(
      await inHostChat(member, signIn),
      `${head} your own Claude or ChatGPT account in ${where}, or ask a workspace owner to share theirs with the team. Then send your message again.`,
    );
    assert.equal(await inHostChat(guest, signIn), plain);
    const dms = await deliveries.claimPending("principal", 60_000);
    assert.equal(dms.length, 3);
    assert.equal(
      dms[0]!.text,
      "This workspace's included model budget is used up, and its OpenAI API key is out of quota or credits. OpenAI said: You exceeded your current quota.\nFix or replace the key: https://qm.example.com/settings/onboarding Questions: https://example.slack.com/archives/C1",
    );
    assert.equal(await inHostChat(member), plain);
    assert.equal(
      await handleModelBudgetCap(deps, tenant, { kind: "dm" }, member, false, undefined, cause),
      "This workspace's included model budget is used up, and its OpenAI API key is out of quota or credits. Pick another model, or check the OpenAI key.",
    );
  }));

test("a rejected shared account is attributed to the founder who shared it, who is notified alongside the admins", () =>
  withTenant(TEST_TENANT, async (tenant) => {
    const deliveries = createMemoryDeliveryStore();
    const statuses = async () => [
      { provider: "anthropic" as const, configured: true, source: "admin" as const, sharedBy: "founder@example.com" },
    ];
    const keyRejected = new ProviderTurnError("invalid x-api-key", { code: "auth", retryable: false, raw: "401" });
    const route = (modelId: string) =>
      ({ modelId, model: { provider: "anthropic" }, keys: {}, billing: "org_key" }) as unknown as ModelRoute;
    const rejected = fallbackFailed(keyRejected, route("claude-opus-5-5"), route("claude-opus-5"), keyRejected);
    const ownKeyFailure = await sharedCredentialFailure({ modelCredentials: { statuses } }, rejected);
    const otherProvider = new ProviderTurnError("bad key", {
      code: "auth",
      retryable: false,
      raw: "",
      provider: "openai",
    });
    assert.equal(await sharedCredentialFailure({ modelCredentials: { statuses } }, otherProvider), undefined);
    for (const unrelated of [
      new Error("sandbox crashed"),
      new ProviderTurnError("overloaded", { code: "transient", retryable: true, raw: "", provider: "anthropic" }),
    ])
      assert.equal(await sharedCredentialFailure({ modelCredentials: { statuses } }, unrelated), undefined);
    const deps = {
      admin: fakeAdmin,
      deliveries,
      chatWebUrl: URL,
      ownModelProviders: async () => new Set(["anthropic"]),
    };
    assert.equal(
      await handleModelBudgetCap(deps, tenant, { kind: "dm" }, member, false, undefined, { ownKeyFailure }),
      "The Anthropic account founder@example.com shared with this workspace was rejected as invalid or revoked. Ask founder@example.com to reconnect it, or connect your own account.",
    );
    const notices = await deliveries.claimPending("principal", 60_000);
    assert.deepEqual(
      notices.map((d) => d.destination.target),
      ["admin1@example.com", "owner1@example.com", "dev1@example.com", "founder@example.com"],
    );
    assert.match(notices[0]!.text, /Reconnect or replace the account: https:\/\/qm\.example\.com\/settings$/);
  }));
