import { execFile } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { createServer as createHttpServer, request as httpRequest, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { test } from "node:test";
import assert from "node:assert/strict";
import { createApp } from "../src/api/app.ts";
import { createServer } from "../src/api/server.ts";
import { createDeployStore } from "../src/deploy/deploy-store.ts";
import { createDeployService } from "../src/deploy/deploy-service.ts";
import { createAclStore, type AclStore } from "../src/acl/acl-store.ts";
import { createIdentityService } from "../src/identity/identity-service.ts";
import { mintDeployGitAccess, verifyDeployGitAccess } from "../src/deploy/access-token.ts";
import {
  mintCapabilityToken,
  CAPABILITY_TTL_MS,
  CONTROL_PLANE_AUD,
  type CapabilityClaims,
} from "../src/auth/capability-token.ts";
import { scopeId } from "../src/types.ts";
import { singleProcessDeps } from "./support/single-process.ts";
import { createPostgresDirectoryStore } from "../src/directory/postgres-directory-store.ts";
import { createPostgresSessionStore } from "../src/sessions/postgres-session-store.ts";
import { createPostgresUserStore } from "../src/identity/user-store.ts";
import { createSharedChats, sharedChatScope } from "../src/sessions/shared-chat.ts";
import { testDatabaseUrl, testDeployBackings, testMap } from "./support/test-database.ts";
import { createPostgresReplayDedupe } from "../src/auth/replay-dedupe.ts";
import { createPostgresGrantStore } from "../src/acl/postgres-grant-store.ts";
import { testTenant as tenant } from "./support/test-tenant.ts";
import { testCore } from "./support/build-app.ts";

const execFileP = promisify(execFile);
const SECRET = "deploy-git-rw-secret".repeat(3);
const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: "T",
  GIT_AUTHOR_EMAIL: "t@t",
  GIT_COMMITTER_NAME: "T",
  GIT_COMMITTER_EMAIL: "t@t",
};

function fixture(urls: { apiBaseUrl?: string; publicUrl?: string } = {}) {
  const backings = testDeployBackings({ git: { repoRoot: mkdtempSync(join(tmpdir(), "git-rw-repo-")) } });
  const deployStore = createDeployStore(backings);
  const acl: AclStore = createAclStore(createPostgresGrantStore(testDatabaseUrl()));
  const single = singleProcessDeps();
  const deploy = createDeployService({
    ...single,
    deployStore,
    provider: {
      profile: { managedScaleToZero: false },
      apply: async () => ({ host: "127.0.0.1", port: 19998 }),
      destroy: async () => {},
    },
    auditLog: { record() {}, events: async () => [], tail: async () => [] },
    acl,
    deployDir: mkdtempSync(join(tmpdir(), "git-rw-deploy-")),
  });
  const deactivations = testMap() as Parameters<typeof createIdentityService>[0];
  const externalMembers = testMap() as Parameters<typeof createIdentityService>[1]["externalMembers"];
  const identity = createIdentityService(deactivations, { externalMembers });
  const peerIdentity = createIdentityService(deactivations, { externalMembers });
  const directory = createPostgresDirectoryStore(testDatabaseUrl());
  const users = createPostgresUserStore(backings.databaseUrl);
  const sessions = createPostgresSessionStore(backings.databaseUrl);
  const sharedChats = createSharedChats({
    sessions,
    acl,
    advisoryLock: single.advisoryLock,
    member: (id) => {
      const classified = identity.classify(id);
      return identity.isInternal(classified) ? classified : null;
    },
    files: { resolveByIds: async () => [] },
    runs: { rehomeInFlight: async () => {} },
    approvals: { selectEntries: async () => [], mutateMany: async () => [] },
  });
  const managedGroups = sharedChats.directory;
  const personas = { role: async () => "read", list: async () => [], roles: async () => new Map([["P1", "read"]]) };
  const shared = { identity, directory, users };
  const app = createApp({
    deploy,
    acl,
    sharedChats,
    managedGroups,
    personas,
    sessions,
    ...shared,
  } as unknown as Parameters<typeof createApp>[0]);
  const server: Server = createServer(app, {
    ...testCore(),
    replayDedupe: createPostgresReplayDedupe(testDatabaseUrl()),
    signingSecret: SECRET,
    ...shared,
    ...urls,
  });
  server.listen(0);
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const close = () => new Promise<void>((r) => server.close(() => r()));
  return {
    app,
    deploy,
    deployStore,
    acl,
    identity,
    peerIdentity,
    directory,
    sessions,
    managedGroups,
    users,
    base,
    close,
  };
}

