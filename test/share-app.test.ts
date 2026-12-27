import { authBrokerRoutes } from "../src/api/routes/auth-broker.ts";
import { createControlService } from "../src/api/control-service.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp, appView } from "../src/api/app.ts";
import { createIdentityService } from "../src/identity/identity-service.ts";
import { createToolContext, type ToolContext } from "../src/tools/primitives.ts";
import { createDeployStore } from "../src/deploy/deploy-store.ts";
import { createDeployService, type DeployService } from "../src/deploy/deploy-service.ts";
import { createAclStore, type AclStore } from "../src/acl/acl-store.ts";
import { renameApp, archiveApp, restoreApp, getApp, setAppDisplayName } from "../src/api/routes/apps.ts";
import { changeShares as shareApp, readShares as getAppShares } from "../src/api/routes/sharing.ts";
import { resolveShareTarget as resolveTarget } from "../src/api/artifact-share.ts";
import type { ApiCtx } from "../src/api/routes/route.ts";
import type { CapabilityClaims } from "../src/auth/capability-token.ts";
import { liveRunClaims, liveRunStore } from "./support/live-run.ts";
import { approvedRequest, signOffs } from "./support/signed-off-action.ts";
import type { PendingApprovalRecord } from "../src/types.ts";
import type { RecipientResolution } from "../src/directory/directory-store.ts";
import type { Sandbox, SandboxHandle } from "../src/sandbox/sandbox.ts";
import { scopeId, personalScope } from "../src/types.ts";
import type { FeatureFlagStore } from "../src/feature-flags.ts";
import { singleProcessDeps } from "./support/single-process.ts";
import { createPostgresDirectoryStore } from "../src/directory/postgres-directory-store.ts";
import { testAdvisoryLock, testDatabaseUrl, testDeployBackings, testMap } from "./support/test-database.ts";
import { createPostgresGrantStore } from "../src/acl/postgres-grant-store.ts";
import { allGrants } from "./support/acl-grants.ts";
import { bindBootTenant } from "../src/tenants/boot.ts";
import { TEST_TENANT } from "./support/test-tenant.ts";
import { companyTest } from "./support/app-handle.ts";
import { trimTrailingSlashes } from "../src/util/text.ts";
import { testTenant as tenant } from "./support/test-tenant.ts";
import { testCore } from "./support/build-app.ts";

const externalSharingOn = { enabled: async () => true } as unknown as FeatureFlagStore;

type Dir = { resolve: (orgId: string, q: string) => Promise<RecipientResolution> };

function makeDeploy(
  canManageEmail?: (email: string) => Promise<boolean>,
  externalSharing = true,
  publicLinksAvailable = true,
) {
  const aclUrl = testDatabaseUrl();
  const acl: AclStore = createAclStore(createPostgresGrantStore(aclUrl));
  const audits: Array<{ action: string; scopeLabel?: string }> = [];
  const deploy = createDeployService({
    ...singleProcessDeps(),
    deployStore: createDeployStore(testDeployBackings()),
    provider: {
      profile: { managedScaleToZero: false },
      apply: async () => ({ host: "127.0.0.1", port: 20200 }),
      destroy: async () => {},
    },
    auditLog: { record: (_t, e) => void audits.push(e), events: async () => [], tail: async () => [] },
    acl,
    isOrgAdmin: async (principalId) => principalId === "U-admin",
    ...(canManageEmail ? { canManageEmail } : {}),
    externalSharingAllowed: async () => externalSharing,
    publicLinksAvailable,
    publicWebUrl: "https://web.example",
    deployDir: mkdtempSync(join(tmpdir(), "share-api-")),
  });
  return { deploy, acl, aclUrl, audits };
}

function apiHarness(directory?: Dir, personas?: { role: (who: string) => Promise<string | undefined> }) {
  const { deploy, acl } = makeDeploy();
  const app = createApp({
    advisoryLock: testAdvisoryLock(),
    deploy,
    acl,
    auditLog: { record() {} },
    identity: createIdentityService(testMap(), { externalMembers: testMap() }),
    isOrgAdmin: async (principalId: string) => principalId === "U-admin",
    ...(directory ? { directory } : {}),
    ...(personas ? { personas } : {}),
  } as unknown as Parameters<typeof createApp>[0]);
  return { app, deploy, acl };
}

const cap = (actorId: string, orgId = "acme"): CapabilityClaims =>
  ({
    actorId,
    orgId,
    scopeId: scopeId("personal", actorId),
    audienceScopeId: scopeId("personal", actorId),
    exp: 9_999_999_999,
    internalAudience: true,
    personAuthority: true,
  }) as CapabilityClaims;

const signedOff = signOffs({ getItems: async () => [] });
const approved = async () => true;

const one = (principalId: string, displayName: string): RecipientResolution => ({
  kind: "one",
  member: { principalId, displayName, type: "internal" },
});

function callManage(
  handle: (ctx: ApiCtx) => Promise<void>,
  app: ReturnType<typeof createApp>,
  capability: CapabilityClaims | null,
  id: string,
  body: unknown,
  featureFlags = externalSharingOn,
  person?: string,
  signOff = true,
) {
  const out: { status?: number; body?: any } = {};
  const res = {
    getHeader() {},
    writeHead(s: number) {
      out.status = s;
    },
    end(d?: string) {
      out.body = d ? JSON.parse(d) : undefined;
    },
  };
  const url = new URL(`http://localhost/v1/apps/${id}`);
  const action = { method: "POST", path: url.pathname, ...(body === undefined ? {} : { body }) };
  const approved =
    capability && signOff
      ? signedOff.approve(
          { actorId: capability.actorId, sessionId: "dm:live", runId: `live:${capability.actorId}` },
          action,
        )
      : undefined;
  const ctx = {
    res,
    app,
    method: "POST",
    params: { type: "deploy", id },
    body,
    capability: capability && { ...liveRunClaims(capability.actorId), sessionId: "dm:live", ...capability },
    actor: person ? { p: person, exp: Date.now() + 60_000 } : null,
    tenant,
    deps: {
      ...testCore(),
      signingSecret: "test-secret",
      featureFlags,
      control: createControlService(app),
      runs: liveRunStore(),
      sessions: signedOff.sessions,
      approvals: testMap<PendingApprovalRecord>(),
      apiBaseUrl: "https://api.example",
      publicUrl: "https://web.example",
    },
    url,
    req: approvedRequest(approved, { host: "localhost" }),
  } as unknown as ApiCtx;
  return handle(ctx).then(() => out);
}

const callShare = callManage.bind(null, shareApp);

const callDetail = (app: ReturnType<typeof createApp>, capability: CapabilityClaims, id: string) =>
  callManage(getApp, app, capability, id, undefined);

