import { before, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createPostgresMapFactory } from "../src/persistence/durable-map.ts";
import { sandboxScopeName } from "../src/sandbox/exec-sandbox-base.ts";
import type { ModalClient, ModalSession } from "../src/sandbox/modal-client.ts";
import { createModalSandbox, type StoredModalSandbox } from "../src/sandbox/modal-sandbox.ts";
import { createSpritesSandbox, type StoredSprite } from "../src/sandbox/sprites-sandbox.ts";
import {
  TenantKeyedMap,
  tenantModalClient,
  tenantModalNamePrefix,
  tenantNamePrefix,
  tenantSpritesShape,
  type ModalShape,
} from "../src/sandbox/tenant-sandbox-shape.ts";
import { bindBootTenant } from "../src/tenants/boot.ts";
import { withTenant, withoutTenant } from "../src/tenants/context.ts";
import { loadTenantSettings } from "../src/tenants/settings.ts";
import { scopeId } from "../src/types.ts";
import { installFakeSprites, FAKE_SPRITES_TOKEN } from "./support/fake-sprites.ts";
import { testAdvisoryLock, createTestMapTables } from "./support/test-database.ts";
import { describeTwoTenants } from "./support/two-tenants.ts";

const scope = scopeId("personal", "shared@example.com");
const moved = {
  spritesToken: "moved-company-sprites-token",
  spritesNamePrefix: "qm-moved-sandbox",
  modalAppName: "qm-moved",
  modalEnvironment: "qm-moved",
  modalNamePrefix: "qm-moved",
};

before(() => bindBootTenant(async () => undefined));