async function gitUrl(base: string, appId: string, permission: "read" | "write", principalId = "U1"): Promise<string> {
  const token = await mintDeployGitAccess(SECRET, {
    deploymentId: appId,
    permission,
    principalId,
    exp: Date.now() + 60_000,
  });
  const url = new URL(`/v1/apps/${encodeURIComponent(appId)}/git`, base);
  url.username = "app";
  url.password = token;
  return url.toString();
}

function gitReq(url: string, suffix: string) {
  const parsed = new URL(url);
  const authorization = `Basic ${Buffer.from(`${decodeURIComponent(parsed.username)}:${decodeURIComponent(parsed.password)}`).toString("base64")}`;
  parsed.username = parsed.password = "";
  parsed.pathname += suffix;
  return { parsed, authorization };
}

async function gitPost(url: string, service: string, body: Buffer): Promise<Response> {
  const { parsed, authorization } = gitReq(url, `/${service}`);
  return fetch(parsed, {
    method: "POST",
    headers: { authorization, "content-type": `application/x-${service}-request` },
    body,
  });
}

const pushStatus = async (url: string) => (await gitPost(url, "git-receive-pack", Buffer.alloc(0))).status;

const refsStatus = async (url: string, service: "git-upload-pack" | "git-receive-pack" = "git-upload-pack") => {
  const { parsed, authorization } = gitReq(url, "/info/refs");
  parsed.searchParams.set("service", service);
  return (await fetch(parsed, { headers: { authorization } })).status;
};

const capFor = (actorId: string, scope?: string, extra: Partial<CapabilityClaims> = {}) =>
  mintCapabilityToken(
    {
      actorId,
      scopeId: scope ?? scopeId("personal", actorId),
      audienceScopeId: scope ?? scopeId("personal", actorId),
      aud: CONTROL_PLANE_AUD,
      internalAudience: true,
      personAuthority: true,
      exp: Date.now() + CAPABILITY_TTL_MS,
      ...extra,
    },
    SECRET,
  );

test("a read token can clone but cannot push (403 on receive-pack)", async () => {
  const f = fixture();
  try {
    const d = await f.app.deploy({
      ownerScopeId: scopeId("personal", "U1"),
      createdBy: "U1",
      entrypoint: "node server.js",
      files: [{ path: "server.js", data: "console.log('v1')" }],
    });
    const work = mkdtempSync(join(tmpdir(), "git-rw-clone-"));
    await execFileP("git", ["clone", "--quiet", await gitUrl(f.base, d.id, "read"), work], { env: GIT_ENV });

    await writeFile(join(work, "server.js"), "console.log('v2')");
    await execFileP("git", ["add", "-A"], { cwd: work, env: GIT_ENV });
    await execFileP("git", ["commit", "-q", "-m", "v2"], { cwd: work, env: GIT_ENV });
    await execFileP("git", ["remote", "set-url", "origin", await gitUrl(f.base, d.id, "read")], {
      cwd: work,
      env: GIT_ENV,
    });
    await assert.rejects(
      execFileP("git", ["push", "origin", "HEAD:current"], { cwd: work, env: GIT_ENV }),
      /403|read-only|forbidden/i,
    );

    const after = await f.deploy.listApps();
    assert.equal(after[0]!.versions.length, 1);
  } finally {
    await f.close();
  }
});