test("manage endpoints (rename/display-name/archive): agent capability is owner-scoped, no principal is refused", async () => {
  const { app, deploy } = apiHarness();
  const d = await app.deploy({
    ownerScopeId: scopeId("personal", "U1"),
    createdBy: "U1",
    entrypoint: "x",
    files: [],
    name: "owned",
  });

  assert.equal((await callManage(renameApp, app, cap("U2"), d.id, { name: "hijack" })).status, 403);
  assert.equal((await callManage(setAppDisplayName, app, cap("U2"), d.id, { displayName: "Hijack" })).status, 403);
  assert.equal((await callManage(archiveApp, app, cap("U2"), d.id, {})).status, 403);

  const admin = cap("U-admin");
  assert.equal((await callDetail(app, admin, d.id)).status, 404);
  assert.equal((await callManage(renameApp, app, admin, d.id, { name: "other" })).status, 404);
  assert.equal((await app.getApp(d.id))?.name, "owned");

  assert.equal((await callManage(setAppDisplayName, app, cap("U1"), d.id, { displayName: "Owned" })).status, 200);
  assert.equal((await callManage(renameApp, app, cap("U1"), d.id, { name: "renamed" })).status, 200);

  assert.equal((await callManage(archiveApp, app, null, d.id, {})).status, 403);
  assert.equal((await callManage(archiveApp, app, cap("U1"), d.id, {})).status, 200);
  assert.equal((await deploy.reachApp("renamed", "U1")).status, "not_found");
});

test("app detail is viewer-gated and fixes the permission/gitUrl wire contract", async () => {
  const { app } = apiHarness();
  const d = await app.deploy({
    ownerScopeId: scopeId("personal", "U1"),
    createdBy: "U1",
    entrypoint: "x",
    files: [],
    name: "details",
  });

  const visible = await callDetail(app, cap("U1"), d.id);
  assert.equal(visible.status, 200);
  assert.equal(visible.body.app.permission, "write");
  assert.equal(typeof visible.body.app.gitUrl, "string");
  assert.equal(new URL(visible.body.app.gitUrl).origin, "https://api.example");
  assert.equal(visible.body.app.currentVersion, 1);
  assert.equal(typeof visible.body.app.versions[0].createdAt, "number");
  assert.equal(visible.body.app.versions[0].snapshotDir, undefined);
  assert.equal(visible.body.app.versions[0].entrypoint, undefined);
  assert.equal(visible.body.app.publicUrl, undefined);
  assert.equal(visible.body.app.webUrl, "https://web.example/d/details/");
  assert.equal((await callDetail(app, cap("U3"), d.id)).status, 404);
});

test("app projections omit runtime secrets and local paths", async () => {
  const { app } = apiHarness();
  const d = await app.deploy({
    ownerScopeId: scopeId("personal", "U1"),
    createdBy: "U1",
    entrypoint: "x",
    files: [],
    env: { SECRET: "value" },
  });
  const stored = (await app.listApps()).find((row) => row.id === d.id)!;
  stored.endpoint = {
    host: "internal",
    port: 123,
    publicUrl: "https://app.example",
    proxyHeaders: { authorization: "secret" },
  };
  const view = appView(stored) as Record<string, any>;

  assert.equal(view.publicUrl, undefined);
  assert.equal(view.endpoint, undefined);
  assert.equal(view.versions[0].env, undefined);
  assert.equal(view.versions[0].snapshotDir, undefined);
  assert.equal(view.versions[0].homeDir, undefined);
  assert.equal(view.versions[0].entrypoint, undefined);
  assert.equal(view.versions[0].image, undefined);
});

test("restore endpoint is manage-gated and reactivates the archived current version", async () => {
  const { app } = apiHarness();
  const d = await app.deploy({
    ownerScopeId: scopeId("personal", "U1"),
    createdBy: "U1",
    entrypoint: "x",
    files: [],
    name: "restore-me",
  });
  await app.archiveApp(d.id);

  assert.equal((await callManage(restoreApp, app, cap("U2"), d.id, {})).status, 403);
  const restored = await callManage(restoreApp, app, cap("U1"), d.id, {});
  assert.equal(restored.status, 200);
  assert.equal(restored.body.app.status, "running");
  assert.equal(restored.body.app.currentVersion, 1);
  assert.equal(restored.body.app.permission, "write");
  assert.equal(restored.body.app.endpoint, undefined);
  assert.equal(restored.body.app.publicUrl, undefined);
  assert.equal(restored.body.app.versions[0].snapshotDir, undefined);

  await app.archiveApp(d.id);
  const restoredBySlug = await callManage(restoreApp, app, cap("U1"), "restore-me", {});
  assert.equal(restoredBySlug.status, 200);
  assert.equal(restoredBySlug.body.app.id, d.id);
});

test('share endpoint: "everyone" grants org reach — a non-owner can reach it; access:none re-denies', async () => {
  const { app, deploy } = apiHarness();
  await app.deploy({
    ownerScopeId: scopeId("personal", "U1"),
    createdBy: "U1",
    entrypoint: "x",
    files: [],
    name: "dead-reckoning",
  });
  assert.equal((await deploy.reachApp("dead-reckoning", "U2")).status, "denied");

  const r = await callShare(app, cap("U1"), "dead-reckoning", { scope: "org" });
  assert.equal(r.status, 200);
  assert.equal(r.body.target.scope, scopeId("org", "default-org"));
  assert.equal((await deploy.reachApp("dead-reckoning", "U2")).status, "ok");

  const off = await callShare(app, cap("U1"), "dead-reckoning", { scope: "org", access: "none" });
  assert.equal(off.status, 200);
  assert.equal((await deploy.reachApp("dead-reckoning", "U2")).status, "denied");
});

test("share endpoint: recipient resolves a teammate via the directory → only that person reaches", async () => {
  const directory: Dir = {
    resolve: async (q) => (q.toLowerCase() === "carol" ? one("U-carol", "Carol") : { kind: "none" }),
  };
  const { app, deploy } = apiHarness(directory);
  await app.deploy({
    ownerScopeId: scopeId("personal", "U1"),
    createdBy: "U1",
    entrypoint: "x",
    files: [],
    name: "memos",
  });

  const r = await callShare(app, cap("U1"), "memos", { recipient: "carol" });
  assert.equal(r.status, 200);
  assert.equal(r.body.target.scope, scopeId("personal", "U-carol"));
  assert.equal((await deploy.reachApp("memos", "U-carol")).status, "ok");
  assert.equal((await deploy.reachApp("memos", "U-other")).status, "denied");

  assert.equal((await callShare(app, cap("U1"), "memos", { recipient: "nobody" })).status, 404);
});

test("share endpoint: someone who doesn't manage the app can't share it (403)", async () => {
  const { app } = apiHarness();
  await app.deploy({
    ownerScopeId: scopeId("personal", "U1"),
    createdBy: "U1",
    entrypoint: "x",
    files: [],
    name: "owned",
  });
  const r = await callShare(app, cap("U2"), "owned", { scope: "org" });
  assert.equal(r.status, 403);
  assert.equal(r.body.error, "forbidden");
  assert.match(r.body.message, /only someone who manages this app/);
});

test("an org admin can share and unshare a teammate's personal app, but not change the owner's access", async () => {
  const { app, deploy } = apiHarness();
  await app.deploy({ ownerScopeId: personalScope("U1"), createdBy: "U1", entrypoint: "x", files: [], name: "theirs" });
  const share = (access: string, scope = personalScope("U2")) =>
    callShare(app, cap("U-admin"), "theirs", { scope, access });
  assert.equal((await share("view")).status, 200);
  assert.equal((await deploy.reachApp("theirs", "U2")).status, "ok");
  assert.equal((await share("none")).status, 200);
  assert.equal((await deploy.reachApp("theirs", "U2")).status, "denied");
  assert.equal((await share("none", personalScope("U1"))).status, 403);
});

