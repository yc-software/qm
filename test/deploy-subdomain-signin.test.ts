import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { ownerUrl, TEST_TENANT } from "./support/test-tenant.ts";
import { createPgPool } from "../src/persistence/pg-pool.ts";
import { onTenantLoad } from "../src/tenants/cache.ts";
import { loadTenantSettings } from "../src/tenants/settings.ts";
import { bindBootTenant } from "../src/tenants/boot.ts";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHmac } from "node:crypto";
import { request as httpRequest, createServer as createHttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import { createApp } from "../src/api/app.ts";
import { createInsecureTestServer } from "../src/api/server.ts";
import { createDeployStore } from "../src/deploy/deploy-store.ts";
import { createDeployService } from "../src/deploy/deploy-service.ts";
import { createAclStore } from "../src/acl/acl-store.ts";
import { createIdentityService } from "../src/identity/identity-service.ts";
import { PORTAL_IDENTITY_HEADER } from "../src/auth/portal-identity.ts";
import { portalSession } from "../src/deploy/viewer-session.ts";
import { scopeId, personalScope } from "../src/types.ts";
import type { FeatureFlagStore } from "../src/feature-flags.ts";
import { singleProcessDeps } from "./support/single-process.ts";
import { createPostgresDirectoryStore } from "../src/directory/postgres-directory-store.ts";
import { createPostgresUserStore } from "../src/identity/user-store.ts";
import { createPostgresSessionStore } from "../src/sessions/postgres-session-store.ts";
import { testDatabaseUrl, testDeployBackings, testMap } from "./support/test-database.ts";
import { createPostgresGrantStore } from "../src/acl/postgres-grant-store.ts";
import { orgId } from "../src/config.ts";
import { testCore } from "./support/build-app.ts";

let externalSharing = true;
const externalSharingOn = { enabled: async () => externalSharing } as unknown as FeatureFlagStore;

const auditLog = { record() {}, events: async () => [], tail: async () => [] };
const SESSION_SECRET = "portal-session-secret";
const LOGIN_URL = "https://portal.example.com";

function mintPortalSession(
  sub: string,
  expInSeconds = 3600,
  secret = SESSION_SECRET,
  appOnly?: true,
  tenant?: string,
): string {
  const key = createHmac("sha256", secret).update("portal.session.v1").digest();
  const now = Math.floor(Date.now() / 1000);
  const body = Buffer.from(
    JSON.stringify({
      k: "session",
      sub,
      org: orgId(),
      iat: now,
      exp: now + expInSeconds,
      ...(appOnly ? { appOnly } : {}),
      ...(tenant ? { t: tenant } : {}),
    }),
  ).toString("base64url");
  const sig = createHmac("sha256", key).update(body).digest("base64url");
  return `${body}.${sig}`;
}

test("portalSession: verifies, and rejects tampering, expiry, wrong kind, wrong secret", () => {
  const good = mintPortalSession("alice@example.com");
  assert.deepEqual(portalSession(`portal_session=${good}`, SESSION_SECRET), {
    sub: "alice@example.com",
    appOnly: false,
  });
  assert.deepEqual(portalSession(`other=1; portal_session=${good}; x=2`, SESSION_SECRET), {
    sub: "alice@example.com",
    appOnly: false,
  });
  assert.deepEqual(portalSession(`portal_session=${good}x`, SESSION_SECRET), null, "tampered signature");
  assert.deepEqual(
    portalSession(`portal_session=junk; portal_session=${good}`, SESSION_SECRET),
    { sub: "alice@example.com", appOnly: false },
    "an app's junk same-named cookie cannot shadow the real session",
  );
  assert.deepEqual(portalSession(`portal_session=${good}`, "other-secret"), null, "wrong secret");
  assert.deepEqual(
    portalSession(`portal_session=${mintPortalSession("alice@example.com", -10)}`, SESSION_SECRET),
    null,
    "expired",
  );
  assert.deepEqual(portalSession(undefined, SESSION_SECRET), null);
  assert.deepEqual(portalSession("portal_session=", SESSION_SECRET), null);
  const key = createHmac("sha256", SESSION_SECRET).update("portal.session.v1").digest();
  const nowSec = Math.floor(Date.now() / 1000);
  const okBase = { k: "session", sub: "alice@example.com", org: orgId(), iat: nowSec, exp: nowSec + 60 };
  for (const bad of [
    { k: "impersonate", sub: "eve", exp: nowSec + 60 },
    { ...okBase, org: "other-org" },
    { ...okBase, iat: 1 },
    { ...okBase, t: "bad" },
  ]) {
    const b = Buffer.from(JSON.stringify(bad)).toString("base64url");
    assert.equal(
      portalSession(`portal_session=${b}.${createHmac("sha256", key).update(b).digest("base64url")}`, SESSION_SECRET),
      null,
    );
  }
  const tid = "00000000-0000-4000-8000-00000000000a";
  assert.deepEqual(
    portalSession(
      `portal_session=${mintPortalSession("alice@example.com", 3600, SESSION_SECRET, undefined, tid)}`,
      SESSION_SECRET,
    ),
    { sub: "alice@example.com", appOnly: false, t: tid },
  );
});

test("forwarded app hosts fail closed before core routes when gateway configuration is absent", async () => {
  for (const config of [
    {},
    { deployAppsDomain: "apps.example.com" },
    { deployAppsDomain: "apps.example.com", deployGateSecret: "gate" },
  ]) {
    const server = createInsecureTestServer({} as Parameters<typeof createInsecureTestServer>[0], {
      ...testCore(),
      ...config,
    });
    server.listen(0);
    try {
      const result = await httpGet((server.address() as AddressInfo).port, "/healthz", {
        Host: "app.other.example.com",
        "x-qm-app-host": "1",
      });
      assert.equal(result.status, "deployGateSecret" in config ? 404 : 503);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }
});

function httpGet(
  port: number,
  path: string,
  headers: Record<string, string>,
): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: string }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: "localhost", port, path, method: "GET", headers }, (res) => {
      let body = "";
      res.on("data", (c) => (body += c));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
    });
    req.on("error", reject);
    req.end();
  });
}