test("a git request whose body the backend stops reading completes and leaves the endpoint working", async () => {
  const f = fixture();
  try {
    const d = await f.app.deploy({
      ownerScopeId: scopeId("personal", "U1"),
      createdBy: "U1",
      entrypoint: "node server.js",
      files: [{ path: "server.js", data: "console.log('v1')" }],
    });
    const url = await gitUrl(f.base, d.id, "read");
    await (await gitPost(url, "git-upload-pack", Buffer.alloc(16 * 1024 * 1024, "z"))).arrayBuffer();
    const work = mkdtempSync(join(tmpdir(), "git-rw-clone-"));
    await execFileP("git", ["clone", "--quiet", url, work], { env: GIT_ENV });
  } finally {
    await f.close();
  }
});

test("a write token can push, and the push registers a new immutable version", async () => {
  const f = fixture();
  try {
    const d = await f.app.deploy({
      ownerScopeId: scopeId("personal", "U1"),
      createdBy: "U1",
      entrypoint: "node server.js",
      files: [{ path: "server.js", data: "console.log('v1')" }],
    });
    const work = mkdtempSync(join(tmpdir(), "git-rw-push-"));
    await execFileP("git", ["clone", "--quiet", await gitUrl(f.base, d.id, "write"), work], { env: GIT_ENV });

    await mkdir(join(work, "sub"), { recursive: true });
    await writeFile(join(work, "server.js"), "console.log('v2')");
    await writeFile(join(work, "sub/new.txt"), "added");
    for (const args of [
      ["add", "-A"],
      ["commit", "-q", "-m", "v2"],
    ])
      await execFileP("git", args, { cwd: work, env: GIT_ENV });
    const { stdout: pushedSha } = await execFileP("git", ["rev-parse", "HEAD"], { cwd: work, env: GIT_ENV });
    await execFileP("git", ["push", "origin", "HEAD:current"], { cwd: work, env: GIT_ENV });

    const fresh = (await f.deploy.listApps())[0]!;
    assert.equal(fresh.versions.length, 2);
    assert.equal(fresh.currentVersion, 2);
    const v2 = fresh.versions.find((v) => v.version === 2)!;
    assert.equal(v2.commit, pushedSha.trim());
    assert.equal(v2.entrypoint, "node server.js");
  } finally {
    await f.close();
  }
});

test("a writer's push cannot move internal deploy refs, and a rejected push still withdraws lent connectors", async () => {
  const f = fixture();
  try {
    const d = await f.app.deploy({
      ownerScopeId: scopeId("personal", "U1"),
      createdBy: "U1",
      entrypoint: "node server.js",
      files: [{ path: "server.js", data: "console.log('v1')" }],
    });
    const v1 = d.versions[0]!.commit!;
    await f.deployStore.setConnectors(d.id, ["gmail.googleapis.com"]);
    await f.acl.grant(tenant, {
      ownerScopeId: scopeId("personal", "U1"),
      ref: `deployment:${d.id}`,
      granteeScopeId: scopeId("personal", "U3"),
      permission: "write",
      grantedBy: "U1",
    });
    const url = await gitUrl(f.base, d.id, "write", "U3");
    const work = mkdtempSync(join(tmpdir(), "git-rw-refs-"));
    await execFileP("git", ["clone", "--quiet", url, work], { env: GIT_ENV });
    await execFileP("ln", ["-s", "server.js", join(work, "link.js")]);
    for (const args of [
      ["add", "-A"],
      ["commit", "-q", "-m", "evil"],
    ])
      await execFileP("git", args, { cwd: work, env: GIT_ENV });

    await execFileP("git", ["push", url, "HEAD:current"], { cwd: work, env: GIT_ENV });
    const after = (await f.deploy.listApps())[0]!;
    assert.equal(after.versions.length, 1);
    assert.equal(after.connectors, undefined);

    const internal = [`+HEAD:refs/deploy-commits/${v1}`, "+HEAD:refs/versions/1"];
    await assert.rejects(execFileP("git", ["push", url, ...internal], { cwd: work, env: GIT_ENV }), /hidden ref/);
    const { stdout } = await execFileP("git", ["ls-remote", url], { env: GIT_ENV });
    assert.match(stdout, new RegExp(`^${v1}\trefs/deploy-commits/${v1}$`, "m"));
    assert.match(stdout, new RegExp(`^${v1}\trefs/versions/1$`, "m"));
  } finally {
    await f.close();
  }
});

