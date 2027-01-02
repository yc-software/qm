import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  createPostgresEnvironmentStore,
  resolveEnvironmentId,
  type EnvironmentStore,
} from "../src/environments/environment-store.ts";
import { sandboxScopeName } from "../src/sandbox/exec-sandbox-base.ts";
import { scopeId } from "../src/types.ts";
import { testDatabaseUrl } from "./support/test-database.ts";

describe("environments (the computer a conversation points at)", () => {
  let t = 1_000;
  const now = (): number => ++t;
  const store = (): EnvironmentStore => createPostgresEnvironmentStore(testDatabaseUrl(), { now });

  it("an unattached scope resolves to its own default environment (id == scopeId)", async () => {
    const s = store();
    const scope = scopeId("channel", "C-eng");
    assert.equal(await resolveEnvironmentId(s, scope), scope);
  });

  it("resolveEnvironmentId is the identity when no store is wired (zero-migration default)", async () => {
    const scope = scopeId("personal", "U1");
    assert.equal(await resolveEnvironmentId(undefined, scope), scope);
  });

  it("the default environment's machine/volume names are exactly today's scope-keyed names", async () => {
    const scope = scopeId("channel", "C-eng");
    const envId = await resolveEnvironmentId(store(), scope);
    assert.equal(sandboxScopeName("qm", envId), sandboxScopeName("qm", scope));
  });

  it("an attachment redirects the machine + backup key to the environment id", async () => {
    const s = store();
    const scope = scopeId("channel", "C-eng");
    const owner = scopeId("personal", "U-owner");
    await s.create({ id: owner, name: "prod", ownerActorId: "U-owner" });
    await s.attach(scope, owner, "U-owner");

    const resolved = await resolveEnvironmentId(s, scope);
    assert.equal(resolved, owner, "the attached scope provisions through the environment id");
    assert.equal(sandboxScopeName("qm", resolved), sandboxScopeName("qm", owner));
    assert.notEqual(sandboxScopeName("qm", resolved), sandboxScopeName("qm", scope));
  });

  it("two scopes attached to one environment resolve to the SAME id (advisory lock keys on it)", async () => {
    const s = store();
    const env = scopeId("personal", "U-owner");
    await s.create({ id: env, name: "prod", ownerActorId: "U-owner" });
    const a = scopeId("channel", "C-a");
    const b = scopeId("channel", "C-b");
    await s.attach(a, env, "U-owner");
    await s.attach(b, env, "U-owner");

    const ra = await resolveEnvironmentId(s, a);
    const rb = await resolveEnvironmentId(s, b);
    assert.equal(ra, rb);
    assert.equal(sandboxScopeName("qm", ra), sandboxScopeName("qm", rb));
  });

  it("create is idempotent on id (re-naming the same default env returns the first record)", async () => {
    const s = store();
    const id = scopeId("channel", "C-eng");
    const first = await s.create({ id, name: "prod", ownerActorId: "U1" });
    const second = await s.create({ id, name: "staging", ownerActorId: "U2" });
    assert.equal(second.name, "prod", "the original name + owner stand");
    assert.equal(second.ownerActorId, "U1");
    assert.equal(first.createdAt, second.createdAt);
  });

  it("attachmentsFor lists every scope pointing at an environment", async () => {
    const s = store();
    const env = scopeId("personal", "U-owner");
    await s.create({ id: env, name: "prod", ownerActorId: "U-owner" });
    await s.attach(scopeId("channel", "C-a"), env, "U-owner");
    await s.attach(scopeId("channel", "C-b"), env, "U-owner");
    const attached = (await s.attachmentsFor(env)).map((a) => a.scopeId).sort();
    assert.deepEqual(attached, [scopeId("channel", "C-a"), scopeId("channel", "C-b")].sort());
  });

  it("attachmentsOf reads several environments at once and list narrows to one name", async () => {
    const s = store();
    const prod = scopeId("personal", "U-prod");
    const staging = scopeId("personal", "U-staging");
    await s.create({ id: prod, name: "prod", ownerActorId: "U-prod" });
    await s.create({ id: staging, name: "staging", ownerActorId: "U-staging" });
    await s.attach(scopeId("channel", "C-a"), prod, "U-prod");
    await s.attach(scopeId("channel", "C-b"), staging, "U-staging");
    const attached = (await s.attachmentsOf([prod, staging])).map((a) => `${a.environmentId}>${a.scopeId}`).sort();
    assert.deepEqual(
      attached,
      [`${prod}>${scopeId("channel", "C-a")}`, `${staging}>${scopeId("channel", "C-b")}`].sort(),
    );
    assert.deepEqual(
      (await s.list("staging")).map((e) => e.id),
      [staging],
    );
    assert.deepEqual(await s.list("missing"), []);
  });
});