test("app sign-in uses the configured entry, or the portal handoff when multitenant, keeping the return address", async () => {
  const server = createInsecureTestServer(
    {
      tenantFor: async () => TEST_TENANT,
      getApp: async () => null,
    } as unknown as Parameters<typeof createInsecureTestServer>[0],
    {
      ...testCore(),
      deployAppsDomain: "apps.example.com",
      deployGateSecret: "gate",
      deployAppsSessionSecret: SESSION_SECRET,
      deployAppsLoginUrl: LOGIN_URL,
      deployAppsLoginPath: "/auth/trusted/login",
    },
  );
  server.listen(0);
  try {
    const back = encodeURIComponent("https://counter.apps.example.com/counter?x=1&dpl_signin=1");
    const signIn = async () =>
      (
        await httpGet((server.address() as AddressInfo).port, "/counter?x=1", {
          Host: "counter.apps.example.com",
          Accept: "text/html",
        })
      ).headers.location;
    assert.equal(await signIn(), `${LOGIN_URL}/auth/trusted/login?returnTo=${back}`);
    await bindBootTenant(async () => undefined);
    assert.equal(await signIn(), `${LOGIN_URL}/auth/host?to=${back}`);
  } finally {
    await bindBootTenant(async () => TEST_TENANT);
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

function httpPost(
  port: number,
  path: string,
  headers: Record<string, string>,
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: "localhost", port, path, method: "POST", headers }, (res) => {
      let body = "";
      res.on("data", (c) => (body += c));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
    });
    req.on("error", reject);
    req.end();
  });
}