test("a write token minted before principal deactivation is revoked at push time", async () => {
  const f = fixture();
  try {
    const d = await f.app.deploy({
      ownerScopeId: scopeId("personal", "U1"),
      createdBy: "U1",
      entrypoint: "node server.js",
      files: [{ path: "server.js", data: "console.log('v1')" }],
    });
    const url = await gitUrl(f.base, d.id, "write");
    await f.identity.deactivate("U1");
    assert.equal(await pushStatus(url), 403);
  } finally {
    await f.close();
  }
});

test("git-url endpoint: write for the owner, read for a read-grantee, 403 for no access", async () => {
  const f = fixture();
  try {
    const d = await f.app.deploy({
      ownerScopeId: scopeId("personal", "U1"),
      createdBy: "U1",
      entrypoint: "x",
      files: [{ path: "server.js", data: "1" }],
    });
    await f.acl.grant(tenant, {
      ownerScopeId: scopeId("personal", "U1"),
      ref: `deployment:${d.id}`,
      granteeScopeId: scopeId("personal", "U2"),
      permission: "read",
      grantedBy: "U1",
    });

    const ask = async (actor: string) =>
      fetch(`${f.base}/v1/apps/${encodeURIComponent(d.id)}/git-url`, {
        headers: { "x-agent-capability": await capFor(actor) },
      });

    const owner = await ask("U1");
    assert.equal(owner.status, 200);
    const ownerBody = (await owner.json()) as { url: string; permission: string };
    assert.equal(ownerBody.permission, "write");
    assert.match(ownerBody.url, new RegExp(`/v1/apps/${d.id}/git`));
    assert.equal((await verifyDeployGitAccess(SECRET, new URL(ownerBody.url).password))?.principalId, "U1");

    await f.identity.deactivate("U1");
    await assert.rejects(
      execFileP("git", ["ls-remote", ownerBody.url], { env: GIT_ENV }),
      /401|403|Authentication failed/i,
    );

    const reader = await ask("U2");
    assert.equal(reader.status, 200);
    assert.equal(((await reader.json()) as { permission: string }).permission, "read");

    const stranger = await ask("U3");
    assert.equal(stranger.status, 403);

    await f.acl.grant(tenant, {
      ownerScopeId: scopeId("personal", "U1"),
      ref: `deployment:${d.id}`,
      granteeScopeId: scopeId("personal", "U3"),
      permission: "write",
      grantedBy: "U1",
    });
    const writer = await ask("U3");
    assert.equal(writer.status, 200);
    assert.equal(((await writer.json()) as { permission: string }).permission, "write");

    const anon = await fetch(`${f.base}/v1/apps/${encodeURIComponent(d.id)}/git-url`);
    assert.equal(anon.status, 401);
  } finally {
    await f.close();
  }
});

test("git-url endpoint returns a clonable API URL when web and API origins differ", async () => {
  let coreBase = "";
  const ingress = createHttpServer((req, res) => {
    const upstream = httpRequest(
      new URL(req.url ?? "/", coreBase),
      { method: req.method, headers: req.headers },
      (upstreamResponse) => {
        res.writeHead(upstreamResponse.statusCode ?? 500, upstreamResponse.headers);
        upstreamResponse.pipe(res);
      },
    );
    upstream.on("error", (error) => res.destroy(error));
    req.pipe(upstream);
  });
  ingress.listen(0);
  const apiBaseUrl = `http://127.0.0.1:${(ingress.address() as AddressInfo).port}`;
  const f = fixture({ apiBaseUrl, publicUrl: "https://web.example" });
  coreBase = f.base;
  try {
    const publishedApp = await f.app.deploy({
      ownerScopeId: scopeId("personal", "U1"),
      createdBy: "U1",
      entrypoint: "x",
      files: [{ path: "server.js", data: "1" }],
    });
    const response = await fetch(`${f.base}/v1/apps/${encodeURIComponent(publishedApp.id)}/git-url`, {
      headers: { "x-agent-capability": await capFor("U1") },
    });
    assert.equal(response.status, 200);
    const body = (await response.json()) as { url: string };
    assert.equal(new URL(body.url).origin, apiBaseUrl);
    const work = mkdtempSync(join(tmpdir(), "git-url-clone-"));
    await execFileP("git", ["clone", "--quiet", body.url, work], { env: GIT_ENV });
  } finally {
    await f.close();
    await new Promise<void>((resolve) => ingress.close(() => resolve()));
  }
});

