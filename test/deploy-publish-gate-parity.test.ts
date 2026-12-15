import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, mock } from "node:test";
import pg from "pg";
import assert from "node:assert/strict";
import { createDeployStore } from "../src/deploy/deploy-store.ts";
import { createDeployService } from "../src/deploy/deploy-service.ts";
import { createAclStore, type AclStore } from "../src/acl/acl-store.ts";
import { type DirectoryStore } from "../src/directory/directory-store.ts";
import { createIdentityService } from "../src/identity/identity-service.ts";
import { createCanReadScope, createCanWriteAnyScope } from "../src/resolution/scope-membership.ts";
import { scopeId } from "../src/types.ts";
import { singleProcessDeps } from "./support/single-process.ts";
import { createPostgresDirectoryStore } from "../src/directory/postgres-directory-store.ts";
import { testDatabaseUrl, testDeployBackings, testMap } from "./support/test-database.ts";
import { createPostgresGrantStore } from "../src/acl/postgres-grant-store.ts";
import { testTenant as tenant } from "./support/test-tenant.ts";

const CH = "CBUILT";
const CH_OTHER = "CSHARED";

async function service(opts: { withResolver: boolean } = { withResolver: true }) {
  const deployStore = createDeployStore(
    testDeployBackings({ git: { repoRoot: mkdtempSync(join(tmpdir(), "parity-repo-")) } }),
  );
  const acl: AclStore = createAclStore(createPostgresGrantStore(testDatabaseUrl()));
  const directory: DirectoryStore = createPostgresDirectoryStore(testDatabaseUrl());
  const identity = createIdentityService(testMap(), { externalMembers: testMap() });
  await directory.replaceChannels(
    [
      { channelId: CH, name: "built", isPrivate: true },
      { channelId: CH_OTHER, name: "shared", isPrivate: true },
    ],
    [
      { channelId: CH, principalId: "U1" },
      { channelId: CH, principalId: "U2" },
      { channelId: CH_OTHER, principalId: "U2" },
      { channelId: CH_OTHER, principalId: "U3" },
    ],
  );
  const deploy = createDeployService({
    ...singleProcessDeps(),
    deployStore,
    provider: {
      profile: { managedScaleToZero: false },
      apply: async () => ({ host: "127.0.0.1", port: 19996 }),
      destroy: async () => {},
    },
    auditLog: { record() {}, events: async () => [], tail: async () => [] },
    acl,
    deployDir: mkdtempSync(join(tmpdir(), "parity-deploy-")),
    ...(opts.withResolver
      ? {
          canReadScope: createCanReadScope({ directory, identity }),
          canWriteAnyScope: createCanWriteAnyScope({ directory, identity }),
        }
      : {}),
  });
  return { deploy, deployStore, acl, directory };
}

async function setup(opts?: { withResolver: boolean }) {
  const { deploy, acl, directory } = await service(opts);
  const d = await deploy.deployOrUpdate({
    ownerScopeId: scopeId("personal", "U1"),
    createdBy: "U1",
    entrypoint: "node server.js",
    files: [{ path: "server.js", data: "console.log('v1')" }],
    name: "channel-app",
    createdInScope: scopeId("channel", CH),
  });
  return { deploy, acl, d, directory };
}