test("share endpoint: unknown app → 404; no capability → 403; bad/ambiguous/missing args → 400", async () => {
  const { app } = apiHarness();
  const ghost = await callShare(app, cap("U1"), "ghost", { scope: "org" });
  assert.equal(ghost.status, 404);
  assert.equal(ghost.body.error, "not_found");
  const ghostPublic = await callShare(app, cap("U1"), "ghost", { public: true });
  assert.equal(ghostPublic.status, 404);
  assert.equal(ghostPublic.body.error, "not_found");
  assert.equal((await callShare(app, null, "ghost", { scope: "org" })).status, 403);
  await app.deploy({ ownerScopeId: scopeId("personal", "U1"), createdBy: "U1", entrypoint: "x", files: [], name: "a" });
  assert.equal(
    (await callShare(app, cap("U1"), "a", { scope: "org", access: "bogus" })).status,
    400,
    "bad access → 400",
  );
  assert.equal((await callShare(app, cap("U1"), "a", {})).status, 400, "no target → 400");
  assert.equal((await callShare(app, cap("U1"), "a", { public: "yes" })).status, 400, "public is boolean");
  assert.equal(
    (await callShare(app, cap("U1"), "a", { public: true, scope: "org" })).status,
    400,
    "public and authenticated targets change separately",
  );
  assert.equal(
    (await callShare(app, cap("U1"), "a", { scope: "org", recipient: "carol" })).status,
    400,
    "both targets → 400",
  );
  assert.equal((await callShare(app, cap("U1"), "a", { scope: "not-a-scope" })).status, 400, "bad scope id → 400");
});

test("share endpoint: access:manage grants write, and a later view grant replaces it", async () => {
  const directory: Dir = { resolve: async () => one("U-eng", "Eng") };
  const { app, deploy } = apiHarness(directory);
  await app.deploy({
    ownerScopeId: scopeId("personal", "U1"),
    createdBy: "U1",
    entrypoint: "x",
    files: [],
    name: "mgmt",
  });
  const r = await callShare(app, cap("U1"), "mgmt", { recipient: "eng", access: "manage" });
  assert.equal(r.status, 200);
  assert.deepEqual(await deploy.appGrantees("mgmt"), [{ scope: scopeId("personal", "U-eng"), permission: "write" }]);
  const d = (await app.getApp("mgmt"))!;
  await app.grant(tenant, {
    ownerScopeId: d.ownerScopeId,
    ref: `deployment:${d.id}`,
    granteeScopeId: scopeId("personal", "U-eng"),
    permission: "read",
    grantedBy: "U1",
  });
  assert.deepEqual(await deploy.appGrantees("mgmt"), [{ scope: scopeId("personal", "U-eng"), permission: "read" }]);
});

test('resolveShareTarget: scope "org"→org, scope id verbatim, recipient→personal, none/ambiguous/invalid', async () => {
  const directory: Dir = {
    resolve: async (q) => {
      if (q === "ann") return one("U-ann", "Ann");
      if (q === "j") {
        return {
          kind: "ambiguous",
          candidates: [
            { principalId: "a", displayName: "J A", type: "internal" },
            { principalId: "b", displayName: "J B", type: "internal" },
          ],
        };
      }
      return { kind: "none" };
    },
  };
  const { app } = apiHarness(directory);
  const resolveShareTarget = (app: ReturnType<typeof createApp>, input: { scope?: string; recipient?: string }) =>
    resolveTarget(app, input, { invalidScope: (scope) => scope, targetRequired: "target required" });
  assert.deepEqual(await resolveShareTarget(app, { scope: "org" }), {
    kind: "ok",
    scope: "org:default-org",
    label: "everyone in the org",
  });
  assert.deepEqual(await resolveShareTarget(app, { scope: personalScope("U9") }), {
    kind: "ok",
    scope: personalScope("U9"),
    label: "personal:U9",
  });
  assert.deepEqual(await resolveShareTarget(app, { recipient: "ann" }), {
    kind: "ok",
    scope: personalScope("U-ann"),
    label: "Ann",
  });
  assert.equal((await resolveShareTarget(app, { recipient: "ghost" })).kind, "none");
  assert.equal((await resolveShareTarget(app, { recipient: "j" })).kind, "ambiguous");
  assert.equal((await resolveShareTarget(app, {})).kind, "invalid");
  assert.equal((await resolveShareTarget(app, { scope: "nope" })).kind, "invalid");
});

const APP_FILES = [{ path: "server.js", data: new TextEncoder().encode("listen") }];
const appSandbox = (): Sandbox => {
  const under = (dir: string) => {
    const d = trimTrailingSlashes((dir ?? "").replace(/^\.?\/+/, ""));
    return APP_FILES.filter((f) => !d || d === "." || f.path === d || f.path.startsWith(`${d}/`));
  };
  return {
    listDir: async (_h: SandboxHandle, dir: string) => under(dir).map((f) => f.path),
    readFileBytes: async (_h: SandboxHandle, p: string) => APP_FILES.find((f) => f.path === p)?.data ?? null,
    exportFiles: async (
      _h: SandboxHandle,
      opts?: { include?: Array<"workspace" | "home">; includePaths?: readonly string[] },
    ) => {
      if (opts?.include?.includes("home")) return [];
      const dir = opts?.includePaths?.[0] ?? "";
      return under(dir).map((f) => ({ area: "workspace" as const, path: f.path, data: f.data }));
    },
  } as unknown as Sandbox;
};

function toolCtx(deploy: DeployService, signOff = true): ToolContext {
  return createToolContext({
    sandbox: appSandbox(),
    provision: async () => ({}) as SandboxHandle,
    writableScopeId: scopeId("personal", "U1"),
    readOnlyScopeIds: [scopeId("org", "default-org")],
    commandPolicy: () => ({}) as never,
    authorizeCommand: () => signOff,
    grantedHandles: [],
    deploy,
    acl: {} as never,
    createdBy: "U1",
    controlClaims: cap("U1"),
  } as never);
}

test("publish keeps apps private by default and refuses a public flag at publish time", async () => {
  const { deploy } = makeDeploy();
  const privateApp = await toolCtx(deploy).publish({ entrypoint: "x", name: "private-app" });
  assert.equal(privateApp.public, undefined);
  assert.equal((await deploy.getApp("private-app"))?.public, undefined);

  await assert.rejects(
    () => toolCtx(deploy).publish({ entrypoint: "x", name: "public-app", public: true }),
    /apps action share/,
  );
  assert.equal(await deploy.getApp("public-app"), null);
});

