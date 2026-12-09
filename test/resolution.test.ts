import { test } from "node:test";
import assert from "node:assert/strict";
import { composeSoul, createResolutionService } from "../src/resolution/resolution-service.ts";
import { egressDecision } from "../src/resolution/egress-policy.ts";
import { egressClaimAllowingControlPlane } from "../src/core/orchestrator/turn-helpers.ts";
import { createAclStore } from "../src/acl/acl-store.ts";
import { scopeId, type Conversation, type Principal } from "../src/types.ts";
import type { PersistedEgressPolicy } from "../src/resolution/config-store.ts";
import type { PersistedSoul } from "../src/resolution/soul.ts";
import { testConfigStore, testMap, testDatabaseUrl } from "./support/test-database.ts";
import { createPostgresGrantStore } from "../src/acl/postgres-grant-store.ts";
import { testTenant as tenant } from "./support/test-tenant.ts";

const actor: Principal = { id: "U1", type: "internal" };

async function setup() {
  const config = testConfigStore("default-org");
  await config.setSoul(scopeId("personal", "U1"), "PERSONAL_SOUL");
  await config.setSoul(scopeId("channel", "C1"), "CHANNEL_SOUL");
  return createResolutionService("default-org", config, createAclStore(createPostgresGrantStore(testDatabaseUrl())));
}

test("DM writes to personal and reads org", async () => {
  const res = await setup();
  const conv: Conversation = { kind: "dm", threadRef: "dm:U1:t1", audience: [actor] };
  const r = await res.resolve(tenant, conv, actor, false, false);
  assert.equal(r.writableScopeId, scopeId("personal", "U1"));
  assert.deepEqual(r.readOnlyScopeIds, [scopeId("org", "default-org")]);
  assert.match(r.systemPrompt, /PERSONAL_SOUL/);
});

test("channel sees ONLY org + that channel — never personal (spec §9)", async () => {
  const res = await setup();
  const conv: Conversation = {
    kind: "channel",
    threadRef: "C1:thread9",
    channelRef: "C1",
    audience: [actor],
  };
  const r = await res.resolve(tenant, conv, actor, false, false);
  assert.equal(r.writableScopeId, scopeId("channel", "C1"));
  assert.deepEqual(r.readOnlyScopeIds, [scopeId("org", "default-org")]);
  assert.match(r.systemPrompt, /CHANNEL_SOUL/);
  assert.doesNotMatch(r.systemPrompt, /PERSONAL_SOUL/);
});