test("guarded rename uses constant Postgres queries for repeated and distinct write grants", async (t) => {
  const { deploy, deployStore, acl } = await service();
  const ownerScopeId = scopeId("personal", "U1");
  const queries = t.mock.method(pg.Client.prototype, "query");
  const rename = async (name: string, channels: string[]) => {
    const { id } = await deployStore.create({
      ownerScopeId,
      createdBy: "U1",
      name,
      entrypoint: "x",
      snapshotDir: "/snap",
    });
    for (const channel of channels)
      await acl.grant(tenant, {
        ownerScopeId,
        ref: `deployment:${id}`,
        granteeScopeId: scopeId("channel", channel),
        permission: "write",
        grantedBy: "U1",
      });
    const input = {
      ownerScopeId: scopeId("personal", "U3"),
      createdBy: "U3",
      renameFrom: name,
      name: `${name}-next`,
      expected: { id, version: 1 },
    };
    await assert.rejects(deploy.deployOrUpdate({ ...input, expected: { id, version: 2 } }), /changed/);
    queries.mock.resetCalls();
    assert.equal((await deploy.deployOrUpdate(input)).name, input.name);
    return queries.mock.callCount();
  };
  const small = await rename("small", [CH, CH_OTHER]);
  assert.ok(small > 0);
  assert.equal(await rename("distinct", [CH, "C2", "C3", "C4", CH_OTHER]), small);
  assert.equal(await rename("repeat", [CH, CH, CH_OTHER, CH_OTHER]), small);
});

test("canManage: a channel-creation member may manage from a DM/other context", async () => {
  const { deploy, d } = await setup();
  const renamed = await deploy.deployOrUpdate({
    ownerScopeId: scopeId("personal", "U2"),
    createdBy: "U2",
    renameFrom: d.name ?? d.id,
    name: "renamed-from-dm",
    expected: { id: d.id, version: 1 },
    createdInScope: scopeId("personal", "U2"),
  });
  assert.equal(renamed.name, "renamed-from-dm");
});

test("canManage: a member of a shared-into channel still cannot manage from any context", async () => {
  const { deploy, acl, d } = await setup();
  await acl.grant(tenant, {
    ownerScopeId: scopeId("personal", "U1"),
    ref: `deployment:${d.id}`,
    granteeScopeId: scopeId("channel", CH_OTHER),
    permission: "read",
    grantedBy: "U1",
  });
  await assert.rejects(
    deploy.deployOrUpdate({
      ownerScopeId: scopeId("personal", "U3"),
      createdBy: "U3",
      renameFrom: d.name ?? d.id,
      name: "renamed-by-outsider",
      createdInScope: scopeId("personal", "U3"),
    }),
    /not authorized to manage/i,
  );
});

test("canManage: without the resolver, a channel member from a DM context is denied (fallback)", async () => {
  const { deploy, d } = await setup({ withResolver: false });
  await assert.rejects(
    deploy.deployOrUpdate({
      ownerScopeId: scopeId("personal", "U2"),
      createdBy: "U2",
      renameFrom: d.name ?? d.id,
      name: "should-fail",
      createdInScope: scopeId("personal", "U2"),
    }),
    /not authorized to manage/i,
  );
});

test("canManage: the creator may still manage from a DM context", async () => {
  const { deploy, d } = await setup();
  const renamed = await deploy.deployOrUpdate({
    ownerScopeId: scopeId("personal", "U1"),
    createdBy: "U1",
    renameFrom: d.name ?? d.id,
    name: "renamed-by-creator-dm",
    expected: { id: d.id, version: 1 },
    createdInScope: scopeId("personal", "U1"),
  });
  assert.equal(renamed.name, "renamed-by-creator-dm");
});

test("new channel apps grant read access only to authenticated current channel members", async () => {
  const { deploy, d, directory } = await setup();
  assert.equal(d.ownerScopeId, scopeId("personal", "U1"));
  assert.notEqual(d.public, true);
  assert.deepEqual(await deploy.appGrantees(d.id), [{ scope: scopeId("channel", CH), permission: "read" }]);
  assert.equal((await deploy.reachApp(d.id, "U2")).status, "ok");
  assert.equal((await deploy.reachApp(d.id, "U3")).status, "denied");
  assert.equal((await deploy.reachApp(d.id, "")).status, "denied");
  await directory.replaceChannels(
    [{ channelId: CH, name: "built", isPrivate: true }],
    [{ channelId: CH, principalId: "U1" }],
  );
  assert.equal((await deploy.reachApp(d.id, "U2")).status, "denied");
});

