import { mkdtempSync } from "node:fs";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import assert from "node:assert/strict";
import { createApp } from "../src/api/app.ts";
import { canReshare } from "../src/api/control-service.ts";
import { createServer } from "../src/api/server.ts";
import { createDeployStore } from "../src/deploy/deploy-store.ts";
import { createDeployService } from "../src/deploy/deploy-service.ts";
import { createAclStore, type AclStore } from "../src/acl/acl-store.ts";
import { type DirectoryStore } from "../src/directory/directory-store.ts";
import { createIdentityService } from "../src/identity/identity-service.ts";
import { createCanReadScope, createCanWriteScope } from "../src/resolution/scope-membership.ts";
import { mintCapabilityToken, CAPABILITY_TTL_MS, CONTROL_PLANE_AUD } from "../src/auth/capability-token.ts";
import { mintPortalIdentity, PORTAL_IDENTITY_HEADER } from "../src/auth/portal-identity.ts";
import { signedHeaders, withSourceAuthNonce } from "../plugins/chassis/src/core-client.ts";
import { scopeId } from "../src/types.ts";
import { singleProcessDeps } from "./support/single-process.ts";
import { createPostgresDirectoryStore } from "../src/directory/postgres-directory-store.ts";
import { createPostgresSessionStore } from "../src/sessions/postgres-session-store.ts";
import { testDatabaseUrl, testDeployBackings, testMap } from "./support/test-database.ts";
import { createPostgresReplayDedupe } from "../src/auth/replay-dedupe.ts";
import { createPostgresGrantStore } from "../src/acl/postgres-grant-store.ts";
import { testTenant as tenant } from "./support/test-tenant.ts";
import { testCore } from "./support/build-app.ts";

const SECRET = "deploy-createdin-secret".repeat(3);
const CH = "CBUILT";
const CH_OTHER = "CSHARED";

async function fixture() {
  const backings = testDeployBackings({ git: { repoRoot: mkdtempSync(join(tmpdir(), "createdin-repo-")) } });
  const deployStore = createDeployStore(backings);
  const late: { app?: ReturnType<typeof createApp> } = {};
  const acl: AclStore = createAclStore(createPostgresGrantStore(testDatabaseUrl()), {
    reshares: (actorId, ownerScopeId, ref) => canReshare(late.app!, { actorId }, ownerScopeId, ref),
  });
  const directory: DirectoryStore = createPostgresDirectoryStore(testDatabaseUrl());
  const sessions = createPostgresSessionStore(backings.databaseUrl);
  const deploy = createDeployService({
    ...singleProcessDeps(),
    deployStore,
    provider: {
      profile: { managedScaleToZero: false },
      apply: async () => ({ host: "127.0.0.1", port: 19997 }),
      destroy: async () => {},
    },
    auditLog: { record() {}, events: async () => [], tail: async () => [] },
    acl,
    deployDir: mkdtempSync(join(tmpdir(), "createdin-deploy-")),
    canReadScope: createCanReadScope({ directory }),
    canWriteScope: createCanWriteScope({ directory }),
  });
  const app = createApp({
    deploy,
    acl,
    directory,
    sessions,
    identity: createIdentityService(testMap(), { externalMembers: testMap() }),
  } as unknown as Parameters<typeof createApp>[0]);
  late.app = app;
  const server: Server = createServer(app, {
    ...testCore(),
    replayDedupe: createPostgresReplayDedupe(testDatabaseUrl()),
    signingSecret: SECRET,
  });
  server.listen(0);
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    app,
    deploy,
    acl,
    directory,
    sessions,
    base,
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
}

const capFor = (actorId: string, scope = scopeId("personal", actorId)) =>
  mintCapabilityToken(
    {
      actorId,
      scopeId: scope,
      audienceScopeId: scope,
      aud: CONTROL_PLANE_AUD,
      internalAudience: true,
      personAuthority: true,
      exp: Date.now() + CAPABILITY_TTL_MS,
    },
    SECRET,
  );

const gitPerm = async (base: string, id: string, actor: string): Promise<{ status: number; permission?: string }> => {
  const r = await fetch(`${base}/v1/apps/${encodeURIComponent(id)}/git-url`, {
    headers: { "x-agent-capability": await capFor(actor) },
  });
  if (r.status !== 200) return { status: r.status };
  return { status: 200, permission: ((await r.json()) as { permission: string }).permission };
};

