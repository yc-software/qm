import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer as createHttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import { createInsecureTestServer, createServer } from "../src/api/server.ts";
import type { DeployEndpoint, DeployProvider } from "../src/deploy/deploy-provider.ts";
import { scopeId } from "../src/types.ts";
import { verifyPortalIdentity, PORTAL_IDENTITY_HEADER } from "../src/auth/portal-identity.ts";
import { viewerIdentityKey } from "../src/deploy/access-token.ts";
import type { AuditEvent } from "../src/audit/audit-log.ts";
import { testDatabaseUrl } from "./support/test-database.ts";
import { seal } from "../plugins/chassis/src/sealed.ts";
import { deriveKey } from "../plugins/portal/src/session.ts";
import { createPostgresReplayDedupe } from "../src/auth/replay-dedupe.ts";
import { orgId } from "../src/config.ts";
import { testCore } from "./support/build-app.ts";
import { httpGet, testDeployApp, testDeployService } from "./support/deploy-service.ts";

const audits: Array<(e: AuditEvent) => void> = [];
const onceKeys = new Set<string>();
const auditLog = {
  record(_t: unknown, e: AuditEvent) {
    for (const fn of audits) fn(e);
  },
  async recordOnce(_t: unknown, key: string, e: AuditEvent) {
    if (onceKeys.has(key)) return;
    onceKeys.add(key);
    for (const fn of audits) fn(e);
  },
  events: async () => [],
  tail: async () => [],
};
const SESSION_SECRET = "portal-session-secret";
const SESSION_DEPS = {
  deployAppsSessionSecret: SESSION_SECRET,
  deployAppsLoginUrl: "https://portal.example.com",
} as const;

function mintPortalSession(sub: string): string {
  const iat = Math.floor(Date.now() / 1000);
  return seal(
    { k: "session", sub, org: orgId(), iat, exp: iat + 3600 },
    deriveKey(SESSION_SECRET, "portal.session.v1"),
  );
}

test("reachApp: a provider's resolveEndpoint refreshes (and persists) the live endpoint", async () => {
  let applies = 0;
  let resolved: DeployEndpoint | null = null;
  const provider: DeployProvider = {
    profile: { managedScaleToZero: true },
    apply: async () => {
      applies++;
      return { host: "stored", port: 443, tls: true };
    },
    resolveEndpoint: async () => resolved,
    destroy: async () => {},
  };
  const { deploy, deployStore } = testDeployService({ provider, auditLog });
  const d = await deploy.deploy({
    ownerScopeId: scopeId("org", "default-org"),
    createdBy: "U1",
    entrypoint: "x",
    files: [],
  });
  assert.equal(applies, 1);

  resolved = { host: "warm", port: 443, tls: true, proxyHeaders: { "X-aws-proxy-auth": "fresh" } };
  const reach = await deploy.reachApp(d.id, "U-any");
  assert.equal(reach.status, "ok");
  assert.equal(reach.status === "ok" && reach.endpoint.host, "warm", "the refreshed endpoint is returned");
  assert.equal(applies, 1, "a warm refresh does not re-apply");
  assert.equal(
    (await deployStore.get(d.id))!.endpoint!.proxyHeaders!["X-aws-proxy-auth"],
    "fresh",
    "the refreshed endpoint is persisted",
  );
});

test("reachApp: a null resolveEndpoint re-applies the current version from source", async () => {
  let applies = 0;
  const provider: DeployProvider = {
    profile: { managedScaleToZero: true },
    apply: async () => {
      applies++;
      return { host: `body-${applies}`, port: 443, tls: true };
    },
    resolveEndpoint: async () => null,
    destroy: async () => {},
  };
  const { deploy } = testDeployService({ provider, auditLog });
  const d = await deploy.deploy({
    ownerScopeId: scopeId("org", "default-org"),
    createdBy: "U1",
    entrypoint: "x",
    files: [],
  });
  assert.equal(applies, 1);

  const reach = await deploy.reachApp(d.id, "U-any");
  assert.equal(reach.status, "ok");
  assert.equal(applies, 2, "a gone body triggers a re-apply");
  assert.equal(reach.status === "ok" && reach.endpoint.host, "body-2", "the freshly re-applied endpoint is served");
});