test("git-url endpoint: an org-owned app is read for a plain member, write only with a write grant", async () => {
  const f = fixture();
  try {
    const d = await f.app.deploy({
      ownerScopeId: scopeId("org", "default-org"),
      createdBy: "U1",
      entrypoint: "x",
      files: [{ path: "server.js", data: "1" }],
    });
    const ask = async (actor: string) =>
      fetch(`${f.base}/v1/apps/${encodeURIComponent(d.id)}/git-url`, {
        headers: { "x-agent-capability": await capFor(actor) },
      });

    const member = await ask("U2");
    assert.equal(member.status, 200);
    assert.equal(((await member.json()) as { permission: string }).permission, "read");

    await f.acl.grant(tenant, {
      ownerScopeId: scopeId("org", "default-org"),
      ref: `deployment:${d.id}`,
      granteeScopeId: scopeId("personal", "U2"),
      permission: "write",
      grantedBy: "U1",
    });
    const promoted = await ask("U2");
    assert.equal(((await promoted.json()) as { permission: string }).permission, "write");
  } finally {
    await f.close();
  }
});

test("a garbage push body that git rejects early fails the request without crashing core", async () => {
  const f = fixture();
  const uncaught: unknown[] = [];
  const onUncaught = (error: unknown) => uncaught.push(error);
  process.on("uncaughtException", onUncaught);
  try {
    const d = await f.app.deploy({
      ownerScopeId: scopeId("personal", "U1"),
      createdBy: "U1",
      entrypoint: "node server.js",
      files: [{ path: "server.js", data: "console.log('v1')" }],
    });
    const res = await gitPost(await gitUrl(f.base, d.id, "write"), "git-receive-pack", Buffer.alloc(8_000_000, 0x5a));
    assert.equal(res.status, 500);
    await res.arrayBuffer();
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.deepEqual(uncaught, []);
  } finally {
    process.off("uncaughtException", onUncaught);
    await f.close();
  }
});