test("transferAppOwner re-homes the app to the teammate: they own it, prior grants survive, the giver keeps reach", async () => {
  const { deploy, acl } = makeDeploy();
  const d = await deploy.deploy({
    ownerScopeId: scopeId("personal", "U1"),
    createdBy: "U1",
    entrypoint: "x",
    files: [],
    name: "handover",
  });
  await deploy.shareApp(d.id, scopeId("personal", "U3"), "read", { createdBy: "U1" });

  await deploy.transferAppOwner("handover", scopeId("personal", "V1"), { callerId: "U1" });

  const after = (await deploy.listApps()).find((x) => x.id === d.id)!;
  assert.equal(after.ownerScopeId, scopeId("personal", "V1"), "the teammate is now the owner (home scope)");
  assert.equal(after.createdBy, "U1", "the immutable creator is untouched (provenance)");

  assert.equal((await deploy.reachApp("handover", "V1")).status, "ok");
  assert.equal((await deploy.reachApp("handover", "U3")).status, "ok", "prior grants are re-keyed, not dropped");
  assert.equal((await deploy.reachApp("handover", "U1")).status, "ok", "the giver isn't locked out");
  assert.equal((await deploy.reachApp("handover", "U9")).status, "denied");

  assert.equal((await acl.grantsFor(tenant, scopeId("personal", "U1"), `deployment:${d.id}`)).length, 0);

  await deploy.shareApp(d.id, scopeId("personal", "U4"), "read", { createdBy: "V1" });
  assert.equal((await deploy.reachApp("handover", "U4")).status, "ok");
  assert.equal(await deploy.canManageApp(d.id, { actorId: "U1" }), true, "the giver keeps manage access");
  assert.equal(await deploy.canManageApp(d.id, { actorId: "U9" }), false);
});

test("an app moved into a persona is managed by its writers and opens for its readers", async () => {
  const roles: Record<string, string> = { U1: "owner", U2: "write", U3: "read" };
  const { app, deploy } = apiHarness(undefined, { role: async (who: string) => roles[who] });
  const owner = { ownerScopeId: scopeId("personal", "U1"), createdBy: "U1" };
  const d = await deploy.deploy({ ...owner, entrypoint: "x", files: [], name: "ada-board" });
  const home = scopeId("persona", "P1");
  const move = (who: string, id = d.id) =>
    createControlService(app).shareArtifact({ type: "deploy", id, scope: home, move: true }, cap(who), approved);
  const mine = { ownerScopeId: scopeId("personal", "U3"), createdBy: "U3", entrypoint: "x", files: [], name: "mine" };
  const theirs = await deploy.deploy(mine);
  assert.equal((await move("U3")).ok, false);
  assert.match(JSON.stringify(await move("U3", theirs.id)), /need write or owner access on that persona/);
  assert.ok((await move("U1")).ok);
  const after = (await deploy.getApp(d.id))!;
  assert.equal(after.ownerScopeId, home);
  const reach = (who: string) => app.effectiveAppPermission(after, who);
  assert.deepEqual(await Promise.all(["U1", "U2", "U3", "U9"].map(reach)), ["write", "write", "read", null]);
});

test("a manage grantee may redeploy but cannot make the owner's app public", async () => {
  const { deploy } = makeDeploy();
  const d = await deploy.deploy({
    ownerScopeId: scopeId("personal", "U1"),
    createdBy: "U1",
    entrypoint: "x",
    files: [],
    name: "managed-private",
  });
  await deploy.shareApp(d.id, scopeId("personal", "U2"), "write", { createdBy: "U1" });
  assert.equal((await deploy.getApp(d.id))?.public, undefined);
});

test("republish, rename and rollback never change visibility; only the separate public toggle does", async () => {
  const { deploy } = makeDeploy();
  const owner = { ownerScopeId: scopeId("personal", "U1"), createdBy: "U1", entrypoint: "x", files: [] };
  const d = await deploy.deployOrUpdate({ ...owner, name: "vis" });
  assert.equal(d.public, undefined, "first publish is private by default");
  await deploy.deployOrUpdate({ ...owner, name: "vis", expected: { id: d.id, version: 1 } });
  const after = await deploy.getApp(d.id);
  assert.equal(after?.public, undefined);
  assert.equal(after?.name, "vis");
  assert.equal((await deploy.reachApp("vis", "U2")).status, "denied");
  await deploy.setAppPublic(d.id, true, { createdBy: "U1", signOff: approved });
  assert.equal((await deploy.getApp(d.id))?.public, true);
  await deploy.deployOrUpdate({ ...owner, name: "vis", expected: { id: d.id, version: 2 } });
  const expected = { id: d.id, version: 3 };
  await deploy.deployOrUpdate({ ...owner, name: "vis2", renameFrom: "vis", expected });
  await deploy.deployOrUpdate({ ...owner, name: "vis2", rollbackTo: 1, expected });
  assert.equal((await deploy.getApp(d.id))?.public, true, "republish, rename and rollback keep the setting");
});

test("transferAppOwner clears public on non-personal scopes and keeps it across personal owners", async () => {
  const { deploy, acl, audits } = makeDeploy();
  const make = (name: string) =>
    deploy.deploy({ ownerScopeId: scopeId("personal", "U1"), createdBy: "U1", entrypoint: "x", files: [], name });
  const first = await make("to-org");
  await deploy.setAppPublic(first.id, true, { createdBy: "U1", signOff: approved });
  await deploy.transferAppOwner(first.id, scopeId("personal", "V1"), { callerId: "U1" });
  assert.equal((await deploy.getApp(first.id))?.public, true);
  assert.equal((await deploy.setAppPublic(first.id, false, { createdBy: "V1", signOff: approved })).public, undefined);
  assert.equal((await deploy.setAppPublic(first.id, true, { createdBy: "V1", signOff: approved })).public, true);
  const movedOrg = await deploy.transferAppOwner(first.id, scopeId("org", "acme"), { callerId: "V1" });
  assert.deepEqual([movedOrg.ownerScopeId, movedOrg.public], [scopeId("org", "acme"), undefined]);
  assert.equal(await deploy.canSetAppPublic(first.id, { createdBy: "V1" }), false);
  assert.ok(audits.some((e) => e.action === "deploy_public_disable" && e.scopeLabel === scopeId("org", "acme")));
  for (const kind of ["persona", "channel", "group", "team"] as const) {
    const app = await make(`to-${kind}`);
    await deploy.setAppPublic(app.id, true, { createdBy: "U1", signOff: approved });
    const moved = await deploy.transferAppOwner(app.id, scopeId(kind, "X"), { callerId: "U1" });
    assert.deepEqual([moved.ownerScopeId, moved.public], [scopeId(kind, "X"), undefined]);
  }
  const failRevoke = await make("revoke-fails");
  await deploy.setAppPublic(failRevoke.id, true, { createdBy: "U1", signOff: approved });
  await deploy.shareApp(failRevoke.id, scopeId("personal", "U2"), "read", { createdBy: "U1" });
  acl.revoke = async () => {
    throw new Error("acl down");
  };
  await assert.rejects(
    () => deploy.transferAppOwner(failRevoke.id, scopeId("org", "fail"), { callerId: "U1" }),
    /acl down/,
  );
  assert.ok(audits.some((e) => e.action === "deploy_public_disable" && e.scopeLabel === scopeId("org", "fail")));
});

test("transferAppOwner is home authority — a write ('manage') grantee cannot give the app away", async () => {
  const { deploy } = makeDeploy();
  const d = await deploy.deploy({
    ownerScopeId: scopeId("personal", "U1"),
    createdBy: "U1",
    entrypoint: "x",
    files: [],
    name: "kept",
  });
  await deploy.shareApp(d.id, scopeId("personal", "U2"), "write", { createdBy: "U1" });
  assert.equal(await deploy.canManageApp(d.id, { actorId: "U2" }), true, "U2 can manage…");
  await assert.rejects(
    () => deploy.transferAppOwner("kept", scopeId("personal", "U2"), { callerId: "U2" }),
    /only the owner/,
  );
  const after = (await deploy.listApps()).find((x) => x.id === d.id)!;
  assert.equal(after.ownerScopeId, scopeId("personal", "U1"), "…but not take ownership");
});