test("reachApp: a provider without resolveEndpoint returns the frozen stored endpoint", async () => {
  const provider: DeployProvider = {
    profile: { managedScaleToZero: false },
    apply: async () => ({ host: "frozen", port: 9000 }),
    destroy: async () => {},
  };
  const { deploy } = testDeployService({ provider, auditLog });
  const d = await deploy.deploy({
    ownerScopeId: scopeId("org", "default-org"),
    createdBy: "U1",
    entrypoint: "x",
    files: [],
  });
  const reach = await deploy.reachApp(d.id, "U-any");
  assert.equal(reach.status === "ok" && reach.endpoint.host, "frozen");
});

test("subdomain ingress: a capability link grants nothing — reach is the ACL alone", async () => {
  const denials: AuditEvent[] = [];
  audits.push((e) => {
    if (e.action === "app.reach_denied") denials.push(e);
  });
  const upstream = createHttpServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/plain" });
    res.end("UPSTREAM OK");
  });
  upstream.listen(0);
  const upstreamPort = (upstream.address() as AddressInfo).port;

  const app = testDeployApp(upstreamPort, auditLog);
  await app.deploy({
    ownerScopeId: scopeId("personal", "U1"),
    createdBy: "U1",
    entrypoint: "x",
    files: [],
    name: "mysite",
  });
  const server = createInsecureTestServer(app, {
    ...testCore(),
    deployAppsDomain: "apps.example.com",
    deployGateSecret: "gate-secret",
    auditLog,
    ...SESSION_DEPS,
  });
  server.listen(0);
  const port = (server.address() as AddressInfo).port;
  const host = "mysite.apps.example.com";

  try {
    const anon = await httpGet(port, "/", { Host: host });
    assert.equal(anon.status, 401, "anonymous ⇒ sign-in required");

    const staleLink = await httpGet(port, "/?access=any-old-token&x=1", { Host: host, Accept: "text/html" });
    assert.equal(staleLink.status, 302, "a stale ?access= link is swallowed, not honoured");
    assert.equal(staleLink.headers.location, "/?x=1", "the token leaves the URL; nothing else is lost");
    assert.ok(!String(staleLink.headers["set-cookie"] ?? "").includes("dpl_access"), "no access cookie is minted");

    const staleCookie = await httpGet(port, "/", { Host: host, Cookie: "dpl_access=any-old-token" });
    assert.equal(staleCookie.status, 401, "a dpl_access cookie from an old link grants nothing");

    const owner = await httpGet(port, "/", { Host: host, Cookie: `portal_session=${mintPortalSession("U1")}` });
    assert.equal(owner.status, 200, "a signed-in person the ACL allows is proxied");
    assert.equal(owner.body, "UPSTREAM OK");

    const stranger = await httpGet(port, "/", { Host: host, Cookie: `portal_session=${mintPortalSession("U9")}` });
    assert.equal(stranger.status, 403, "a signed-in stranger is denied by the ACL");

    await httpGet(port, "/", { Host: host, Cookie: `portal_session=${mintPortalSession("U9")}` });

    const unknownSlug = await httpGet(port, "/", {
      Host: "nope.apps.example.com",
      Cookie: `portal_session=${mintPortalSession("U1")}`,
    });
    assert.equal(unknownSlug.status, 404, "a session on a non-existent app is a 404");

    assert.deepEqual(
      denials.map((e) => [e.principalId, e.resource, e.status, e.scopeLabel]),
      [["U9", "mysite", "denied", scopeId("personal", "U1")]],
      "one row per person+app+hour, filed under the app's OWNER scope; not_found is never audited",
    );
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
  }
});

test("subdomain ingress: an upstream 429 opens a shield that stops re-dialing the throttled app", async () => {
  let upstreamHits = 0;
  const upstream = createHttpServer((_req, res) => {
    upstreamHits++;
    res.writeHead(429, { "retry-after": "1" });
    res.end();
  });
  upstream.listen(0);
  const upstreamPort = (upstream.address() as AddressInfo).port;

  const app = testDeployApp(upstreamPort, auditLog);
  await app.deploy({
    ownerScopeId: scopeId("personal", "U1"),
    createdBy: "U1",
    entrypoint: "x",
    files: [],
    name: "throttled",
  });
  const server = createInsecureTestServer(app, {
    ...testCore(),
    deployAppsDomain: "apps.example.com",
    deployGateSecret: "gate-secret",
    ...SESSION_DEPS,
  });
  server.listen(0);
  const port = (server.address() as AddressInfo).port;
  const host = "throttled.apps.example.com";
  const cookie = `portal_session=${mintPortalSession("U1")}`;

  try {
    const first = await httpGet(port, "/", { Host: host, Cookie: cookie });
    assert.equal(first.status, 429, "the upstream throttle reaches the visitor");
    const second = await httpGet(port, "/", { Host: host, Cookie: cookie });
    assert.equal(second.status, 429, "the shield answers throttled too");
    assert.ok(second.headers["retry-after"], "the shield tells clients when to come back");
    assert.equal(upstreamHits, 1, "a throttled app is not re-dialed while the shield is up");
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
  }
});