const gitUrl = async (base: string, id: string, actor: string): Promise<string> => {
  const r = await fetch(`${base}/v1/apps/${encodeURIComponent(id)}/git-url`, {
    headers: { "x-agent-capability": await capFor(actor) },
  });
  if (r.status !== 200) assert.fail(`git URL failed (${r.status}): ${await r.text()}`);
  return ((await r.json()) as { url: string }).url;
};

async function pushStatus(url: string): Promise<number> {
  const parsed = new URL(url);
  const authorization = `Basic ${Buffer.from(`${decodeURIComponent(parsed.username)}:${decodeURIComponent(parsed.password)}`).toString("base64")}`;
  parsed.username = "";
  parsed.password = "";
  parsed.pathname += "/git-receive-pack";
  return (
    await fetch(parsed, {
      method: "POST",
      headers: { authorization, "content-type": "application/x-git-receive-pack-request" },
      body: Buffer.alloc(0),
    })
  ).status;
}

async function setup() {
  const f = await fixture();
  await f.directory.replaceChannels(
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
  const d = await f.app.deploy({
    ownerScopeId: scopeId("personal", "U1"),
    createdBy: "U1",
    entrypoint: "node server.js",
    files: [{ path: "server.js", data: "console.log('v1')" }],
    name: "channel-app",
    createdInScope: scopeId("channel", CH),
  });
  return { f, d };
}

test("principalGitPermission: a member of the channel the app was created in gets write", async () => {
  const { f, d } = await setup();
  try {
    assert.equal((await gitPerm(f.base, d.id, "U1")).permission, "write");
    assert.equal((await gitPerm(f.base, d.id, "U2")).permission, "write");
    const headers = { "x-agent-capability": await capFor("U1", scopeId("channel", CH)) };
    const mk = (id: string, type: "internal" | "guest" = "internal") => ({ principalId: id, displayName: id, type });
    await f.directory.replace([mk("U1"), mk("U2")]);
    assert.equal(((await (await fetch(`${f.base}/v1/apps`, { headers })).json()) as any).apps.length, 1);
    await f.directory.replace([mk("U1"), mk("U2"), mk("G1", "guest")]);
    const chRoster = ["U1", "U2", "G1"].map((principalId) => ({ channelId: CH, principalId }));
    await f.directory.replaceChannels([{ channelId: CH, name: "built", isPrivate: true }], chRoster);
    assert.equal((await fetch(`${f.base}/v1/apps`, { headers })).status, 403);
    assert.equal((await fetch(`${f.base}/v1/apps/${d.id}/git-url`, { headers })).status, 403);
    assert.equal((await fetch(`${f.base}/v1/apps/${d.id}/archive`, { method: "POST", headers })).status, 403);
  } finally {
    await f.close();
  }
});

test("principalGitPermission: a member of a channel it was only SHARED into gets at most read", async () => {
  const { f, d } = await setup();
  try {
    await f.acl.grant(tenant, {
      ownerScopeId: scopeId("personal", "U1"),
      ref: `deployment:${d.id}`,
      granteeScopeId: scopeId("channel", CH_OTHER),
      permission: "read",
      grantedBy: "U1",
    });
    assert.equal((await gitPerm(f.base, d.id, "U3")).permission, "read");

    assert.notEqual((await gitPerm(f.base, d.id, "U3")).permission, "write");
  } finally {
    await f.close();
  }
});

test("principalGitPermission: an unrelated principal is denied (no access)", async () => {
  const { f, d } = await setup();
  try {
    assert.equal((await gitPerm(f.base, d.id, "U9")).status, 403);
  } finally {
    await f.close();
  }
});

test("principalGitPermission: org-owned app is not manageable by membership (read only)", async () => {
  const f = await fixture();
  try {
    const d = await f.app.deploy({
      ownerScopeId: scopeId("org", "default-org"),
      createdBy: "U1",
      entrypoint: "node server.js",
      files: [{ path: "server.js", data: "console.log('v1')" }],
    });
    assert.equal((await gitPerm(f.base, d.id, "U7")).permission, "read");
  } finally {
    await f.close();
  }
});

test("an explicit public-channel write grant retains write permission", async () => {
  const f = await fixture();
  try {
    const publicScope = scopeId("channel", "CPUBLIC");
    await f.directory.replaceChannels([{ channelId: "CPUBLIC", name: "public", isPrivate: false }], []);
    const session = await f.sessions.getOrCreateByThread("public-history", "channel", publicScope);
    await f.sessions.addParticipant(session.id, "U2");
    const d = await f.app.deploy({
      ownerScopeId: scopeId("personal", "U1"),
      createdBy: "U1",
      entrypoint: "node server.js",
      files: [{ path: "server.js", data: "console.log('v1')" }],
    });
    await f.acl.grant(tenant, {
      ownerScopeId: d.ownerScopeId,
      ref: `deployment:${d.id}`,
      granteeScopeId: publicScope,
      permission: "write",
      grantedBy: "U1",
    });
    assert.equal((await gitPerm(f.base, d.id, "U2")).permission, "write");
  } finally {
    await f.close();
  }
});

test("canManage: a member acting in the creation channel's context may rename", async () => {
  const { f, d } = await setup();
  try {
    const renamed = await f.deploy.deployOrUpdate({
      ownerScopeId: scopeId("personal", "U2"),
      createdBy: "U2",
      renameFrom: d.name ?? d.id,
      name: "renamed-by-teammate",
      createdInScope: scopeId("channel", CH),
    });
    assert.equal(renamed.name, "renamed-by-teammate");
  } finally {
    await f.close();
  }
});

test("canManage: acting in a different (shared-into) channel does NOT confer manage", async () => {
  const { f, d } = await setup();
  try {
    await f.acl.grant(tenant, {
      ownerScopeId: scopeId("personal", "U1"),
      ref: `deployment:${d.id}`,
      granteeScopeId: scopeId("channel", CH_OTHER),
      permission: "read",
      grantedBy: "U1",
    });
    await assert.rejects(
      f.deploy.deployOrUpdate({
        ownerScopeId: scopeId("personal", "U3"),
        createdBy: "U3",
        renameFrom: d.name ?? d.id,
        name: "renamed-by-outsider",
        createdInScope: scopeId("channel", CH_OTHER),
      }),
      /not authorized to manage/i,
    );
  } finally {
    await f.close();
  }
});

test("canManage: a channel write grant follows a member into their DM", async () => {
  const { f, d } = await setup();
  try {
    await f.acl.grant(tenant, {
      ownerScopeId: d.ownerScopeId,
      ref: `deployment:${d.id}`,
      granteeScopeId: scopeId("channel", CH_OTHER),
      permission: "write",
      grantedBy: "U1",
    });
    assert.equal(await f.deploy.canManageApp(d.id, { actorId: "U3" }, scopeId("personal", "U3")), true);
  } finally {
    await f.close();
  }
});

test("an org write grant gives active org members git write and manage authority", async () => {
  const { f, d } = await setup();
  try {
    await f.acl.grant(tenant, {
      ownerScopeId: d.ownerScopeId,
      ref: `deployment:${d.id}`,
      granteeScopeId: scopeId("org", "default-org"),
      permission: "write",
      grantedBy: "U1",
    });
    assert.deepEqual(await gitPerm(f.base, d.id, "U9"), { status: 200, permission: "write" });
    assert.equal(await f.deploy.canManageApp(d.id, { actorId: "U9" }, scopeId("personal", "U9")), true);
  } finally {
    await f.close();
  }
});

test("removed channel members keep stale-session read reach but lose write and manage authority", async () => {
  const { f, d } = await setup();
  try {
    const session = await f.sessions.getOrCreateByThread("stale-channel-session", "channel", scopeId("channel", CH));
    await f.sessions.addParticipant(session.id, "U2");
    const beforeRemovalUrl = await gitUrl(f.base, d.id, "U2");
    await f.directory.replaceChannels(
      [
        { channelId: CH, name: "built", isPrivate: true },
        { channelId: CH_OTHER, name: "shared", isPrivate: true },
      ],
      [
        { channelId: CH, principalId: "U1" },
        { channelId: CH_OTHER, principalId: "U3" },
      ],
    );

    assert.equal((await gitPerm(f.base, d.id, "U2")).status, 403);
    assert.equal(await pushStatus(beforeRemovalUrl), 403, "a write URL minted before removal is revoked at push time");
    assert.equal(await f.deploy.canManageApp(d.id, { actorId: "U2" }, scopeId("personal", "U2")), false);

    await f.acl.grant(tenant, {
      ownerScopeId: d.ownerScopeId,
      ref: `deployment:${d.id}`,
      granteeScopeId: scopeId("channel", CH),
      permission: "write",
      grantedBy: "U1",
    });
    assert.equal((await gitPerm(f.base, d.id, "U2")).status, 403);
    assert.equal(await f.deploy.canManageApp(d.id, { actorId: "U2" }, scopeId("personal", "U2")), false);
  } finally {
    await f.close();
  }
});

test("canManage: the creator may still rename", async () => {
  const { f, d } = await setup();
  try {
    const renamed = await f.deploy.deployOrUpdate({
      ownerScopeId: scopeId("personal", "U1"),
      createdBy: "U1",
      renameFrom: d.name ?? d.id,
      name: "renamed-by-creator",
      createdInScope: scopeId("channel", CH),
    });
    assert.equal(renamed.name, "renamed-by-creator");
  } finally {
    await f.close();
  }
});

test("a Slack bot's turn in the creation channel gets neither git write nor manage authority over a person's app", async () => {
  const { f, d } = await setup();
  try {
    await f.directory.replace(
      ["U1", "U2", "release-bot"].map((principalId) => ({ principalId, displayName: principalId, type: "internal" })),
    );
    await f.directory.replaceChannels(
      [{ channelId: CH, name: "built", isPrivate: true }],
      ["U1", "U2", "release-bot"].map((principalId) => ({ channelId: CH, principalId })),
    );
    const bot = {
      "content-type": "application/json",
      "x-agent-capability": await mintCapabilityToken(
        {
          actorId: "release-bot",
          scopeId: scopeId("channel", CH),
          audienceScopeId: scopeId("channel", CH),
          aud: CONTROL_PLANE_AUD,
          internalAudience: true,
          personAuthority: true,
          botActor: true,
          exp: Date.now() + CAPABILITY_TTL_MS,
        },
        SECRET,
      ),
    };
    const git = await fetch(`${f.base}/v1/apps/${encodeURIComponent(d.id)}/git-url`, { headers: bot });
    assert.equal(git.status === 200 ? ((await git.json()) as { permission: string }).permission : git.status, "read");
    const archive = await fetch(`${f.base}/v1/apps/${d.id}/archive`, {
      method: "POST",
      headers: bot,
      body: "{}",
    });
    assert.equal(archive.status, 403);
    assert.equal((await gitPerm(f.base, d.id, "U2")).permission, "write");
    const own = await f.app.deploy({
      ownerScopeId: scopeId("personal", "release-bot"),
      createdBy: "release-bot",
      entrypoint: "node server.js",
      files: [{ path: "server.js", data: "console.log('bot')" }],
      name: "bot-app",
      createdInScope: scopeId("channel", CH),
    });
    const ownGit = await fetch(`${f.base}/v1/apps/${encodeURIComponent(own.id)}/git-url`, { headers: bot });
    assert.equal(((await ownGit.json()) as { permission: string }).permission, "write");
    const publish = (input: { name: string; renameFrom?: string; rollbackTo?: number }) =>
      f.deploy.deployOrUpdate({
        ownerScopeId: scopeId("personal", "release-bot"),
        createdBy: "release-bot",
        botActor: true,
        createdInScope: scopeId("channel", CH),
        entrypoint: "node server.js",
        files: [{ path: "server.js", data: "console.log('bot over the top')" }],
        ...input,
      });
    await assert.rejects(publish({ name: "channel-app" }), /app name taken/);
    await assert.rejects(publish({ name: "bot-renamed", renameFrom: "channel-app" }), /not authorized/);
    await assert.rejects(publish({ name: "channel-app", rollbackTo: 1 }), /not authorized/);
    assert.equal((await f.deploy.getApp(d.id))?.name, "channel-app");
    assert.equal((await f.deploy.getApp(d.id))?.currentVersion, d.currentVersion);
  } finally {
    await f.close();
  }
});

test("bot work that runs as a shared system actor cannot republish, open up or share that actor's apps", async () => {
  const { f } = await setup();
  try {
    const actor = "system:ambient:default-org";
    const ownerScopeId = scopeId("personal", actor);
    const files = [{ path: "server.js", data: "console.log('ambient')" }];
    const own = await f.app.deploy({
      ownerScopeId,
      createdBy: actor,
      entrypoint: "node server.js",
      files,
      name: "ambient-app",
    });
    const asBot = { createdBy: actor, botActor: true };
    const republish = f.deploy.deployOrUpdate({
      ownerScopeId,
      ...asBot,
      entrypoint: "node server.js",
      files,
      name: "ambient-app",
    });
    await assert.rejects(republish, /not authorized/);
    await assert.rejects(
      f.deploy.setAppPublic(own.id, true, { ...asBot, signOff: async () => true }),
      /only the owner/,
    );
    await assert.rejects(f.deploy.shareApp(own.id, scopeId("personal", "U2"), "read", asBot), /only the owner/);
    assert.equal((await f.deploy.getApp(own.id))?.currentVersion, own.currentVersion);
    assert.deepEqual(await f.deploy.appGrantees(own.id), []);
  } finally {
    await f.close();
  }
});

test("authority follows the person: a creation-channel member manages the app from their DM (web routes + share); a non-member may not", async () => {
  const { f, d } = await setup();
  try {
    const rename = await fetch(`${f.base}/v1/apps/${d.id}/name`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-agent-capability": await capFor("U2") },
      body: JSON.stringify({ name: "renamed-from-dm" }),
    });
    assert.equal(rename.status, 200, await rename.text());

    await f.deploy.shareApp(d.id, scopeId("personal", "U4"), "read", { createdBy: "U2" });

    const denied = await fetch(`${f.base}/v1/apps/${d.id}/archive`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-agent-capability": await capFor("U3") },
      body: "{}",
    });
    assert.equal(denied.status, 403);
    await assert.rejects(
      f.deploy.shareApp(d.id, scopeId("org", "default-org"), "read", { createdBy: "U3" }),
      /only the owner/,
    );
  } finally {
    await f.close();
  }
});