test("transferAppOwner to the current home is a no-op", async () => {
  const { deploy, aclUrl } = makeDeploy();
  const d = await deploy.deploy({
    ownerScopeId: scopeId("personal", "U1"),
    createdBy: "U1",
    entrypoint: "x",
    files: [],
    name: "same",
  });
  await deploy.transferAppOwner("same", scopeId("personal", "U1"), { callerId: "U1" });
  const after = (await deploy.listApps()).find((x) => x.id === d.id)!;
  assert.equal(after.ownerScopeId, scopeId("personal", "U1"));
  assert.deepEqual(await allGrants(aclUrl), [], "no self-grant sprayed by a no-op transfer");
});

test("app public access is explicit, owner-only, and reversible", async () => {
  const { app } = apiHarness();
  await app.deploy({
    ownerScopeId: scopeId("personal", "U1"),
    createdBy: "U1",
    entrypoint: "x",
    files: [],
    name: "public-toggle",
  });

  const initial = await callManage(getAppShares, app, cap("U1"), "public-toggle", {});
  assert.equal(initial.status, 200);
  assert.equal(initial.body.public, false, "apps are private by default");

  const denied = await callShare(app, cap("U2"), "public-toggle", { public: true });
  assert.equal(denied.status, 403, "only the owner may make an app public");
  assert.equal(denied.body.error, "forbidden");

  const enabled = await callShare(app, cap("U1"), "public-toggle", { public: true });
  assert.equal(enabled.status, 200);
  assert.equal(enabled.body.public, true);
  assert.equal((await app.getApp("public-toggle"))?.public, true);

  const sharedWhilePublic = await callShare(app, cap("U1"), "public-toggle", {
    scope: personalScope("U2"),
    access: "view",
  });
  assert.equal(sharedWhilePublic.body.public, true, "person changes preserve and return general access");
  const off = { enabled: async () => false } as unknown as FeatureFlagStore;
  const orgWhileOff = await callShare(app, cap("U1"), "public-toggle", { scope: "org" }, off);
  assert.equal(orgWhileOff.body.public, false, "with external sharing off, a stored public bit is reported as off");

  const disabled = await callShare(app, cap("U1"), "public-toggle", { public: false });
  assert.equal(disabled.status, 200);
  assert.equal(disabled.body.public, false);
  assert.equal((await app.getApp("public-toggle"))?.public, undefined);
});

test("without an apps domain, a public link is refused on the share route and the agent's apps tool", async () => {
  const { deploy } = makeDeploy(undefined, true, false);
  const app = createApp({
    advisoryLock: testAdvisoryLock(),
    deploy,
    identity: createIdentityService(testMap(), { externalMembers: testMap() }),
  } as unknown as Parameters<typeof createApp>[0]);
  await app.deploy({
    ownerScopeId: scopeId("personal", "U1"),
    createdBy: "U1",
    entrypoint: "x",
    files: [],
    name: "path-only",
  });
  assert.equal((await callManage(getAppShares, app, cap("U1"), "path-only", {})).body.offers.public, false);
  const refused = await callShare(app, cap("U1"), "path-only", { public: true });
  assert.equal(refused.status, 409);
  assert.equal(refused.body.error, "public_links_unavailable");
  await assert.rejects(() => toolCtx(deploy).setAppPublic("path-only", true), /Public links need an apps domain/);
  assert.equal((await app.getApp("path-only"))?.public, undefined);
  assert.equal((await callShare(app, cap("U1"), "path-only", { public: false })).status, 200);
});

test("a guest chat can only share its caller's app from that chat after approval", async () => {
  const { app, deploy } = apiHarness();
  const here = scopeId("group", "guests:room");
  const { id } = await app.deploy({
    ownerScopeId: personalScope("U1"),
    createdBy: "U1",
    createdInScope: here,
    entrypoint: "x",
    files: [],
  });
  const control = createControlService(app);
  const share = (
    actorId: string,
    scope: string,
    approve: boolean,
    options: { move?: boolean; permission?: "none" } = {},
  ) =>
    control.shareArtifact(
      { type: "deploy", id, scope: personalScope("U2"), notify: false, ...options },
      {
        ...cap(actorId),
        scopeId: scope,
        audienceScopeId: scope,
        internalAudience: false,
        personAuthority: false,
        allowGuestActions: true,
      },
      async () => approve,
    );
  assert.equal((await share("U2", here, true)).ok, false);
  assert.equal((await share("U1", scopeId("group", "guests:other"), true)).ok, false);
  assert.equal((await share("U1", here, true, { move: true })).ok, false);
  const blocked = await share("U1", here, false);
  assert.ok(!blocked.ok && blocked.code === "approval_required");
  assert.deepEqual(await deploy.appGrantees(id), []);
  const granted = await share("U1", here, true);
  assert.ok(granted.ok, JSON.stringify(granted));
  assert.deepEqual(await deploy.appGrantees(id), [{ scope: personalScope("U2"), permission: "read" }]);
  assert.ok((await share("U1", here, true, { permission: "none" })).ok);
  assert.deepEqual(await deploy.appGrantees(id), []);
});

test("the apps tool and the share action raise an approval card before an app goes public", async () => {
  const { deploy } = makeDeploy();
  const app = createApp({
    advisoryLock: testAdvisoryLock(),
    deploy,
    identity: createIdentityService(testMap(), { externalMembers: testMap() }),
  } as unknown as Parameters<typeof createApp>[0]);
  await app.deploy({
    ownerScopeId: scopeId("personal", "U1"),
    createdBy: "U1",
    entrypoint: "x",
    files: [],
    name: "solo",
  });
  await assert.rejects(
    () => toolCtx(deploy, false).setAppPublic("solo", true),
    /requires approval: Make app solo public/,
  );
  const card = await callShare(app, cap("U1"), "solo", { public: true }, externalSharingOn, undefined, false);
  assert.deepEqual([card.status, card.body.error], [202, "approval_required"]);
  assert.equal((await app.getApp("solo"))?.public, undefined);
  assert.equal((await callShare(app, cap("U1"), "solo", { public: true })).body.public, true);
  await deploy.setAppPublic("solo", false, { createdBy: "U1", signOff: async () => false });
  assert.equal((await app.getApp("solo"))?.public, undefined, "taking a link down needs no card");
  assert.equal((await toolCtx(deploy).setAppPublic("solo", true)).public, true);
  assert.equal((await callShare(app, null, "solo", { public: false }, externalSharingOn, "U1")).body.public, false);
  assert.equal((await callManage(getAppShares, app, cap("U1"), "solo", {})).body.offers.public, true);
  assert.equal(await deploy.canSetAppPublic("solo", { createdBy: "U2" }), false);
});