test("subdomain ingress: an app's own 429 (with a body) passes through without arming the shield", async () => {
  let upstreamHits = 0;
  const upstream = createHttpServer((_req, res) => {
    upstreamHits++;
    res.writeHead(429, { "content-type": "application/json", "retry-after": "60" });
    res.end(JSON.stringify({ error: "slow down" }));
  });
  upstream.listen(0);
  const upstreamPort = (upstream.address() as AddressInfo).port;

  const app = testDeployApp(upstreamPort, auditLog);
  await app.deploy({
    ownerScopeId: scopeId("personal", "U1"),
    createdBy: "U1",
    entrypoint: "x",
    files: [],
    name: "ratelimited",
  });
  const server = createInsecureTestServer(app, {
    ...testCore(),
    deployAppsDomain: "apps.example.com",
    deployGateSecret: "gate-secret",
    ...SESSION_DEPS,
  });
  server.listen(0);
  const port = (server.address() as AddressInfo).port;
  const host = "ratelimited.apps.example.com";
  const cookie = `portal_session=${mintPortalSession("U1")}`;

  try {
    const first = await httpGet(port, "/", { Host: host, Cookie: cookie });
    assert.equal(first.status, 429);
    const second = await httpGet(port, "/", { Host: host, Cookie: cookie });
    assert.equal(second.status, 429);
    assert.equal(
      second.body,
      JSON.stringify({ error: "slow down" }),
      "the app's own rate-limit response reaches the visitor",
    );
    assert.equal(upstreamHits, 2, "an app-emitted 429 must not suppress the app for other visitors");
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
  }
});

