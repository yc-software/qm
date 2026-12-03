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
import { mintCapabilityToken, CAPABILITY_TTL_MS, CONTROL_PLANE_AUD } from "../src/auth/capability-token.ts";
import { scopeId } from "../src/types.ts";
import { singleProcessDeps } from "./support/single-process.ts";
import { createPostgresDirectoryStore } from "../src/directory/postgres-directory-store.ts";
import { createPostgresSessionStore } from "../src/sessions/postgres-session-store.ts";
import { createProjectStore, projectGroupRef } from "../src/projects/project-store.ts";
import { testAdvisoryLock, testDatabaseUrl, testDeployBackings, testMap } from "./support/test-database.ts";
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
  const deploy = createDeployService({
    ...singleProcessDeps(),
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
  const identity = createIdentityService(testMap(), { externalMembers: testMap() });
  const directory = createPostgresDirectoryStore(testDatabaseUrl());
  const projects = createProjectStore(testMap(), singleProcessDeps());
  const app = createApp({
    deploy,
    acl,
    directory,
    projects,
    sessions: createPostgresSessionStore(backings.databaseUrl),
    identity,
  } as unknown as Parameters<typeof createApp>[0]);
  const server: Server = createServer(app, {
    ...testCore(),
    deploy,
    advisoryLock: testAdvisoryLock(),
    appPins: testMap(),
    featureFlags: { enabled: async () => true } as never,
    replayDedupe: createPostgresReplayDedupe(testDatabaseUrl()),
    signingSecret: SECRET,
    identity,
    ...urls,
  });
  server.listen(0);
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    app,
    deploy,
    acl,
    directory,
    projects,
    identity,
    base,
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
}

async function gitUrl(base: string, appId: string, permission: "read" | "write"): Promise<string> {
  const token = await mintDeployGitAccess(SECRET, {
    deploymentId: appId,
    permission,
    principalId: "U1",
    exp: Date.now() + 60_000,
  });
  const url = new URL(`/v1/apps/${encodeURIComponent(appId)}/git`, base);
  url.username = "app";
  url.password = token;
  return url.toString();
}

async function gitPost(url: string, service: string, body: Buffer): Promise<Response> {
  const parsed = new URL(url);
  const authorization = `Basic ${Buffer.from(`${decodeURIComponent(parsed.username)}:${decodeURIComponent(parsed.password)}`).toString("base64")}`;
  parsed.username = "";
  parsed.password = "";
  parsed.pathname += `/${service}`;
  return fetch(parsed, {
    method: "POST",
    headers: { authorization, "content-type": `application/x-${service}-request` },
    body,
  });
}

async function pushStatus(url: string): Promise<number> {
  return (await gitPost(url, "git-receive-pack", Buffer.alloc(0))).status;
}

const capFor = (actorId: string, scope?: string) =>
  mintCapabilityToken(
    {
      actorId,
      scopeId: scope ?? scopeId("personal", actorId),
      audienceScopeId: scope ?? scopeId("personal", actorId),
      aud: CONTROL_PLANE_AUD,
      internalAudience: true,
      personAuthority: true,
      exp: Date.now() + CAPABILITY_TTL_MS,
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
    await execFileP("git", ["add", "-A"], { cwd: work, env: GIT_ENV });
    await execFileP("git", ["commit", "-q", "-m", "v2"], { cwd: work, env: GIT_ENV });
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
    const parsed = new URL(await gitUrl(f.base, d.id, "write"));
    const authorization = `Basic ${Buffer.from(`${decodeURIComponent(parsed.username)}:${decodeURIComponent(parsed.password)}`).toString("base64")}`;
    parsed.username = "";
    parsed.password = "";
    parsed.pathname += "/git-receive-pack";
    const res = await fetch(parsed, {
      method: "POST",
      headers: { authorization, "content-type": "application/x-git-receive-pack-request" },
      body: Buffer.alloc(8_000_000, 0x5a),
    });
    assert.equal(res.status, 500);
    await res.arrayBuffer();
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.deepEqual(uncaught, []);
  } finally {
    process.off("uncaughtException", onUncaught);
    await f.close();
  }
});

