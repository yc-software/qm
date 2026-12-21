import { test } from "node:test";
import assert from "node:assert/strict";
import { audienceEgressFloor } from "../src/resolution/audience-floor.ts";
import { egressDecision } from "../src/resolution/egress-policy.ts";
import { scopeId, type Principal } from "../src/types.ts";
import { testConfigStore } from "./support/test-database.ts";

const ORG = scopeId("org", "default-org");
const alice: Principal = { id: "U1", type: "internal" };
const bob: Principal = { id: "U2", type: "internal" };
const carol: Principal = { id: "U3", type: "internal" };
const [p1, p2, p3] = [scopeId("personal", "U1"), scopeId("personal", "U2"), scopeId("personal", "U3")];

test("audienceEgressFloor fails closed for an empty audience while keeping org/context denies", async () => {
  const config = testConfigStore("default-org");
  await config.setEgress(ORG, {
    allowedHosts: ["api.example.com"],
    deniedHosts: ["org-bad.test"],
    denyPrivateNetworks: true,
  });
  const floor = audienceEgressFloor([], config, ORG);
  assert.deepEqual(floor, {
    allowedHosts: [],
    deniedHosts: ["org-bad.test"],
    denyAll: true,
    denyPrivateNetworks: true,
  });
  for (const h of ["api.example.com", "anything.test"]) assert.equal(egressDecision(h, floor).allow, false);
});

test("audienceEgressFloor combines single-principal scopes and narrows multi-principal reaches", async () => {
  const config = testConfigStore("default-org");
  await config.setEgress(ORG, { allowedHosts: ["org-host.test"], deniedHosts: ["org-bad.test"] });
  await config.setEgress(p1, { allowedHosts: ["a.test"], deniedHosts: ["a-bad.test"], denyPrivateNetworks: true });
  await config.setEgress(p2, { allowedHosts: ["b.test"], deniedHosts: ["b-bad.test"] });
  const solo = audienceEgressFloor([alice], config, ORG);
  assert.deepEqual([...solo.allowedHosts].sort(), ["a.test", "org-host.test"]);
  assert.deepEqual([...(solo.deniedHosts ?? [])].sort(), ["a-bad.test", "org-bad.test"]);
  assert.equal(solo.denyPrivateNetworks, true);
  const shared = audienceEgressFloor([alice, bob], config, ORG);
  assert.deepEqual(shared.allowedHosts, ["org-host.test"]);
  assert.deepEqual([...(shared.deniedHosts ?? [])].sort(), ["a-bad.test", "b-bad.test", "org-bad.test"]);
  assert.equal(shared.denyPrivateNetworks, true);
});

test("audienceEgressFloor preserves restrictions across unrestricted, wildcard, and disjoint audiences", async () => {
  const config = testConfigStore("default-org");
  const restricted = { allowedHosts: ["api.internal.example"], deniedHosts: ["a.bad"], denyPrivateNetworks: true };
  await config.setEgress(p1, restricted);
  for (const aud of [
    [alice, bob],
    [bob, alice],
  ]) {
    const floor = audienceEgressFloor(aud, config, ORG);
    assert.deepEqual(floor.allowedHosts, ["api.internal.example"]);
    assert.equal(egressDecision("example.com", floor).allow, false);
    assert.equal(floor.denyPrivateNetworks, true);
  }
  await config.setEgress(p1, { allowedHosts: ["*.github.com"], deniedHosts: [] });
  await config.setEgress(p2, { allowedHosts: ["api.github.com"], deniedHosts: [] });
  assert.deepEqual(audienceEgressFloor([alice, bob], config, ORG).allowedHosts, ["api.github.com"]);
  assert.deepEqual(audienceEgressFloor([bob, alice], config, ORG).allowedHosts, ["api.github.com"]);
  await config.setEgress(p1, restricted);
  await config.setEgress(p2, { allowedHosts: ["github.com"], deniedHosts: ["b.bad"] });
  const disjoint = audienceEgressFloor([alice, bob, carol], config, ORG);
  assert.equal(disjoint.denyAll, true);
  assert.deepEqual(disjoint.allowedHosts, []);
  assert.deepEqual([...(disjoint.deniedHosts ?? [])].sort(), ["a.bad", "b.bad"]);
  assert.equal(disjoint.denyPrivateNetworks, true);
  await config.setEgress(p3, { allowedHosts: [], deniedHosts: ["c.bad"], denyPrivateNetworks: true });
  const disjointWithLaterDenies = audienceEgressFloor([alice, bob, carol], config, ORG);
  assert.equal(disjointWithLaterDenies.denyAll, true);
  assert.deepEqual([...(disjointWithLaterDenies.deniedHosts ?? [])].sort(), ["a.bad", "b.bad", "c.bad"]);
  for (const h of ["api.internal.example", "github.com", "example.com"])
    assert.equal(egressDecision(h, disjointWithLaterDenies).allow, false, h);
});