test("with external app sharing off, public links and outside emails are refused while org sharing still works", async () => {
  const { deploy, acl } = makeDeploy(async (email) => email.endsWith("@acme.test"), false);
  const app = createApp({
    advisoryLock: testAdvisoryLock(),
    deploy,
    acl,
    auditLog: { record() {} },
    identity: createIdentityService(testMap(), { externalMembers: testMap() }),
  } as unknown as Parameters<typeof createApp>[0]);
  const off = { enabled: async () => false } as unknown as FeatureFlagStore;
  await app.deploy({
    ownerScopeId: scopeId("personal", "U1"),
    createdBy: "U1",
    entrypoint: "x",
    files: [],
    name: "locked",
  });

  const shares = await callManage(getAppShares, app, cap("U1"), "locked", {}, off);
  assert.equal(shares.body.externalSharing, false);

  const makePublic = await callShare(app, cap("U1"), "locked", { public: true }, off);
  assert.equal(makePublic.status, 403);
  assert.equal(makePublic.body.error, "external_sharing_disabled");
  assert.equal((await app.getApp("locked"))?.public, undefined);
  assert.equal((await callShare(app, cap("U1"), "locked", { public: false }, off)).status, 200);

  const outside = await callShare(app, cap("U1"), "locked", { email: "guest@elsewhere.test" }, off);
  assert.equal(outside.status, 403);
  assert.equal(outside.body.error, "external_sharing_disabled");

  const member = await callShare(app, cap("U1"), "locked", { email: "teammate@acme.test" }, off);
  assert.equal(member.status, 200);
  const org = await callShare(app, cap("U1"), "locked", { scope: "org" }, off);
  assert.equal(org.status, 200);
  assert.deepEqual((await deploy.appGrantees("locked")).map((g) => g.scope).sort(), [
    "org:default-org",
    personalScope("teammate@acme.test"),
  ]);

  const d = (await app.getApp("locked"))!;
  await assert.rejects(
    app.grant(tenant, {
      ownerScopeId: d.ownerScopeId,
      ref: `deployment:${d.id}`,
      granteeScopeId: scopeId("personal", "guest@elsewhere.test"),
      permission: "read",
      grantedBy: "U1",
    }),
    /external_app_sharing/,
  );
  assert.ok(!(await deploy.appGrantees("locked")).some((g) => g.scope === personalScope("guest@elsewhere.test")));
});

test("app permissions are visible to the owner and managers, not to viewers", async () => {
  const { app } = apiHarness();
  await app.deploy({
    ownerScopeId: scopeId("personal", "U1"),
    createdBy: "U1",
    entrypoint: "x",
    files: [],
    name: "permissions",
  });
  await callShare(app, cap("U1"), "permissions", { scope: personalScope("U2"), access: "manage" });
  const owner = await callManage(getAppShares, app, cap("U1"), "permissions", {});
  assert.equal(owner.status, 200);
  assert.deepEqual(owner.body.grantees, [{ scope: personalScope("U2"), permission: "write" }]);
  assert.equal((await callManage(getAppShares, app, cap("U2"), "permissions", {})).status, 200);
  await callShare(app, cap("U1"), "permissions", { scope: personalScope("U3"), access: "view" });
  assert.equal((await callManage(getAppShares, app, cap("U3"), "permissions", {})).status, 403);
  await callShare(app, cap("U1"), "permissions", { scope: personalScope("U3"), access: "none" });
  assert.equal((await callManage(getAppShares, app, null, "permissions", {})).status, 403);
  assert.equal((await callManage(getAppShares, app, cap("U1"), "missing", {})).status, 404);
  await callShare(app, cap("U1"), "permissions", { scope: personalScope("U2"), access: "none" });
  assert.deepEqual((await callManage(getAppShares, app, cap("U1"), "permissions", {})).body.grantees, []);
});

test("a signed-in person reads and changes their app's sharing as themselves, without an agent capability", async () => {
  const { app } = apiHarness();
  await app.deploy({
    ownerScopeId: personalScope("U1"),
    createdBy: "U1",
    entrypoint: "x",
    files: [],
    name: "browser-share",
  });
  const asPerson = (handle: (ctx: ApiCtx) => Promise<void>, person: string, body: unknown) =>
    callManage(handle, app, null, "browser-share", body, externalSharingOn, person);
  assert.equal((await asPerson(shareApp, "U1", { scope: personalScope("U2"), access: "view" })).status, 200);
  const shares = await asPerson(getAppShares, "U1", {});
  assert.deepEqual([shares.status, shares.body.grantees], [200, [{ scope: personalScope("U2"), permission: "read" }]]);
  assert.equal((await asPerson(getAppShares, "U2", {})).status, 403);
  assert.equal((await asPerson(shareApp, "U2", { scope: "org", access: "view" })).status, 403);
});

test("the app share card names the app, the channel and the person instead of their ids", async () => {
  const channels = [{ channelId: "CPRIV1", name: "qm-team", isPrivate: true }];
  const { app } = apiHarness({
    resolve: async () => ({ kind: "none" }),
    listChannels: async () => channels,
    listChannelsFor: async () => channels,
    groupMember: async () => true,
    getMany: async (ids: readonly string[]) =>
      new Map(ids.filter((id) => id === "U2").map((id) => [id, { principalId: id, displayName: "Blair Reeves" }])),
  } as unknown as Dir);
  const d = await app.deploy({ ownerScopeId: personalScope("U1"), createdBy: "U1", entrypoint: "x", files: [] });
  await app.deploy({
    ownerScopeId: personalScope("U1"),
    createdBy: "U1",
    entrypoint: "x",
    files: [],
    name: "ada-board",
  });
  const cards: string[] = [];
  const share = (id: string, scope: string) =>
    createControlService(app).shareArtifact({ type: "deploy", id, scope }, cap("U1"), async (card) => {
      cards.push(card.summary);
      return false;
    });
  await share("ada-board", "group:CPRIV1");
  await share(d.id, "group:GUNKNOWN");
  await share("ada-board", personalScope("U2"));
  assert.deepEqual(cards.slice(0, 2), ['Share app "ada-board" with #qm-team', `Share app ${d.id} with group:GUNKNOWN`]);
  assert.equal(cards[2], 'Share app "ada-board" with Blair Reeves');
});

test("share view names channel grantees the viewer can see, and leaves other channels unnamed", async () => {
  const listChannelsFor = async () => [{ channelId: "CSEEN1", name: "qm-infra" }];
  const { app } = apiHarness({
    resolve: async () => ({ kind: "none" }),
    listChannelsFor,
    channelMember: async () => true,
  } as Dir);
  await app.deploy({ ownerScopeId: personalScope("U1"), createdBy: "U1", entrypoint: "x", files: [], name: "labels" });
  const call = (handle: (ctx: ApiCtx) => Promise<void>, body: unknown) =>
    callManage(handle, app, null, "labels", body, externalSharingOn, "U1");
  for (const scope of ["channel:CSEEN1", "channel:CHIDDEN"]) await call(shareApp, { scope, access: "view" });
  const { labels } = (await call(getAppShares, {})).body;
  assert.deepEqual([labels["channel:CSEEN1"], labels["channel:CHIDDEN"]], ["#qm-infra", undefined]);
});