test("direct app creation also grants channel read access", async () => {
  const { deploy } = await setup();
  const d = await deploy.deploy({
    ownerScopeId: scopeId("personal", "U1"),
    createdBy: "U1",
    entrypoint: "x",
    files: [],
    createdInScope: scopeId("channel", CH),
  });
  assert.deepEqual(await deploy.appGrantees(d.id), [{ scope: scopeId("channel", CH), permission: "read" }]);
  assert.equal((await deploy.reachApp(d.id, "U2")).status, "ok");
});

test("DM apps stay private when republished or renamed in a channel", async () => {
  const { deploy } = await setup();
  const input = {
    ownerScopeId: scopeId("personal", "U1"),
    createdBy: "U1",
    entrypoint: "x",
    files: [],
    name: "dm-app",
  };
  const d = await deploy.deployOrUpdate({ ...input, createdInScope: scopeId("personal", "U1") });
  assert.deepEqual(await deploy.appGrantees(d.id), []);
  assert.equal((await deploy.reachApp(d.id, "U2")).status, "denied");
  await deploy.deployOrUpdate({ ...input, expected: { id: d.id, version: 1 }, createdInScope: scopeId("channel", CH) });
  await deploy.deployOrUpdate({
    ...input,
    expected: { id: d.id, version: 2 },
    name: "renamed-dm-app",
    renameFrom: "dm-app",
    createdInScope: scopeId("channel", CH_OTHER),
  });
  assert.deepEqual(await deploy.appGrantees(d.id), []);
  assert.equal((await deploy.reachApp(d.id, "U2")).status, "denied");
});

test("republishing channel apps neither widens their audience nor restores revoked grants", async () => {
  const { deploy, acl, d } = await setup();
  const input = { ownerScopeId: d.ownerScopeId, createdBy: "U1", name: d.name!, entrypoint: "x", files: [] };
  await deploy.deployOrUpdate({
    ...input,
    expected: { id: d.id, version: 1 },
    createdInScope: scopeId("channel", CH_OTHER),
  });
  assert.deepEqual(await deploy.appGrantees(d.id), [{ scope: scopeId("channel", CH), permission: "read" }]);
  assert.equal((await deploy.reachApp(d.id, "U3")).status, "denied");
  await acl.revoke(tenant, d.ownerScopeId, `deployment:${d.id}`, scopeId("channel", CH), "U1");
  await deploy.deployOrUpdate({ ...input, expected: { id: d.id, version: 2 }, createdInScope: scopeId("channel", CH) });
  assert.deepEqual(await deploy.appGrantees(d.id), []);
  assert.equal((await deploy.reachApp(d.id, "U2")).status, "denied");
});

test("public-channel defaults follow existing channel visibility without anonymous access", async () => {
  const { deploy, d, directory } = await setup();
  await directory.replaceChannels(
    [{ channelId: CH, name: "built", isPrivate: false }],
    [{ channelId: CH, principalId: "U1" }],
  );
  assert.equal((await deploy.reachApp(d.id, "U3")).status, "ok");
  assert.equal((await deploy.reachApp(d.id, "")).status, "denied");
  assert.notEqual((await deploy.getApp(d.id))?.public, true);
});

test("failed default grant leaves the app name free for a complete retry", async () => {
  const { deploy, acl } = await setup();
  const input = {
    ownerScopeId: scopeId("personal", "U1"),
    createdBy: "U1",
    name: "retry-app",
    entrypoint: "x",
    files: [],
    createdInScope: scopeId("channel", CH),
  };
  const failure = new Error("grant storage unavailable");
  const grant = mock.method(acl, "grant", async () => {
    throw failure;
  });
  await assert.rejects(deploy.deployOrUpdate(input), (error) => error === failure);
  assert.equal(await deploy.getApp(input.name), null);
  grant.mock.restore();
  const d = await deploy.deployOrUpdate(input);
  assert.deepEqual(await deploy.appGrantees(d.id), [{ scope: scopeId("channel", CH), permission: "read" }]);
  assert.equal((await deploy.reachApp(d.id, "U2")).status, "ok");
});