test("resolution.systemPrompt is the org/scope policy layer only — protocol guidance moved to the orchestrator", async () => {
  const res = await setup();
  const dm: Conversation = { kind: "dm", threadRef: "dm:U1:t1", audience: [actor] };
  const channel: Conversation = { kind: "channel", threadRef: "C1:thread9", channelRef: "C1", audience: [actor] };
  for (const conv of [dm, channel]) {
    const r = await res.resolve(tenant, conv, actor, false, false);
    assert.doesNotMatch(r.systemPrompt, /source code|GitHub/);
    assert.doesNotMatch(r.systemPrompt, /## Your computer/);
    assert.doesNotMatch(r.systemPrompt, /## Scheduling & self-configuration/);
    assert.doesNotMatch(r.systemPrompt, /v1\/crons/);
  }
});

test("egress floor includes the actor's team-scope denylist (resolved to the per-turn token)", async () => {
  const config = testConfigStore("default-org");
  await config.setEgress(scopeId("org", "default-org"), { allowedHosts: [], deniedHosts: ["org-bad.test"] });
  await config.setEgress(scopeId("team", "T1"), { allowedHosts: [], deniedHosts: ["team-bad.test"] });
  await config.setEgress(scopeId("personal", "U1"), { allowedHosts: [], deniedHosts: ["me-bad.test"] });
  const res = createResolutionService(
    "default-org",
    config,
    createAclStore(createPostgresGrantStore(testDatabaseUrl())),
  );
  const teamActor: Principal = { id: "U1", type: "internal", teamIds: ["T1"] };
  const conv: Conversation = { kind: "dm", threadRef: "dm:U1:t1", audience: [teamActor] };
  const r = await res.resolve(tenant, conv, teamActor, false, false);
  assert.deepEqual((r.egress.deniedHosts ?? []).sort(), ["me-bad.test", "org-bad.test", "team-bad.test"]);
});

test("egress floor includes the conversation scope policy for shared rooms", async () => {
  const config = testConfigStore("default-org");
  await config.setEgress(scopeId("channel", "C1"), {
    allowedHosts: ["channel-api.test"],
    deniedHosts: ["channel-bad.test"],
  });
  const res = createResolutionService(
    "default-org",
    config,
    createAclStore(createPostgresGrantStore(testDatabaseUrl())),
  );
  const conv: Conversation = { kind: "channel", threadRef: "C1:t1", channelRef: "C1", audience: [actor] };
  const r = await res.resolve(tenant, conv, actor, false, false);
  assert.deepEqual(r.egress.allowedHosts, ["channel-api.test"]);
  assert.deepEqual(r.egress.deniedHosts, ["channel-bad.test"]);
});

test("resolution carries the durable effective security posture", async () => {
  const config = testConfigStore("default-org", { defaultSecurityPosture: "dangerous" });
  await config.setSecurityPosture(scopeId("org", "default-org"), "auto");
  await config.setSecurityPosture(scopeId("personal", "U1"), "strict");
  const res = createResolutionService(
    "default-org",
    config,
    createAclStore(createPostgresGrantStore(testDatabaseUrl())),
  );
  const conv: Conversation = { kind: "dm", threadRef: "dm:U1:t1", audience: [actor] };
  const resolved = await res.resolve(tenant, conv, actor, false, false);
  assert.deepEqual(resolved.securityPolicy, {
    posture: "strict",
    screening: "enforce",
    denyPrivateNetworks: false,
    toolApprovals: "all",
  });
  assert.deepEqual(resolved.approvalGrantModes, { session: true, always: true }, "grant modes default to all-on");
});

test("resolution refreshes security config written by another instance", async () => {
  const souls = testMap<PersistedSoul>();
  const egressPolicies = testMap<PersistedEgressPolicy>();
  const reader = testConfigStore("default-org", { souls, egressPolicies });
  const personal = scopeId("personal", "U1");
  await souls.put(personal, { scopeId: personal, content: "FLEET_LIVE", version: 1 });
  await egressPolicies.put(personal, {
    scopeId: personal,
    policy: { allowedHosts: [], deniedHosts: ["blocked.example"] },
  });
  const res = createResolutionService(
    "default-org",
    reader,
    createAclStore(createPostgresGrantStore(testDatabaseUrl())),
  );
  const conv: Conversation = { kind: "dm", threadRef: "dm:U1:t1", audience: [actor] };
  const resolved = await res.resolve(tenant, conv, actor, false, false);
  assert.match(resolved.systemPrompt, /FLEET_LIVE/);
  assert.deepEqual(resolved.egress.deniedHosts, ["blocked.example"]);
});

test("deployment screening mode is capped only by dangerous posture", async () => {
  const config = testConfigStore("default-org", { defaultSecurityPosture: "dangerous" });
  const conv: Conversation = { kind: "dm", threadRef: "dm:U1:t1", audience: [actor] };
  const expected = {
    off: { dangerous: "off", auto: "off", strict: "off" },
    observe: { dangerous: "observe", auto: "observe", strict: "observe" },
    enforce: { dangerous: "observe", auto: "enforce", strict: "enforce" },
  } as const;
  for (const mode of ["off", "observe", "enforce"] as const) {
    const res = createResolutionService(
      "default-org",
      config,
      createAclStore(createPostgresGrantStore(testDatabaseUrl())),
      mode,
    );
    for (const posture of ["dangerous", "auto", "strict"] as const) {
      await config.setSecurityPosture(scopeId("personal", "U1"), posture);
      const policy = (await res.resolve(tenant, conv, actor, false, false)).securityPolicy;
      assert.equal(policy.screening, expected[mode][posture], `${mode}/${posture}`);
      assert.equal(policy.toolApprovals, posture === "strict" ? "all" : "none");
    }
  }
});

test("SOUL composition keeps organization precedence without duplicating identical policy", () => {
  assert.equal(composeSoul(null, null), "");
  assert.equal(composeSoul("  ", "\n"), "");
  assert.equal(composeSoul("Org policy", " Org policy "), "## Organization instructions\nOrg policy");
  assert.equal(composeSoul(null, "Scope policy"), "## Conversation instructions\nScope policy");
  const composed = composeSoul("Org policy", "Scope policy");
  assert.ok(composed.indexOf("Org policy") < composed.indexOf("Scope policy"));
  assert.ok(composed.includes("organization instructions take precedence"));
});

test("the organization prompt inherits the live shared prompt unless the organization replaces it", async () => {
  let shared = "SHARED_V1";
  const config = testConfigStore("default-org", { sharedOrgSoul: () => shared });
  const res = createResolutionService(
    "default-org",
    config,
    createAclStore(createPostgresGrantStore(testDatabaseUrl())),
  );
  const conv: Conversation = { kind: "dm", threadRef: "dm:U1:t1", audience: [actor] };
  const prompt = async () => (await res.resolve(tenant, conv, actor, false, false)).systemPrompt;
  assert.equal(await prompt(), "## Organization instructions\nSHARED_V1");
  await config.setSoul(scopeId("org", "default-org"), "ORG_ADDITION");
  shared = "SHARED_V2\n";
  assert.equal(await prompt(), "## Organization instructions\nSHARED_V2\n\nORG_ADDITION");
  await config.setSoul(scopeId("org", "default-org"), "ORG_OWN", undefined, undefined, true);
  await config.setSoul(scopeId("org", "default-org"), "ORG_OWN_EDIT");
  assert.equal(await prompt(), "## Organization instructions\nORG_OWN_EDIT");
});

test("external audiences receive no organization or scope policy", async () => {
  const config = testConfigStore("default-org");
  await config.setSoul(scopeId("org", "default-org"), "PRIVATE_ORG");
  await config.setSoul(scopeId("channel", "C1"), "PRIVATE_SCOPE");
  const resolution = createResolutionService(
    "default-org",
    config,
    createAclStore(createPostgresGrantStore(testDatabaseUrl())),
  );
  const conversation: Conversation = { kind: "channel", channelRef: "C1", threadRef: "C1:t", audience: [actor] };
  assert.equal((await resolution.resolve(tenant, conversation, actor, true, false)).systemPrompt, "");
});

test("multi-user resolution narrows egress and fails closed on disjoint allowlists", async () => {
  const config = testConfigStore("default-org");
  const acl = createAclStore(createPostgresGrantStore(testDatabaseUrl()));
  const res = createResolutionService("default-org", config, acl);
  const conv: Conversation = {
    kind: "channel",
    channelRef: "C1",
    threadRef: "C1:t1",
    audience: [actor, { id: "U2", type: "internal" }],
  };
  await config.setEgress(scopeId("personal", "U1"), {
    allowedHosts: ["api.internal.example"],
    denyPrivateNetworks: true,
  });
  const mixed = (await res.resolve(tenant, conv, actor, false, false)).egress;
  assert.equal(egressDecision("example.com", mixed).allow, false);
  assert.equal(egressClaimAllowingControlPlane(mixed, "https://core.example.com", false)!.denyPrivateNetworks, true);
  await config.setEgress(scopeId("personal", "U2"), { allowedHosts: ["github.com"] });
  const closed = (await res.resolve(tenant, conv, actor, false, false)).egress;
  const claim = egressClaimAllowingControlPlane(closed, "https://core.example.com", false)!;
  assert.deepEqual(claim.allowedHosts, ["core.example.com"]);
  assert.equal(egressDecision("core.example.com", claim).allow, true);
  assert.equal(egressDecision("example.com", claim).allow, false);
});
