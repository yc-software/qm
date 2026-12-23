import { test } from "node:test";
import assert from "node:assert/strict";
import { handleModelBudgetCap } from "../src/core/orchestrator/model-budget.ts";
import { MODEL_BUDGET_TEXT, ProviderTurnError } from "../src/core/turn-error.ts";
import { failedOnRoute, fallbackFailed } from "../src/agent/turn-fallback.ts";
import type { ModelRoute } from "../src/model/model-route.ts";
import type { Surface } from "../src/surfaces/contract.ts";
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
const OVER_BUDGET = new ProviderTurnError("over budget", { code: "model_budget", retryable: false, raw: "" });
const userCreds = {} as NonNullable<Parameters<typeof handleModelBudgetCap>[0]["userModelCredentials"]>;

test("cap hit in DM tailors copy for admin vs member, notifies admins once per day, and shields external audiences", () =>
  withTenant(TEST_TENANT, async (tenant) => {
    const deliveries = createMemoryDeliveryStore();
    const deps = { admin: fakeAdmin, deliveries, chatWebUrl: URL, userModelCredentials: userCreds };

    const adminMsg = (await handleModelBudgetCap(
      deps,
      tenant,
      { kind: "dm" },
      admin1,
      false,
      { ...ADA, app: "persona:p1" },
      { err: OVER_BUDGET },
    ))!;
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

    const memberMsg = (await handleModelBudgetCap(deps, tenant, { kind: "dm" }, member, false, ADA, {
      err: OVER_BUDGET,
    }))!;
    assert.match(memberMsg, /https:\/\/qm\.example\.com\/settings\b/);
    assert.match(memberMsg, /Claude or ChatGPT/);
    const afterMember = await deliveries.claimPending("principal", 60_000);
    assert.deepEqual(
      afterMember.map((d) => [d.destination.target, d.destination.persona, d.destination.account]),
      [["admin1@example.com", undefined, undefined]],
      "owner1 already notified today; admin1 now gets the DM, from the shared bot as itself for a persona with no app",
    );

    const extMsg = (await handleModelBudgetCap(deps, tenant, { kind: "channel" }, guest, true, undefined, {
      err: OVER_BUDGET,
    }))!;
    assert.equal(extMsg, MODEL_BUDGET_TEXT);
    assert.doesNotMatch(extMsg, /qm\.example\.com/);
  }));

test("cap hit after the workspace's own key also failed names the provider and why, DMs every admin the fix link, and links to settings in host chat only when its people can sign in there", () =>
  withTenant(TEST_TENANT, async (tenant) => {
    const deliveries = createMemoryDeliveryStore();
    const deps = {
      admin: fakeAdmin,
      deliveries,
      chatWebUrl: URL,
      ownModelProviders: async () => new Map([["openai", {}]]),
    };
    const cause = {
      err: new ProviderTurnError("over budget", {
        code: "model_budget",
        retryable: false,
        raw: "",
        ownKeyFailure: { provider: "openai", code: "account", message: "You exceeded your current quota." },
      }),
      supportUrl: "https://example.slack.com/archives/C1",
    };
    const host = (webSignIn?: true) =>
      ({
        label: "Partner",
        capabilities: { hostSignIn: true, ...(webSignIn ? { webSignIn } : {}) },
      }) as unknown as Surface;
    const inHostChat = (who: Principal, surface = host()) =>
      handleModelBudgetCap(deps, tenant, { kind: "dm" }, who, false, undefined, { ...cause, surface });
    const plain = "I've reached the usage limit for your team, so I can't reply right now.";
    assert.equal(await inHostChat(admin1), plain);
    const signIn = host(true);
    const where =
      "[QM settings](https://qm.example.com/settings) (sign in with your Partner account; it takes about a minute)";
    const head =
      "This workspace has used up the AI budget it includes, so I can't reply right now. To keep going, connect";
    assert.equal(
      await inHostChat(admin1, signIn),
      `${head} your Claude or ChatGPT account or add an API key in ${where}, with Share with my team checked so it covers your whole team. Then send your message again.`,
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
    const ownModelProviders = async () => new Map([["anthropic", { sharedBy: "founder@example.com" }]]);
    const deps = { admin: fakeAdmin, deliveries, chatWebUrl: URL, ownModelProviders };
    const refusal = (err: unknown, companyAccount = true) =>
      handleModelBudgetCap(deps, tenant, { kind: "dm" }, member, false, undefined, { err, companyAccount });
    const failure = (code: "auth" | "transient", provider: string) =>
      new ProviderTurnError(code, { code, retryable: code === "transient", raw: "", provider });
    for (const unrelated of [
      new Error("sandbox crashed"),
      failure("transient", "anthropic"),
      failure("auth", "anthropic"),
    ])
      assert.equal(await refusal(unrelated), undefined, "an error that did not come from the shared login");
    const keyRejected = new ProviderTurnError("invalid x-api-key", { code: "auth", retryable: false, raw: "401" });
    const route = (provider: string, sharedBy?: string) =>
      ({ modelId: provider, model: { provider }, keys: {}, billing: "org_key", sharedBy }) as unknown as ModelRoute;
    const shared = route("anthropic", "founder@example.com");
    const onFallback = fallbackFailed(failure("transient", "anthropic"), shared, route("openai"), keyRejected);
    assert.deepEqual(
      [onFallback.provider, onFallback.sharedBy],
      ["openai", undefined],
      "a fallback's own rejection is reported against the fallback's provider and credential",
    );
    const gateway = { ...route("anthropic"), billing: "model_gateway" } as ModelRoute;
    const capThenShared = fallbackFailed(OVER_BUDGET, gateway, shared, keyRejected);
    assert.equal(capThenShared.ownKeyFailure?.sharedBy, "founder@example.com", "a cap hit falling back to a share");
    const sharedRejection = fallbackFailed(keyRejected, shared, shared, keyRejected);
    assert.equal(
      failedOnRoute(onFallback, shared).sharedBy,
      undefined,
      "a fallback provider's failure keeps its own blame",
    );
    assert.equal(failedOnRoute(keyRejected, shared).sharedBy, "founder@example.com");
    assert.equal(await refusal(sharedRejection, false), undefined, "personal-account turns are never blamed");
    assert.equal(
      await refusal(sharedRejection),
      "The Anthropic account founder@example.com shared with this workspace was rejected as invalid or revoked. Ask founder@example.com to reconnect it, or connect your own account.",
    );
    const notices = await deliveries.claimPending("principal", 60_000);
    assert.deepEqual(
      notices.map((d) => d.destination.target),
      ["admin1@example.com", "owner1@example.com", "dev1@example.com", "founder@example.com"],
    );
    assert.match(notices[0]!.text, /Reconnect or replace the account: https:\/\/qm\.example\.com\/settings$/);
  }));