describeTwoTenants("per-tenant sandbox shape", (db) => {
  before(async () => {
    const [a, b] = db.tenants;
    await db.owner.q("UPDATE tenants SET settings = $2::jsonb WHERE id = $1", [a, JSON.stringify(moved)]);
    await withTenant(a, () => loadTenantSettings(db.app));
    await withTenant(b, () => loadTenantSettings(db.app));
  });

  test("sandbox work without a bound tenant is refused once tenancy has booted", async () => {
    await assert.rejects(tenantSpritesShape({ token: "t", namePrefix: "qm" }), /needs a bound tenant/);
    await assert.rejects(tenantModalNamePrefix("qm"), /needs a bound tenant/);
  });

  test("a tenant whose settings were never loaded is refused instead of using the deployment shape", async () => {
    await assert.rejects(
      withTenant(randomUUID(), () => tenantSpritesShape({ token: "t", namePrefix: "qm" })),
      /tenant settings are not loaded/,
    );
  });

  test("the same scope reaches a different sprite per tenant, each with its own credential", async () => {
    const [a, b] = db.tenants;
    const fake = installFakeSprites();
    await createTestMapTables(db.ownerDatabaseUrl, { sprites_shape_init: [] });
    try {
      const sandbox = createSpritesSandbox({
        initializationStore: createPostgresMapFactory(db.ownerDatabaseUrl).map<StoredSprite>("sprites_shape_init"),
        advisoryLock: testAdvisoryLock(),
        token: FAKE_SPRITES_TOKEN,
        namePrefix: "qmt",
        baseUrl: fake.baseUrl,
      });
      const ha = await withTenant(a, () => sandbox.provision(scope));
      const hb = await withTenant(b, () => sandbox.provision(scope));
      assert.equal(ha.id, sandboxScopeName("qm-moved-sandbox", scope));
      assert.equal(hb.id, sandboxScopeName(tenantNamePrefix("qmt", b), scope));
      assert.notEqual(ha.id, hb.id);
      assert.equal((await withTenant(a, () => sandbox.run(ha, "echo a"))).stdout.trim(), "a");
      assert.equal((await withTenant(b, () => sandbox.run(hb, "echo b"))).stdout.trim(), "b");
      const ac = new AbortController();
      const execsBefore = fake.calls.filter((c) => c.path === `/v1/sprites/${ha.id}/exec`).length;
      const aborted = withTenant(a, () => sandbox.run(ha, "sleep 5", { signal: ac.signal }));
      await new Promise((r) => setTimeout(r, 100));
      withoutTenant(() => ac.abort());
      await aborted;
      assert.ok(fake.calls.filter((c) => c.path === `/v1/sprites/${ha.id}/exec`).length >= execsBefore + 2);
      const tokensFor = (name: string) =>
        new Set(fake.calls.filter((c) => c.path.includes(`/sprites/${name}`) && c.token).map((c) => c.token));
      assert.deepEqual(tokensFor(ha.id), new Set([moved.spritesToken]));
      assert.deepEqual(tokensFor(hb.id), new Set([FAKE_SPRITES_TOKEN]));
      await db.owner.q("UPDATE tenants SET settings = $2::jsonb WHERE id = $1", [
        b,
        JSON.stringify({ spritesToken: "second-tenant-token", spritesNamePrefix: moved.spritesNamePrefix }),
      ]);
      await withTenant(b, () => loadTenantSettings(db.app));
      const sa = await withTenant(a, () => sandbox.provision(scope, { scratch: { key: "k" } }));
      const sb = await withTenant(b, () => sandbox.provision(scope, { scratch: { key: "k" } }));
      assert.equal(sa.id, sb.id);
      assert.equal(sb.coldStart, true);
      const sb2 = await withTenant(b, () => sandbox.provision(scope, { scratch: { key: "k" } }));
      assert.equal(sb2.coldStart, false);
      await withTenant(b, () => sandbox.teardown(sb2));
      await withTenant(b, () => sandbox.teardown(sb));
      await withTenant(a, () => sandbox.teardown(sa));
      const rotScope = scopeId("personal", "rotate@example.com");
      let releaseCreate!: () => void;
      const createGate = new Promise<void>((r) => (releaseCreate = r));
      let hitCreate!: () => void;
      const createStarted = new Promise<void>((r) => (hitCreate = r));
      const prevFetch = globalThis.fetch;
      globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
        const u = String(input instanceof Request ? input.url : input);
        const auth = new Headers(init?.headers).get("authorization");
        if (init?.method === "POST" && u.endsWith("/v1/sprites") && auth === `Bearer ${moved.spritesToken}`) {
          hitCreate();
          await createGate;
        }
        return prevFetch(input, init);
      }) as typeof fetch;
      try {
        const p1 = withTenant(a, () => sandbox.provision(rotScope));
        await createStarted;
        await db.owner.q("UPDATE tenants SET settings = $2::jsonb WHERE id = $1", [
          a,
          JSON.stringify({ ...moved, spritesToken: "rotated-sprites-token" }),
        ]);
        await withTenant(a, () => loadTenantSettings(db.app));
        const p2 = withTenant(a, () => sandbox.provision(rotScope));
        releaseCreate();
        const [h1, h2] = await Promise.all([p1, p2]);
        assert.ok(
          fake.calls.some(
            (c) => c.method === "GET" && c.path === `/v1/sprites/${h2.id}` && c.token === "rotated-sprites-token",
          ),
        );
        const oldScratch = await withTenant(a, () => sandbox.provision(rotScope, { scratch: { key: "rot" } }));
        const spreadScratch = { ...oldScratch, backend: "sprites", scopeId: rotScope };
        await db.owner.q("UPDATE tenants SET settings = $2::jsonb WHERE id = $1", [a, JSON.stringify(moved)]);
        await withTenant(a, () => loadTenantSettings(db.app));
        const newScratch = await withTenant(a, () => sandbox.provision(rotScope, { scratch: { key: "rot" } }));
        assert.equal(newScratch.coldStart, true);
        await withTenant(a, () => sandbox.teardown(spreadScratch));
        assert.ok(
          fake.calls.some(
            (c) =>
              c.method === "DELETE" && c.path === `/v1/sprites/${oldScratch.id}` && c.token === "rotated-sprites-token",
          ),
        );
        await withTenant(a, () => sandbox.teardown(newScratch));
        await withTenant(a, () => sandbox.teardown(h1));
      } finally {
        globalThis.fetch = prevFetch;
        await db.owner.q("UPDATE tenants SET settings = $2::jsonb WHERE id = $1", [a, JSON.stringify(moved)]);
        await withTenant(a, () => loadTenantSettings(db.app));
      }
    } finally {
      await db.owner.q("UPDATE tenants SET settings = '{}'::jsonb WHERE id = $1", [b]);
      await withTenant(b, () => loadTenantSettings(db.app));
      fake.cleanup();
    }
  });

  test("Modal lookups use the tenant's own app, environment and name prefix, and aborts keep tenant context", async () => {
    const [a, b] = db.tenants;
    const base: ModalShape = { appName: "qm-shared", environment: "shared" };
    const made: ModalShape[] = [];
    const looked: Array<{ shape: ModalShape; name: string }> = [];
    let releaseRun!: () => void;
    const runGate = new Promise<void>((r) => (releaseRun = r));
    let startedRun!: () => void;
    const runEntered = new Promise<void>((r) => (startedRun = r));
    const commands: Array<{ shape: ModalShape; cmd: string }> = [];
    const client = tenantModalClient(base, (shape): ModalClient => {
      made.push(shape);
      const makeSession = (id: string): ModalSession => ({
        sandboxId: id,
        runCommand: async (cmd) => {
          commands.push({ shape, cmd });
          if (cmd.includes("sleep 5")) {
            startedRun();
            await runGate;
          }
          if (cmd.includes("kill -KILL")) releaseRun();
          return { stdout: "", stderr: "", exitCode: 0 };
        },
        readFileBytes: async () => null,
        writeFileBytes: async () => {},
        snapshotHome: async () => ({ imageId: "im-1", expiresAtMs: Date.now() + 60_000 }),
        restoreHome: async () => {},
        terminate: async () => {},
      });
      return {
        create: async () => makeSession(`sb-${shape.appName}`),
        fromId: async (id) => makeSession(id),
        fromName: async (name) => (looked.push({ shape, name }), null),
        terminate: async () => {},
      };
    });
    await withTenant(a, () => client.fromName("x"));
    await withTenant(b, () => client.fromName("y"));
    assert.deepEqual(looked, [
      { shape: { appName: "qm-moved", environment: "qm-moved" }, name: "x" },
      { shape: base, name: "y" },
    ]);
    assert.equal(made.length, 2);
    assert.equal(await withTenant(a, () => tenantModalNamePrefix("qm-shared", client.baseShape)), "qm-moved");
    assert.equal(await withTenant(a, () => tenantModalNamePrefix("qm-shared")), tenantNamePrefix("qm-shared", a));
    assert.equal(
      await withTenant(b, () => tenantModalNamePrefix("qm-shared", client.baseShape)),
      tenantNamePrefix("qm-shared", b),
    );
    await createTestMapTables(db.ownerDatabaseUrl, { modal_shape_store: [] });
    const modal = createModalSandbox({
      client,
      namePrefix: "qm-shared",
      store: createPostgresMapFactory(db.ownerDatabaseUrl).map<StoredModalSandbox>("modal_shape_store"),
      advisoryLock: testAdvisoryLock(),
    });
    const ha = await withTenant(a, () => modal.provision(scope));
    const ac = new AbortController();
    const aborted = withTenant(a, () => modal.run(ha, "sleep 5", { signal: ac.signal }));
    await runEntered;
    withoutTenant(() => ac.abort());
    await aborted;
    assert.ok(commands.some((c) => c.shape.appName === "qm-moved" && c.cmd.includes("kill -KILL")));
  });

  test("a Modal scratch box opened before a name prefix change is still retired by its own release", async () => {
    const [a] = db.tenants;
    const terminated: string[] = [];
    let created = 0;
    const client = tenantModalClient({ appName: "qm-shared", environment: "shared" }, (): ModalClient => {
      const makeSession = (id: string): ModalSession => ({
        sandboxId: id,
        runCommand: async () => ({ stdout: "", stderr: "", exitCode: 0 }),
        readFileBytes: async () => null,
        writeFileBytes: async () => {},
        snapshotHome: async () => ({ imageId: "im-1", expiresAtMs: Date.now() + 60_000 }),
        restoreHome: async () => {},
        terminate: async () => void terminated.push(id),
      });
      return {
        create: async () => makeSession(`sb-${++created}`),
        fromId: async (id) => makeSession(id),
        fromName: async () => null,
        terminate: async () => {},
      };
    });
    await createTestMapTables(db.ownerDatabaseUrl, { modal_rename_store: [] });
    const modal = createModalSandbox({
      client,
      namePrefix: "qm-shared",
      store: createPostgresMapFactory(db.ownerDatabaseUrl).map<StoredModalSandbox>("modal_rename_store"),
      advisoryLock: testAdvisoryLock(),
    });
    try {
      const before = await withTenant(a, () => modal.provision(scope, { scratch: { key: "rename" } }));
      await db.owner.q("UPDATE tenants SET settings = $2::jsonb WHERE id = $1", [
        a,
        JSON.stringify({ ...moved, modalNamePrefix: "qm-renamed" }),
      ]);
      await withTenant(a, () => loadTenantSettings(db.app));
      const after = await withTenant(a, () => modal.provision(scope, { scratch: { key: "rename" } }));
      assert.notEqual(after.id, before.id);
      assert.equal(after.coldStart, true);
      await withTenant(a, () => modal.teardown(before));
      await withTenant(a, () => modal.teardown(after));
      assert.deepEqual(terminated.sort(), ["sb-1", "sb-2"]);
    } finally {
      await db.owner.q("UPDATE tenants SET settings = $2::jsonb WHERE id = $1", [a, JSON.stringify(moved)]);
      await withTenant(a, () => loadTenantSettings(db.app));
    }
  });

  test("in-process Modal sessions stay per tenant even when two tenants keep the same old sandbox name", async () => {
    const [a, b] = db.tenants;
    const sessions = new TenantKeyedMap<string>();
    withTenant(a, () => sessions.set("qm-personal-shared-abc123", "session-a"));
    assert.equal(
      withTenant(b, () => sessions.get("qm-personal-shared-abc123")),
      undefined,
    );
    withTenant(b, () => sessions.set("qm-personal-shared-abc123", "session-b"));
    assert.equal(
      withTenant(a, () => sessions.get("qm-personal-shared-abc123")),
      "session-a",
    );
    assert.deepEqual([...sessions.values()].sort(), ["session-a", "session-b"]);
  });

  test("a Modal name prefix without a distinct app or environment still gets the tenant hash", async () => {
    const [, b] = db.tenants;
    const base: ModalShape = { appName: "qm-shared", environment: "shared" };
    const apply = async (settings: object) => {
      await db.owner.q("UPDATE tenants SET settings = $2::jsonb WHERE id = $1", [b, JSON.stringify(settings)]);
      await withTenant(b, () => loadTenantSettings(db.app));
    };
    for (const settings of [
      { modalNamePrefix: "qm-moved", spritesToken: "shared-tok", spritesNamePrefix: "qm-moved-sandbox" },
      { modalAppName: "qm-shared", modalNamePrefix: "qm-moved" },
      { modalEnvironment: "shared", modalNamePrefix: "qm-moved" },
      { modalAppName: "qm-shared", modalEnvironment: "shared", modalNamePrefix: "qm-moved" },
    ]) {
      await apply(settings);
      assert.equal(
        await withTenant(b, () => tenantModalNamePrefix("qm-shared", base)),
        tenantNamePrefix("qm-shared", b),
      );
    }
    await apply({ modalEnvironment: "dedicated-env", modalNamePrefix: "qm-moved" });
    assert.equal(await withTenant(b, () => tenantModalNamePrefix("qm-shared", base)), "qm-moved");
    assert.equal(
      await withTenant(b, () => tenantModalNamePrefix("qm-shared", { appName: "qm-shared" })),
      tenantNamePrefix("qm-shared", b),
    );
    await apply({ modalAppName: "qm-other", modalNamePrefix: "qm-moved" });
    assert.equal(await withTenant(b, () => tenantModalNamePrefix("qm-shared", { appName: "qm-shared" })), "qm-moved");
    await apply({ spritesToken: "shared-tok", spritesNamePrefix: "qm-moved-sandbox" });
    assert.equal(
      (await withTenant(b, () => tenantSpritesShape({ token: "shared-tok", namePrefix: "qm" }))).namePrefix,
      tenantNamePrefix("qm", b),
    );
  });
});