test("room-issued app Git credentials, pins, and connector changes fail closed once a guest joins", async () => {
  const f = fixture();
  const members = [
    { id: "U1", type: "internal" as const },
    { id: "U2", type: "internal" as const },
  ];
  const sync = (ids: string[]) =>
    f.directory.replaceChannels(
      [{ channelId: "C1", name: "priv", isPrivate: true }],
      ids.map((principalId) => ({ channelId: "C1", principalId })),
      Date.now(),
      ["C1"],
      [],
      true,
    );
  try {
    await f.directory.replace([
      ...members.map((m) => ({ principalId: m.id, displayName: m.id, type: m.type })),
      { principalId: "G1", displayName: "Guest", type: "guest" },
    ]);
    await sync(["U1", "U2"]);
    const d = await f.app.deploy({
      ownerScopeId: scopeId("personal", "U1"),
      createdBy: "U1",
      name: "secret-app",
      entrypoint: "node server.js",
      files: [{ path: "server.js", data: "console.log('v1')" }],
    });
    const c1 = scopeId("channel", "C1");
    const cap = await mintCapabilityToken(
      {
        actorId: "U1",
        scopeId: c1,
        audienceScopeId: c1,
        internalAudience: true,
        personAuthority: true,
        members,
        aud: CONTROL_PLANE_AUD,
        exp: Date.now() + CAPABILITY_TTL_MS,
      },
      SECRET,
    );
    const call = (method: string, path: string, body?: object) =>
      fetch(`${f.base}${path}`, {
        method,
        headers: { ...(body ? { "content-type": "application/json" } : {}), "x-agent-capability": cap },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
    assert.equal((await call("PUT", `/v1/app-pins/${d.id}`)).status, 200);
    assert.ok(((await (await call("GET", "/v1/app-pins")).json()) as any).pins.some((p: any) => p.id === d.id));
    const { url: roomGitUrl } = (await (await call("GET", `/v1/apps/${d.id}/git-url`)).json()) as { url: string };
    const gitRefs = (u: string) => {
      const p = new URL(u);
      const auth = Buffer.from(`${decodeURIComponent(p.username)}:${decodeURIComponent(p.password)}`).toString(
        "base64",
      );
      p.username = p.password = "";
      return fetch(`${p}/info/refs?service=git-upload-pack`, { headers: { authorization: `Basic ${auth}` } });
    };
    assert.equal((await gitRefs(roomGitUrl)).status, 200);
    const proj = (await f.app.createProject("U1", "GitProj"))!;
    const projCap = await mintCapabilityToken(
      {
        actorId: "U1",
        scopeId: proj.scopeId,
        audienceScopeId: proj.scopeId,
        scopeVersion: await f.projects.version(projectGroupRef(proj.id)),
        internalAudience: true,
        personAuthority: true,
        members: [members[0]!],
        aud: CONTROL_PLANE_AUD,
        exp: Date.now() + CAPABILITY_TTL_MS,
      },
      SECRET,
    );
    const { url: projGitUrl } = (await (
      await fetch(`${f.base}/v1/apps/${d.id}/git-url`, { headers: { "x-agent-capability": projCap } })
    ).json()) as { url: string };
    assert.equal((await gitRefs(projGitUrl)).status, 200);
    await f.identity.deactivate("G1");
    await f.projects.addMember(proj.id, "U1", "G1");
    assert.equal((await gitRefs(projGitUrl)).status, 403);
    await sync(["U1", "U2", "G1"]);
    for (const [m, p, b] of [
      ["GET", "/v1/apps"],
      ["GET", `/v1/apps/${d.id}/git-url`],
      ["POST", `/v1/apps/${d.id}/connectors`, { connectors: [] }],
      ["POST", `/v1/shares/deploy/${d.id}`, { public: true }],
      ["GET", "/v1/app-pins"],
      ["PUT", `/v1/app-pins/${d.id}`],
      ["DELETE", `/v1/app-pins/${d.id}`],
    ] as const) {
      const res = await call(m, p, b);
      assert.equal(res.status, 403, `${m} ${p}`);
      assert.doesNotMatch(await res.text(), /secret-app/);
    }
    assert.equal((await gitRefs(roomGitUrl)).status, 403);
  } finally {
    await f.close();
  }
});