test("subdomain ingress: portal sign-in admits the owner, denies strangers, bounces the signed-out", async () => {
  let upstreamCookie: string | undefined = "unset";
  let upstreamIdentity: string | undefined = "unset";
  let upstreamUrl = "";
  const upstream = createHttpServer((req, res) => {
    upstreamCookie = req.headers.cookie as string | undefined;
    upstreamIdentity = req.headers[PORTAL_IDENTITY_HEADER] as string | undefined;
    upstreamUrl = req.url ?? "";
    res.writeHead(200, {
      "content-type": "text/plain",
      "set-cookie": ["portal_session=evil; Domain=example.com; Path=/", "dpl_access=evil", "app_pref=ok"],
    });
    res.end("UPSTREAM OK");
  });
  upstream.listen(0);
  const upstreamPort = (upstream.address() as AddressInfo).port;

  const backings = testDeployBackings();
  const deployStore = createDeployStore(backings);
  const deploy = createDeployService({
    ...singleProcessDeps(),
    externalSharingAllowed: async () => true,
    deployStore,
    provider: {
      profile: { managedScaleToZero: false },
      apply: async () => ({ host: "127.0.0.1", port: upstreamPort }),
      destroy: async () => {},
    },
    auditLog,
    acl: createAclStore(createPostgresGrantStore(testDatabaseUrl())),
    deployDir: mkdtempSync(join(tmpdir(), "signin-")),
  });
  const app = createApp({
    deploy,
    acl: createAclStore(createPostgresGrantStore(testDatabaseUrl())),
    directory: createPostgresDirectoryStore(testDatabaseUrl()),
    sessions: createPostgresSessionStore(backings.databaseUrl),
    identity: createIdentityService(testMap(), { externalMembers: testMap() }),
  } as unknown as Parameters<typeof createApp>[0]);
  await app.deploy({
    ownerScopeId: scopeId("personal", "alice@example.com"),
    createdBy: "alice@example.com",
    entrypoint: "x",
    files: [],
    name: "mysite",
  });
  const deliveries: { destination: unknown; text: string; idempotencyKey: string }[] = [];
  (app as unknown as Record<string, unknown>).enqueueDelivery = async (input: (typeof deliveries)[number]) => {
    deliveries.push(input);
  };
  const mallory = "oidc:issuer-hash:mallory-subject";
  const users = createPostgresUserStore(testDatabaseUrl());
  await users.setDisplayName(mallory, "Mallory Example");
  const server = createInsecureTestServer(app, {
    ...testCore(),
    users,
    featureFlags: externalSharingOn,
    deployAppsDomain: "apps.example.com",
    deployGateSecret: "gate-secret",
    deployAppsSessionSecret: SESSION_SECRET,
    deployAppsLoginUrl: LOGIN_URL,
  });
  server.listen(0);
  const port = (server.address() as AddressInfo).port;
  const host = "mysite.apps.example.com";

  try {
    const browser = await httpGet(port, "/consultants?x=1", { Host: host, Accept: "text/html,*/*" });
    assert.equal(browser.status, 302, "signed-out browser is bounced to sign-in");
    assert.equal(
      browser.headers.location,
      `${LOGIN_URL}/auth/login?returnTo=${encodeURIComponent("https://mysite.apps.example.com/consultants?x=1&dpl_signin=1")}`,
    );

    const stillSignedOut = await httpGet(port, "/consultants?x=1&dpl_signin=1", { Host: host, Accept: "text/html" });
    assert.equal(
      stillSignedOut.status,
      401,
      "coming back from sign-in still signed-out is an error page, not another bounce",
    );
    assert.match(stillSignedOut.body, /Sign-in didn&#39;t reach this app|Sign-in didn't reach this app/);

    const xhr = await httpGet(port, "/api/data", { Host: host, Accept: "application/json" });
    assert.equal(xhr.status, 401, "a non-HTML request never gets a login redirect");
    assert.match(xhr.body, /loginUrl/, "…but is told where sign-in lives");

    await app.setAppPublic("mysite", true, { createdBy: "alice@example.com", signOff: async () => true });
    const publicVisitor = await httpGet(port, "/consultants?x=1", { Host: host, Accept: "text/html,*/*" });
    assert.equal(publicVisitor.status, 200, "a public app is reachable without a portal session");
    assert.equal(publicVisitor.body, "UPSTREAM OK");
    assert.equal(upstreamCookie, undefined, "an anonymous request forwards no gateway cookies");
    assert.equal(upstreamIdentity, undefined, "an anonymous request forwards no viewer identity");

    const signedInPublicVisitor = await httpGet(port, "/consultants", {
      Host: host,
      Accept: "text/html",
      Cookie: `portal_session=${mintPortalSession("mallory@example.com")}`,
    });
    assert.equal(signedInPublicVisitor.status, 200);
    assert.equal(
      upstreamIdentity,
      undefined,
      "a link-only public visitor stays anonymous even when a portal session cookie is present",
    );
    externalSharing = false;
    const lockedDown = await httpGet(port, "/consultants?x=1", { Host: host, Accept: "text/html,*/*" });
    assert.equal(lockedDown.status, 302, "with external sharing off, a stored public link requires sign-in");
    const lockedXhr = await httpGet(port, "/api/data", { Host: host, Accept: "application/json" });
    assert.equal(lockedXhr.status, 401);
    externalSharing = true;
    await app.setAppPublic("mysite", false, { createdBy: "alice@example.com", signOff: async () => true });

    const backFromLogin = await httpGet(port, "/consultants?x=1&dpl_signin=1", {
      Host: host,
      Accept: "text/html",
      Cookie: `portal_session=${mintPortalSession("alice@example.com")}`,
    });
    assert.equal(backFromLogin.status, 302, "landing back from sign-in redirects to the clean URL");
    assert.equal(backFromLogin.headers.location, "/consultants?x=1", "the dpl_signin marker leaves the address bar");

    const owner = await httpGet(port, "/consultants?x=1", {
      Host: host,
      Accept: "text/html",
      Cookie: `portal_session=${mintPortalSession("alice@example.com")}`,
    });
    assert.equal(owner.status, 200, "the signed-in owner reaches the app with no capability link");
    assert.equal(owner.body, "UPSTREAM OK");
    const sealedFor = (tenant: string) =>
      httpGet(port, "/consultants?x=1", {
        Host: host,
        Accept: "text/html",
        Cookie: `portal_session=${mintPortalSession("alice@example.com", 3600, SESSION_SECRET, undefined, tenant)}`,
      });
    assert.equal((await sealedFor(TEST_TENANT)).status, 200, "a session sealed for this tenant reaches the app");
    assert.equal((await sealedFor(randomUUID())).status, 404, "a session sealed for another tenant does not");
    assert.equal(upstreamCookie, undefined, "the portal session cookie never reaches the app");
    assert.equal(upstreamUrl, "/consultants?x=1", "the app sees the clean URL");
    for (const origin of ["https://sibling.apps.example.com", "https://portal.example.com", "null"]) {
      const denied = await httpPost(port, "/api/update", {
        Host: host,
        Cookie: `portal_session=${mintPortalSession("alice@example.com")}`,
        Origin: origin,
      });
      assert.equal(denied.status, 403);
    }
    const sameApp = await httpPost(port, "/api/update", {
      Host: host,
      Cookie: `portal_session=${mintPortalSession("alice@example.com")}`,
      Origin: `https://${host}`,
      "Sec-Fetch-Site": "same-origin",
    });
    assert.equal(sameApp.status, 200);
    for (const site of ["same-site", "cross-site"]) {
      const denied = await httpPost(port, "/api/update", {
        Host: host,
        Cookie: `portal_session=${mintPortalSession("alice@example.com")}`,
        "Sec-Fetch-Site": site,
      });
      assert.equal(denied.status, 403);
    }
    const ownerSetCookies = ([] as string[]).concat(owner.headers["set-cookie"] ?? []);
    assert.deepEqual(
      ownerSetCookies,
      ["app_pref=ok"],
      "an app cannot set or clear the gateway's cookies on the visitor",
    );

    const stranger = await httpGet(port, "/consultants", {
      Host: host,
      Accept: "text/html",
      Cookie: `portal_session=${mintPortalSession(mallory)}`,
    });
    assert.equal(stranger.status, 403, "a signed-in stranger is denied");
    assert.match(stranger.body, /hasn&#39;t been shared with you|hasn't been shared with you/);
    assert.match(stranger.body, /signed in as <b>Mallory Example<\/b>/);
    assert.match(String(stranger.headers["content-type"]), /text\/html/, "denial is a friendly page, not bare JSON");

    const strangerXhr = await httpGet(port, "/consultants", {
      Host: host,
      Accept: "application/json",
      Cookie: `portal_session=${mintPortalSession(mallory)}`,
    });
    assert.equal(strangerXhr.status, 403, "non-HTML denial stays JSON");

    assert.match(stranger.body, /Request access/, "the denial page offers a request-access button");
    const asked = await httpPost(port, "/__claw__/request-access", {
      Host: host,
      Cookie: `portal_session=${mintPortalSession(mallory)}`,
    });
    assert.equal(asked.status, 200, "a denied visitor can ask the owner for access");
    const again = await httpPost(port, "/__claw__/request-access", {
      Host: host,
      Cookie: `portal_session=${mintPortalSession(mallory)}`,
    });
    assert.equal(again.status, 200, "asking twice is idempotent, not an error");
    assert.equal(deliveries.length, 2, "both posts enqueue (the outbox dedupes by idempotency key)");
    assert.equal(deliveries[0]!.idempotencyKey, deliveries[1]!.idempotencyKey, "same visitor+app+day dedupes");
    assert.match(deliveries[0]!.text, /^Mallory Example is asking .*personal:oidc:issuer-hash:mallory-subject\./);
    assert.match(deliveries[0]!.text, /mysite/);
    assert.deepEqual(deliveries[0]!.destination, {
      type: "principal",
      target: "alice@example.com",
      audienceScopeId: personalScope("alice@example.com"),
      onBehalfOf: mallory,
      deploymentAccess: { deploymentId: (await app.getApp("mysite"))!.id, requesterId: mallory },
    });

    const signedOutAsk = await httpPost(port, "/__claw__/request-access", { Host: host });
    assert.equal(signedOutAsk.status, 401, "a signed-out visitor cannot send access requests");

    const forged = await httpGet(port, "/consultants", {
      Host: host,
      Accept: "text/html",
      Cookie: `portal_session=${mintPortalSession("alice@example.com", 3600, "wrong-secret")}`,
    });
    assert.equal(forged.status, 302, "a forged session is just a signed-out visitor");

    const crafted = await httpGet(port, "//evil.com?dpl_signin=1", {
      Host: host,
      Accept: "text/html",
      Cookie: `portal_session=${mintPortalSession("alice@example.com")}`,
    });
    assert.equal(crafted.status, 302);
    assert.equal(crafted.headers.location, "/", "a scheme-relative pathname never enters a gateway redirect");
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
  }
});

test("org-wide app access admits only signed-in org members", async () => {
  const upstream = createHttpServer((_req, res) => res.end("UPSTREAM OK"));
  upstream.listen(0);
  const backings = testDeployBackings();
  const acl = createAclStore(createPostgresGrantStore(testDatabaseUrl()));
  const identity = createIdentityService(testMap(), { externalMembers: testMap() });
  const deploy = createDeployService({
    ...singleProcessDeps(),
    externalSharingAllowed: async () => false,
    deployStore: createDeployStore(backings),
    provider: {
      profile: { managedScaleToZero: false },
      apply: async () => ({ host: "127.0.0.1", port: (upstream.address() as AddressInfo).port }),
      destroy: async () => {},
    },
    auditLog,
    acl,
    deployDir: mkdtempSync(join(tmpdir(), "org-access-")),
  });
  const app = createApp({
    deploy,
    acl,
    directory: createPostgresDirectoryStore(testDatabaseUrl()),
    sessions: createPostgresSessionStore(backings.databaseUrl),
    identity,
  } as unknown as Parameters<typeof createApp>[0]);
  const d = await app.deploy({
    ownerScopeId: scopeId("personal", "alice@example.com"),
    createdBy: "alice@example.com",
    entrypoint: "x",
    files: [],
    name: "teamsite",
  });
  const server = createInsecureTestServer(app, {
    ...testCore(),
    featureFlags: { enabled: async () => false } as unknown as FeatureFlagStore,
    identity,
    deployAppsDomain: "apps.example.com",
    deployGateSecret: "gate-secret",
    deployAppsSessionSecret: SESSION_SECRET,
    deployAppsLoginUrl: LOGIN_URL,
  });
  server.listen(0);
  const port = (server.address() as AddressInfo).port;
  const owner = createPgPool(ownerUrl(backings.databaseUrl).toString());
  const appPool = createPgPool(backings.databaseUrl);
  const stopLoad = onTenantLoad(() => loadTenantSettings(appPool));
  const visit = (cookieFor?: string, appOnly?: true) =>
    httpGet(port, "/", {
      Host: "orgsite-teamsite.apps.example.com",
      Accept: "application/json",
      ...(cookieFor ? { Cookie: `portal_session=${mintPortalSession(cookieFor, 3600, SESSION_SECRET, appOnly)}` } : {}),
    });
  try {
    await owner.q(`UPDATE tenants SET settings = settings || '{"handle":"orgsite"}'::jsonb WHERE id = $1`, [
      TEST_TENANT,
    ]);
    assert.equal((await visit("bob@example.com")).status, 403, "restricted: a signed-in member without a grant");
    await app.shareApp(d.id, scopeId("org", "acme"), "read", { createdBy: "alice@example.com" });
    assert.equal((await visit()).status, 401, "org access still requires sign-in");
    assert.equal((await visit("bob@example.com")).status, 200, "any signed-in org member can open it");
    assert.equal((await visit("guest@partner.test", true)).status, 403, "an app-only outside session is not the org");
    await identity.deactivate("carol@example.com", "directory-sync");
    assert.equal((await visit("carol@example.com")).status, 403, "someone who left the org is not the org");
    await app.shareApp(d.id, scopeId("org", "acme"), null, { createdBy: "alice@example.com" });
    assert.equal((await visit("bob@example.com")).status, 403, "back to restricted closes it");
    const hostTenant = `SELECT qm_tenant_for_app_host($1)::text AS tenant`;
    assert.deepEqual(await owner.q(hostTenant, ["orgsite-teamsite"]), [{ tenant: TEST_TENANT }]);
    assert.deepEqual(await owner.q(hostTenant, ["teamsite"]), [{ tenant: TEST_TENANT }]);
    await owner.q(`UPDATE tenants SET settings = settings - 'handle' WHERE id = $1`, [TEST_TENANT]);
    assert.deepEqual(
      await owner.q(hostTenant, ["teamsite"]),
      [{ tenant: TEST_TENANT }],
      "an app name owned by one company keeps its legacy app host",
    );
    assert.deepEqual(await owner.q(hostTenant, ["nosuchsite"]), [{ tenant: null }]);
    assert.deepEqual(await owner.q(hostTenant, ["orgsite-teamsite"]), [{ tenant: null }]);
  } finally {
    await owner.q(`UPDATE tenants SET settings = settings - 'handle' WHERE id = $1`, [TEST_TENANT]);
    stopLoad();
    await owner.close();
    await appPool.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
  }
});

test("subdomain ingress: without the session config the domain has no door — a 503, not a bounce", async () => {
  const backings = testDeployBackings();
  const site = `nosession${randomUUID().slice(0, 8)}`;
  const deployStore = createDeployStore(backings);
  const deploy = createDeployService({
    ...singleProcessDeps(),
    externalSharingAllowed: async () => true,
    deployStore,
    provider: {
      profile: { managedScaleToZero: false },
      apply: async () => ({ host: "127.0.0.1", port: 1 }),
      destroy: async () => {},
    },
    auditLog,
    acl: createAclStore(createPostgresGrantStore(testDatabaseUrl())),
    deployDir: mkdtempSync(join(tmpdir(), "signin-off-")),
  });
  const app = createApp({
    deploy,
    acl: createAclStore(createPostgresGrantStore(testDatabaseUrl())),
    directory: createPostgresDirectoryStore(testDatabaseUrl()),
    sessions: createPostgresSessionStore(backings.databaseUrl),
    identity: createIdentityService(testMap(), { externalMembers: testMap() }),
  } as unknown as Parameters<typeof createApp>[0]);
  await app.deploy({
    ownerScopeId: scopeId("personal", "alice@example.com"),
    createdBy: "alice@example.com",
    entrypoint: "x",
    files: [],
    name: site,
  });
  const server = createInsecureTestServer(app, {
    ...testCore(),
    featureFlags: externalSharingOn,
    deployAppsDomain: "apps.example.com",
    deployGateSecret: "gate-secret",
  });
  server.listen(0);
  const port = (server.address() as AddressInfo).port;
  try {
    const r = await httpGet(port, "/", {
      Host: `${site}.apps.example.com`,
      Accept: "text/html",
      Cookie: `portal_session=${mintPortalSession("alice@example.com")}`,
    });
    assert.equal(
      r.status,
      503,
      "no session secret ⇒ sign-in cannot work; surface the misconfiguration, not a dead-end bounce",
    );
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