test("subdomain ingress: a non-apps Host is not gated (normal routing proceeds)", async () => {
  const app = testDeployApp(1, auditLog);
  const server = createInsecureTestServer(app, {
    ...testCore(),
    deployAppsDomain: "apps.example.com",
    deployGateSecret: "gate-secret",
  });
  server.listen(0);
  const port = (server.address() as AddressInfo).port;
  try {
    const r = await httpGet(port, "/nope", { Host: "agent.internal.example.com" });
    assert.notEqual(r.status, 401, "a normal host must not hit the subdomain gate");
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("subdomain ingress: the gateway vouches for the verified viewer with a per-deployment identity header", async () => {
  const seen: Array<Record<string, string | string[] | undefined>> = [];
  const upstream = createHttpServer((req, res) => {
    seen.push({ ...req.headers });
    res.end("UPSTREAM OK");
  });
  upstream.listen(0);
  const upstreamPort = (upstream.address() as AddressInfo).port;

  const app = testDeployApp(upstreamPort, auditLog);
  const d = await app.deploy({
    ownerScopeId: scopeId("personal", "U1"),
    createdBy: "U1",
    entrypoint: "x",
    files: [],
    name: "idsite",
  });
  const signingSecret = "s".repeat(64);
  const server = createServer(app, {
    ...testCore(),
    replayDedupe: createPostgresReplayDedupe(testDatabaseUrl()),
    signingSecret,
    deployAppsDomain: "apps.example.com",
    deployGateSecret: "gate-secret",
    auditLog,
    ...SESSION_DEPS,
  });
  server.listen(0);
  const port = (server.address() as AddressInfo).port;
  const host = "idsite.apps.example.com";

  try {
    const res = await httpGet(port, "/", {
      Host: host,
      Cookie: `portal_session=${mintPortalSession("U1")}`,
      [PORTAL_IDENTITY_HEADER]: "forged-by-client",
    });
    assert.equal(res.status, 200);
    const tok = seen[0]![PORTAL_IDENTITY_HEADER];
    assert.equal(typeof tok, "string", "the viewer identity header reaches the app");
    assert.notEqual(tok, "forged-by-client", "a client-supplied copy never transits the gateway");
    const claims = await verifyPortalIdentity(String(tok), viewerIdentityKey(signingSecret, d.id), Date.now());
    assert.equal(claims?.p, "U1", "the token verifies with the app's own per-deployment key and names the viewer");
    assert.equal(
      await verifyPortalIdentity(String(tok), viewerIdentityKey(signingSecret, "other-deployment"), Date.now()),
      null,
      "another app's key rejects it — no cross-app reuse",
    );
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
  }
});

test("subdomain ingress: the SameSite=None twin is honoured only for framed requests to embeddable apps", async () => {
  const upstream = createHttpServer((req, res) => {
    if (req.url?.startsWith("/xfo")) res.setHeader("x-frame-options", "DENY");
    res.writeHead(200, { "content-type": "text/plain" });
    res.end(`cookie=${req.headers.cookie ?? ""}`);
  });
  upstream.listen(0);
  const app = testDeployApp((upstream.address() as AddressInfo).port, auditLog);
  const d = await app.deploy({
    ownerScopeId: scopeId("personal", "U1"),
    createdBy: "U1",
    entrypoint: "x",
    files: [],
    name: "framed",
  });
  const server = createInsecureTestServer(app, {
    ...testCore(),
    deployAppsDomain: "apps.example.com",
    deployGateSecret: "gate-secret",
    auditLog,
    ...SESSION_DEPS,
  });
  server.listen(0);
  const port = (server.address() as AddressInfo).port;
  const host = "framed.apps.example.com";
  const twin = `portal_session_x=${mintPortalSession("U1")}`;
  const frameDoc = { "Sec-Fetch-Dest": "iframe", "Sec-Fetch-Site": "cross-site" };

  try {
    const notOptedIn = await httpGet(port, "/", { Host: host, Cookie: twin, ...frameDoc });
    assert.equal(notOptedIn.status, 401, "an app that has not opted in never honours the twin");
    assert.ok(!String(notOptedIn.headers["content-security-policy"] ?? "").includes("frame-ancestors"));

    await app.setAppEmbedAncestors(d.id, ["https://internal.example.com", "https://mail.google.com"]);

    const framed = await httpGet(port, "/", { Host: host, Cookie: twin, ...frameDoc });
    assert.equal(framed.status, 200, "the frame document authenticates with the twin");
    assert.match(
      String(framed.headers["content-security-policy"]),
      /frame-ancestors 'self' https:\/\/internal\.example\.com https:\/\/mail\.google\.com/,
    );
    assert.ok(!framed.body.includes("portal_session_x"), "the twin never reaches the app container");

    const inFrame = await httpGet(port, "/api", {
      Host: host,
      Cookie: twin,
      "Sec-Fetch-Dest": "empty",
      "Sec-Fetch-Site": "same-origin",
    });
    assert.equal(inFrame.status, 200, "the app's own requests from inside the frame authenticate too");

    const subresource = await httpGet(port, "/", {
      Host: host,
      Cookie: twin,
      "Sec-Fetch-Dest": "image",
      "Sec-Fetch-Site": "cross-site",
    });
    assert.equal(subresource.status, 401, "a cross-site <img> or fetch from anywhere else is nobody, as with Lax");

    const noMetadata = await httpGet(port, "/", { Host: host, Cookie: twin });
    assert.equal(noMetadata.status, 401, "without Sec-Fetch metadata the twin is ignored and the Lax cookie rules");

    const lax = await httpGet(port, "/", { Host: host, Cookie: `portal_session=${mintPortalSession("U1")}` });
    assert.equal(lax.status, 200, "the original cookie works exactly as before");

    const stranger = await httpGet(port, "/", {
      Host: host,
      Cookie: `portal_session_x=${mintPortalSession("U9")}`,
      ...frameDoc,
    });
    assert.equal(stranger.status, 403, "a signed-in stranger is still denied by the ACL");
    assert.match(String(stranger.headers["content-security-policy"]), /frame-ancestors 'self' https:\/\/internal/);

    const anonymousFrame = await httpGet(port, "/", { Host: host, ...frameDoc });
    assert.equal(anonymousFrame.status, 401);
    assert.match(String(anonymousFrame.headers["content-security-policy"]), /frame-ancestors 'self'/);

    const deferred = await httpGet(port, "/xfo", { Host: host, Cookie: twin, ...frameDoc });
    assert.equal(deferred.headers["x-frame-options"], "DENY");
    assert.ok(
      !String(deferred.headers["content-security-policy"] ?? "").includes("frame-ancestors"),
      "an app's own framing header wins; adding frame-ancestors would make browsers ignore it",
    );
  } finally {
    server.close();
    upstream.close();
  }
});