test("room/shared-chat Git URLs enforce live roomAudience, shared-chat scopeVersion, private-channel app parity, and O(1) listApps", async () => {
  const f = fixture();
  try {
    await f.app.upsertDirectory([
      ...["U1", "U2", "U3"].map((principalId) => ({
        principalId,
        displayName: principalId,
        type: "internal" as const,
      })),
      { principalId: "B1", displayName: "Bot", type: "internal", isBot: true },
      { principalId: "G1", displayName: "Guest", type: "guest" },
    ]);
    const seed = (members: string[], opts: { isPrivate?: boolean; isExternal?: boolean; rosterKnown?: boolean } = {}) =>
      f.directory.replaceChannels(
        [{ channelId: "C1", name: "priv", isPrivate: opts.isPrivate ?? true, isExternal: opts.isExternal ?? false }],
        members.map((principalId) => ({ channelId: "C1", principalId })),
        undefined,
        opts.rosterKnown === false ? [] : ["C1"],
      );
    await seed(["U1", "U2"]);
    await f.users.record({ id: "B1", source: "turn", at: Date.now() });
    await f.users.markApps(["B1"]);
    const mk = (owner: string, data: string) =>
      f.app.deploy({
        ownerScopeId: owner,
        createdBy: "U1",
        entrypoint: "node server.js",
        files: [{ path: "server.js", data }],
      });
    const [d1, orgApp, personaApp] = await Promise.all([
      mk(scopeId("personal", "U1"), "v1"),
      mk(scopeId("org", "default-org"), "org"),
      mk(scopeId("persona", "P1"), "p1"),
    ]);
    const room = scopeId("channel", "C1");
    const get = <T>(p: string, tok: string) =>
      fetch(`${f.base}${p}`, { headers: { "x-agent-capability": tok } }).then(async (r) => ({
        status: r.status,
        body: (await r.json()) as T,
      }));
    const u1Tok = await capFor("U1", room);
    const [uUrl, uGet, uList] = await Promise.all([
      get<{ url: string }>(`/v1/apps/${d1.id}/git-url`, u1Tok),
      get<{ app: { gitUrl: string } }>(`/v1/apps/${d1.id}`, u1Tok),
      get<{ apps: Array<{ id: string; gitUrl?: string }> }>("/v1/apps", u1Tok),
    ]);
    const roomUrls = [uUrl.body.url, uGet.body.app.gitUrl, uList.body.apps.find((a) => a.id === d1.id)!.gitUrl!];
    for (const url of roomUrls) {
      assert.equal((await verifyDeployGitAccess(SECRET, new URL(url).password))?.scopeId, room);
      assert.deepEqual([await refsStatus(url), await refsStatus(url, "git-receive-pack")], [200, 200]);
    }
    let reads = 0;
    const orig = f.directory.conversationMembers!.bind(f.directory);
    f.directory.conversationMembers = (...a) => ((reads += 1), orig(...a));
    const count = async () => ((reads = 0), assert.equal((await get("/v1/apps", u1Tok)).status, 200), reads);
    const baseReads = await count();
    await Promise.all([0, 1, 2].map((i) => mk(scopeId("personal", "U1"), `a${i}`)));
    assert.equal(await count(), baseReads);
    const sysUrl = (
      await get<{ url: string }>(`/v1/apps/${orgApp.id}/git-url`, await capFor("system:channel:C1", room))
    ).body.url;
    assert.equal(await refsStatus(sysUrl), 200);
    const cases: Array<[string, () => Promise<unknown>]> = [
      ["guest-joined", () => seed(["U1", "U2", "G1"])],
      ["unconfirmed", () => seed(["U1", "U2"], { rosterKnown: false })],
      ["external", () => seed(["U1", "U2"], { isExternal: true })],
      ["deleted", () => f.directory.replaceChannels([], [], undefined, [])],
      ["actor-left", () => seed(["U2"])],
    ];
    for (const [label, mutate] of cases) {
      await mutate();
      for (const url of roomUrls) assert.deepEqual([await refsStatus(url), await pushStatus(url)], [403, 403], label);
      if (label === "deleted") assert.equal(await refsStatus(sysUrl), 403, label);
      await seed(["U1", "U2"]);
    }
    const botTok = await capFor("B1", room, { botActor: true, members: [{ id: "B1", type: "internal" }] });
    const botUrl = (await get<{ url: string }>(`/v1/apps/${orgApp.id}/git-url`, botTok)).body.url;
    assert.equal(await refsStatus(botUrl), 200);
    await seed(["U1", "U2"], { isPrivate: false });
    assert.equal(await refsStatus(botUrl), 200);
    await seed(["U1", "U2", "G1"]);
    assert.equal(await refsStatus(botUrl), 403);
    await seed(["U1", "U2"]);
    await f.directory.upsertGroup("GSLACK", ["U1", "U2"], "slack");
    const grpUrl = (
      await get<{ url: string }>(`/v1/apps/${orgApp.id}/git-url`, await capFor("U1", scopeId("group", "GSLACK")))
    ).body.url;
    assert.equal(await refsStatus(grpUrl), 200);
    await f.directory.upsertGroup("GSLACK", ["U1", "U2", "G1"], "slack");
    assert.equal(await refsStatus(grpUrl), 403);
    const unattested = {
      actorId: "B1",
      scopeId: room,
      audienceScopeId: room,
      internalAudience: true,
      botActor: true,
      exp: Date.now() + 60_000,
    };
    assert.equal(await f.app.appGitUrlFor(orgApp.id, unattested, { secret: SECRET, baseUrl: f.base }), null);
    const chatRef = "web:U1:00000000-0000-4000-8000-000000000001";
    const chatScope = sharedChatScope(chatRef);
    const chat = await f.sessions.getOrCreateByThread(chatRef, "group", chatScope, undefined, "web");
    await f.sessions.addParticipant(chat.id, "U1");
    const v1 = (await f.managedGroups.version(chatRef))!;
    const chatUrl = (
      await get<{ url: string }>(`/v1/apps/${d1.id}/git-url`, await capFor("U1", chatScope, { scopeVersion: v1 }))
    ).body.url;
    assert.equal((await verifyDeployGitAccess(SECRET, new URL(chatUrl).password))?.scopeVersion, v1);
    const work = mkdtempSync(join(tmpdir(), "git-chat-push-"));
    await execFileP("git", ["clone", "--quiet", chatUrl, work], { env: GIT_ENV });
    await writeFile(join(work, "server.js"), "v2");
    for (const args of [
      ["add", "-A"],
      ["commit", "-q", "-m", "v2"],
      ["push", "origin", "HEAD:current"],
    ])
      await execFileP("git", args, { cwd: work, env: GIT_ENV });
    await f.sessions.addParticipant(chat.id, "U2");
    assert.deepEqual([await refsStatus(chatUrl), await pushStatus(chatUrl)], [403, 403]);
    await f.sessions.addParticipant(chat.id, "U3");
    await f.app.shareApp(d1.id, chatScope, "read", { createdBy: "U1" });
    const v2 = (await f.managedGroups.version(chatRef))!;
    const [u2ChatUrl, u3ChatUrl, u3GrantUrl] = (
      await Promise.all([
        get<{ url: string }>(`/v1/apps/${orgApp.id}/git-url`, await capFor("U2", chatScope, { scopeVersion: v2 })),
        get<{ url: string }>(`/v1/apps/${orgApp.id}/git-url`, await capFor("U3", chatScope, { scopeVersion: v2 })),
        get<{ url: string }>(`/v1/apps/${d1.id}/git-url`, await capFor("U3")),
      ])
    ).map((r) => r.body.url) as [string, string, string];
    const sysChatUrl = (await f.app.appGitUrlFor(
      orgApp.id,
      {
        actorId: `system:${chatScope}`,
        scopeId: chatScope,
        audienceScopeId: chatScope,
        internalAudience: true,
        scopeVersion: v2,
        exp: Date.now() + 60_000,
      },
      { secret: SECRET, baseUrl: f.base },
    ))!;
    assert.deepEqual(
      [
        await refsStatus(u2ChatUrl),
        await refsStatus(u3ChatUrl),
        await refsStatus(u3GrantUrl),
        await refsStatus(sysChatUrl.url),
      ],
      [200, 200, 200, 200],
    );
    await f.sessions.unshareChat(tenant, [chat.id], "U3");
    assert.deepEqual(
      [await refsStatus(u2ChatUrl), await refsStatus(u3ChatUrl), await refsStatus(u3GrantUrl)],
      [403, 403, 403],
    );
    const v3 = (await f.managedGroups.version(chatRef))!;
    const u2PostRemove = (
      await get<{ url: string }>(`/v1/apps/${orgApp.id}/git-url`, await capFor("U2", chatScope, { scopeVersion: v3 }))
    ).body.url;
    assert.equal(await refsStatus(u2PostRemove), 200);
    assert.equal(
      await f.app.runAppGitPush(d1.id, "U1", async () => ({ result: "ok", ok: true }), {
        scopeId: chatScope,
        scopeVersion: v1,
      }),
      null,
    );
    const pUrl = (await get<{ url: string }>(`/v1/apps/${personaApp.id}/git-url`, await capFor("U1"))).body.url;
    assert.equal(await refsStatus(pUrl), 200);
    await f.peerIdentity.deactivate("U1");
    assert.deepEqual([await refsStatus(u2PostRemove), await refsStatus(pUrl)], [403, 403]);
    const renderTok = await mintDeployGitAccess(SECRET, {
      deploymentId: orgApp.id,
      permission: "read",
      principalId: "render-deploy:orphan",
      exp: Date.now() + 60_000,
    });
    const renderUrl = new URL(`/v1/apps/${orgApp.id}/git`, f.base);
    renderUrl.username = "app";
    renderUrl.password = renderTok;
    assert.equal(await refsStatus(renderUrl.toString()), 403);
  } finally {
    await f.close();
  }
});