test("share view resolves personal display names alongside principal labels for UUID scopes", async () => {
  const { app } = apiHarness();
  const owner = personalScope("U1");
  const grantee = personalScope("U2");
  await app.deploy({ ownerScopeId: owner, createdBy: "U1", entrypoint: "x", files: [], name: "named" });
  const members = new Map([
    ["U1", { principalId: "U1", displayName: "Ada Lovelace", type: "internal" as const }],
    ["U2", { principalId: "U2", displayName: "Blair Reeves", type: "internal" as const }],
  ]);
  const directory = {
    getMany: async (ids: readonly string[]) =>
      new Map(ids.flatMap((id) => (members.has(id) ? [[id, members.get(id)!]] : []))),
    get: async (id: string) => members.get(id) ?? null,
  };
  await callManage(shareApp, app, null, "named", { scope: grantee, access: "view" }, externalSharingOn, "U1");
  const out: { body?: any } = {};
  const ctx = {
    res: {
      getHeader() {},
      writeHead() {},
      end(d?: string) {
        out.body = d ? JSON.parse(d) : undefined;
      },
    },
    app,
    method: "GET",
    params: { type: "deploy", id: "named" },
    body: {},
    capability: null,
    actor: { p: "U1", exp: Date.now() + 60_000 },
    tenant,
    secret: "test-secret",
    deps: { ...testCore(), directory, control: createControlService(app), featureFlags: externalSharingOn },
  } as unknown as ApiCtx;
  await getAppShares(ctx);
  assert.deepEqual(
    [out.body.labels[owner], out.body.labels[grantee], out.body.names[owner], out.body.names[grantee]],
    ["personal:U1", "personal:U2", "Ada Lovelace", "Blair Reeves"],
  );
});

test("app email grants normalize, dedupe, revoke, and reject external manage without changing the grant", async () => {
  const { app, deploy } = apiHarness();
  await app.deploy({
    ownerScopeId: personalScope("U1"),
    createdBy: "U1",
    entrypoint: "x",
    files: [],
    name: "email-app",
  });
  for (const email of ["  Invitee@Example.com  ", "invitee@example.com"]) {
    const r = await callShare(app, cap("U1"), "email-app", { email });
    assert.equal(r.status, 200);
    assert.equal(r.body.target.scope, personalScope("invitee@example.com"));
  }
  const expected = [{ scope: personalScope("invitee@example.com"), permission: "read" }];
  assert.deepEqual(await deploy.appGrantees("email-app"), expected);
  assert.equal((await deploy.reachApp("email-app", "invitee@example.com")).status, "ok");
  assert.equal((await deploy.reachApp("email-app", "other@example.com")).status, "denied");
  for (const body of [
    { email: "invitee@example.com", access: "manage" },
    { scope: personalScope("invitee@example.com"), access: "manage" },
    { email: "not an email" },
    { email: 123 },
    { email: "invitee@example.com", scope: "org" },
    { email: "invitee@example.com", recipient: "other" },
    { email: "invitee@example.com", public: true },
  ])
    assert.equal((await callShare(app, cap("U1"), "email-app", body)).status, 400);
  assert.equal((await callShare(app, cap("U2"), "email-app", { email: "other@example.com" })).status, 403);
  assert.deepEqual(await deploy.appGrantees("email-app"), expected);
  assert.equal(
    (await callShare(app, cap("U1"), "email-app", { email: "INVITEE@example.com", access: "none" })).status,
    200,
  );
  assert.deepEqual(await deploy.appGrantees("email-app"), []);
});

test("directory email recipients retain manage access", async () => {
  const { deploy } = makeDeploy(async (email) => email === "member@example.com");
  const d = await deploy.deploy({ ownerScopeId: personalScope("U1"), createdBy: "U1", entrypoint: "x", files: [] });
  await deploy.shareApp(d.id, personalScope("Member@Example.com"), "write", { createdBy: "U1" });
  assert.deepEqual(await deploy.appGrantees(d.id), [
    { scope: personalScope("member@example.com"), permission: "write" },
  ]);
  assert.equal(await deploy.canManageApp(d.id, { actorId: "member@example.com" }), true);
});

test("exact email read grants admit app-only login and guest reach without membership or source access", async (t) => {
  await bindBootTenant(async () => undefined);
  t.after(() => bindBootTenant(async () => TEST_TENANT));
  const { deploy, acl } = makeDeploy();
  const identity = createIdentityService(testMap(), { externalMembers: testMap() });
  const directory = createPostgresDirectoryStore(testDatabaseUrl());
  const app = createApp({
    advisoryLock: testAdvisoryLock(),
    deploy,
    acl,
    identity,
    directory,
    auditLog: { record() {} },
  } as unknown as Parameters<typeof createApp>[0]);
  const d = await app.deploy({
    ownerScopeId: personalScope("U1"),
    createdBy: "U1",
    entrypoint: "x",
    files: [],
    name: "invite-test",
  });
  const email = "invitee@example.com";
  await identity.deactivate(email, "directory-sync");
  assert.equal(identity.classify(email).type, "guest");
  const allowed = async (email: string, featureFlags = externalSharingOn) => {
    let status: number | undefined;
    let body: unknown;
    const handle = authBrokerRoutes.find((r) => "path" in r && r.path.endsWith("email-allowed"))!.handle;
    await handle({
      app,
      tenant,
      deps: { ...testCore(), identity, acl, featureFlags, directory: {} },
      url: new URL(`http://core/v1/auth/broker/email-allowed?email=${encodeURIComponent(email)}`),
      res: {
        getHeader() {},
        writeHead(s: number) {
          status = s;
        },
        end(s: string) {
          body = JSON.parse(s);
        },
      },
    } as unknown as ApiCtx);
    assert.equal(status, 200);
    return body;
  };
  assert.deepEqual(await allowed(email), { allowed: false });
  await app.shareApp(d.id, personalScope(email), "read", { createdBy: "U1" });
  assert.deepEqual(await allowed(" Invitee@Example.com "), { allowed: true, appOnly: true });
  assert.deepEqual(
    await allowed(email, { enabled: async () => false } as unknown as FeatureFlagStore),
    { allowed: false },
    "existing outside grants stop admitting sign-in while external sharing is off",
  );
  assert.deepEqual(await allowed("other@example.com"), { allowed: false });
  assert.equal(await app.effectiveAppPermission(d, "Invitee@Example.com"), "read");
  assert.equal(await app.effectiveAppPermission(d, "other@example.com"), null);
  assert.equal(await app.appGitPermissionFor(d.id, { actorId: email }), null);
  assert.equal((await app.reachApp(d.id, email)).status, "ok");
  assert.equal(await app.directoryMember(email), null);
  assert.equal(identity.externalMember(email), undefined);
  assert.equal(identity.classify(email).type, "guest");
  await app.archiveApp(d.id);
  assert.deepEqual(await allowed(email), { allowed: false });
  await app.restoreApp(d.id, "U1");
  await identity.deactivate(email);
  assert.deepEqual(await allowed(email), { allowed: false });
  assert.equal(await app.effectiveAppPermission(d, email), null);
  await identity.reactivate(email);
  await app.shareApp(d.id, personalScope(email), null, { createdBy: "U1" });
  assert.deepEqual(await allowed(email), { allowed: false });
  assert.equal(await app.effectiveAppPermission(d, email), null);
  for (const grant of [
    { ref: `deployment:${d.id}`, granteeScopeId: personalScope(email), permission: "write" as const },
    { ref: "deployment:missing", granteeScopeId: personalScope(email), permission: "read" as const },
    { ref: `deployment:${d.id}`, granteeScopeId: "org:default-org" as const, permission: "read" as const },
  ])
    await acl.grant(tenant, { ownerScopeId: personalScope("U1"), grantedBy: "U1", ...grant });
  assert.deepEqual(
    await allowed(email),
    { allowed: false },
    "write, dangling and org grants do not admit an app-only login",
  );
});