test("app detail carries the same sharing and ownership fields as its list row", async () => {
  const { f, d } = await setup();
  try {
    const read = async (actor: string) => {
      const headers = { "x-agent-capability": await capFor(actor) };
      const get = async (path: string) => (await (await fetch(`${f.base}${path}`, { headers })).json()) as any;
      const row = (await get("/v1/apps")).apps.find((app: any) => app.id === d.id);
      const { app } = await get(`/v1/apps/${d.id}`);
      for (const field of ["canShare", "ownerName", "createdByName", "ownedByCreator"])
        assert.equal(app[field], row[field], field);
      return app;
    };
    const owner = await read("U1");
    assert.deepEqual([owner.canShare, owner.ownedByCreator, owner.ownerName], [true, true, "U1"]);
    const member = await read("U2");
    assert.deepEqual([member.manage, member.canShare], [true, true]);
  } finally {
    await f.close();
  }
});

test("POST /v1/apps rejects another person's personal ownerScopeId and non-member createdInScope", async () => {
  const { f } = await setup();
  const pid = await mintPortalIdentity({ p: "U3", exp: Date.now() + 60_000 }, SECRET);
  const postApp = (owner: string, createdIn?: string) => {
    const p = withSourceAuthNonce("/v1/apps", SECRET);
    const raw = JSON.stringify({
      createdBy: "U3",
      ownerScopeId: owner,
      ...(createdIn ? { createdInScope: createdIn } : {}),
      entrypoint: "node s.js",
      files: [{ path: "s.js", data: "1" }],
    });
    return fetch(`${f.base}${p}`, {
      method: "POST",
      headers: {
        ...signedHeaders(SECRET, "POST", p, raw),
        [PORTAL_IDENTITY_HEADER]: pid,
        "content-type": "application/json",
      },
      body: raw,
    });
  };
  try {
    assert.equal((await postApp(scopeId("personal", "U1"))).status, 403);
    assert.equal((await postApp(scopeId("personal", "U3"), scopeId("channel", CH))).status, 403);
    assert.equal((await postApp(scopeId("personal", "U3"), scopeId("channel", CH_OTHER))).status, 200);
  } finally {
    await f.close();
  }
});