test("uniform app share accepts exact emails and enforces view-only outside the directory", async () => {
  const { deploy, acl } = makeDeploy();
  const app = createApp({
    advisoryLock: testAdvisoryLock(),
    deploy,
    acl,
    identity: createIdentityService(testMap(), { externalMembers: testMap() }),
    directory: createPostgresDirectoryStore(testDatabaseUrl()),
    auditLog: { record() {} },
  } as unknown as Parameters<typeof createApp>[0]);
  const d = await app.deploy({ ownerScopeId: personalScope("U1"), createdBy: "U1", entrypoint: "x", files: [] });
  const control = createControlService(app);
  const r = await control.shareArtifact(
    { type: "deploy", id: d.id, email: "Invitee@Example.com" },
    cap("U1"),
    approved,
  );
  assert.ok(r.ok, JSON.stringify(r));
  assert.equal(r.target.scope, personalScope("invitee@example.com"));
  const blocked = await control.shareArtifact(
    { type: "deploy", id: d.id, email: "invitee@example.com", permission: "write" },
    cap("U1"),
    approved,
  );
  assert.equal(blocked.ok, false);
  assert.deepEqual(await deploy.appGrantees(d.id), [
    { scope: personalScope("invitee@example.com"), permission: "read" },
  ]);
  const moved = await control.shareArtifact(
    { type: "deploy", id: d.id, email: "invitee@example.com", move: true },
    cap("U1"),
    approved,
  );
  assert.equal(moved.ok, false);
});

companyTest("new email grants send an app-specific invitation once; re-adds and revocations send nothing", async () => {
  const { deploy, acl } = makeDeploy();
  const sent: Array<{ to: string; subject: string; text: string; html: string }> = [];
  const app = createApp({
    advisoryLock: testAdvisoryLock(),
    deploy,
    acl,
    identity: createIdentityService(testMap(), { externalMembers: testMap() }),
    deployAppsDomain: "apps.example.com",
    inviteMailer: {
      async send(message: (typeof sent)[number]) {
        sent.push(message);
        return "message-id";
      },
    },
  } as unknown as Parameters<typeof createApp>[0]);
  const d = await app.deploy({
    ownerScopeId: personalScope("U1"),
    createdBy: "U1",
    entrypoint: "x",
    files: [],
    name: "status-page",
  });
  await app.setAppDisplayName(d.id, "Status <page>");
  const added = await callShare(app, cap("U1"), d.id, { email: "  Invitee@Example.com " });
  assert.equal(added.status, 200);
  assert.deepEqual(added.body.invitation, { emailSent: true, appUrl: "https://acme1-status-page.apps.example.com/" });
  assert.equal(sent.length, 1);
  assert.equal(sent[0]!.to, "invitee@example.com");
  assert.equal(sent[0]!.subject, "You've been invited to Status <page>");
  assert.match(sent[0]!.text, /Sign in using this email address \(invitee@example.com\)/);
  assert.match(sent[0]!.text, /https:\/\/acme1-status-page\.apps\.example\.com\//);
  assert.doesNotMatch(sent[0]!.text, /single-use|token=/);
  assert.match(sent[0]!.html, /Status &lt;page&gt;/);
  const repeated = await Promise.all(
    ["invitee@example.com", "INVITEE@example.com"].map((email) => callShare(app, cap("U1"), d.id, { email })),
  );
  assert.ok(repeated.every((r) => r.body.invitation.alreadyShared && !r.body.invitation.emailSent));
  assert.equal(sent.length, 1);
  await callShare(app, cap("U1"), d.id, { email: "invitee@example.com", access: "none" });
  assert.equal(sent.length, 1);
  const addedConcurrently = await Promise.all(
    ["other@example.com", "OTHER@example.com"].map((email) => callShare(app, cap("U1"), d.id, { email })),
  );
  assert.equal(addedConcurrently.filter((r) => r.body.invitation.emailSent).length, 1);
  assert.equal(sent.length, 2);
});

companyTest("failed invitation delivery leaves the grant and reports the failure and manual app link", async () => {
  for (const mailer of [
    undefined,
    {
      async send() {
        throw new Error("mail unavailable");
      },
    },
  ]) {
    const { deploy, acl } = makeDeploy();
    const app = createApp({
      advisoryLock: testAdvisoryLock(),
      deploy,
      acl,
      identity: createIdentityService(testMap(), { externalMembers: testMap() }),
      deployAppsDomain: "apps.example.com",
      inviteMailer: mailer,
    } as unknown as Parameters<typeof createApp>[0]);
    const d = await app.deploy({
      ownerScopeId: personalScope("U1"),
      createdBy: "U1",
      entrypoint: "x",
      files: [],
      name: "status-page",
    });
    const added = await callShare(app, cap("U1"), d.id, { email: "invitee@example.com" });
    assert.equal(added.status, 200);
    assert.equal(added.body.invitation.emailSent, false);
    assert.match(added.body.invitation.emailProblem, mailer ? /mail unavailable/ : /not configured/);
    assert.equal(added.body.invitation.appUrl, "https://acme1-status-page.apps.example.com/");
    assert.deepEqual(await deploy.appGrantees(d.id), [
      { scope: personalScope("invitee@example.com"), permission: "read" },
    ]);
  }
});

test("a company without an app handle gets no app link in the invitation and no email", async () => {
  const { deploy, acl } = makeDeploy();
  const sent: string[] = [];
  const app = createApp({
    advisoryLock: testAdvisoryLock(),
    deploy,
    acl,
    identity: createIdentityService(testMap(), { externalMembers: testMap() }),
    deployAppsDomain: "apps.example.com",
    inviteMailer: {
      async send(message: { to: string }) {
        sent.push(message.to);
        return "sent";
      },
    },
  } as unknown as Parameters<typeof createApp>[0]);
  const d = await app.deploy({
    ownerScopeId: personalScope("U1"),
    createdBy: "U1",
    entrypoint: "x",
    files: [],
    name: "status-page",
  });
  const added = await callShare(app, cap("U1"), d.id, { email: "invitee@example.com" });
  assert.equal(added.status, 200);
  assert.equal(added.body.invitation.emailSent, false);
  assert.equal(added.body.invitation.appUrl, undefined);
  assert.deepEqual(sent, []);
});

companyTest("uniform app share uses the same invitation sender", async () => {
  const { deploy, acl } = makeDeploy();
  const sent: string[] = [];
  const app = createApp({
    advisoryLock: testAdvisoryLock(),
    deploy,
    acl,
    identity: createIdentityService(testMap(), { externalMembers: testMap() }),
    directory: createPostgresDirectoryStore(testDatabaseUrl()),
    deployAppsDomain: "apps.example.com",
    inviteMailer: {
      async send(message: { to: string }) {
        sent.push(message.to);
        return "sent";
      },
    },
  } as unknown as Parameters<typeof createApp>[0]);
  const d = await app.deploy({ ownerScopeId: personalScope("U1"), createdBy: "U1", entrypoint: "x", files: [] });
  const result = await createControlService(app).shareArtifact(
    { type: "deploy", id: d.id, email: "invitee@example.com" },
    cap("U1"),
    approved,
  );
  assert.ok(result.ok, JSON.stringify(result));
  assert.equal(result.invitation?.emailSent, true);
  assert.deepEqual(sent, ["invitee@example.com"]);
});
