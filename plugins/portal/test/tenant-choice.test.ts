import test from "node:test";
import { createHash } from "node:crypto";
import assert from "node:assert/strict";
import { createServer, request } from "node:http";
import type { AddressInfo } from "node:net";
import { compactVerify, generateKeyPair, exportJWK, SignJWT } from "jose";
import { open, seal } from "../../chassis/src/sealed.ts";
import { deriveKey, readCookie } from "../src/session.ts";
import { verifyPortalIdentity } from "../../chassis/src/portal-identity.ts";
import { trustedPrincipal } from "../src/trusted-entry.ts";
import { openDesktopInstall } from "../src/desktop-login.ts";

const secret = "tenant-choice-session-test-secret";
const identitySecret = "tenant-choice-identity-secret-0123456789";
const origin = "http://portal.test";
const sessionKey = deriveKey(secret, "portal.session.v1");
const tmpKey = deriveKey(secret, "portal.tmp.v1");
const { publicKey, privateKey } = await generateKeyPair("EdDSA");
const jwk = { ...(await exportJWK(publicKey)), kid: "test-key" };
const alpha = "00000000-0000-4000-8000-00000000000a";
const beta = "00000000-0000-4000-8000-00000000000b";
let tenants: unknown[] = [];
let nonce = "";
let authTime: number | undefined;
let audience = "portal-client";
let shared = true;
let email: string | null = "founder@company.test";
let principalTenants: unknown[] = [];
let canonicalStatus = 200;
let canonicalAs: string | undefined;
let linkTenants: Record<string, string> = {};
let admitted = true;
let orgs: unknown = undefined;
let selfServe = false;
const selfServed: Array<Record<string, unknown>> = [];
const orgTenants: Record<string, string> = {};
let companyMembers: Record<string, string> = {};
let unconfigured: string | undefined;
const companyLookups: Array<Record<string, string>> = [];
const principalLookups: string[] = [];
const claimed = new Set<string>();
const admissions: Array<string | undefined> = [];
const surface: Array<string | undefined> = [];
const coreCalls: Array<{ path: string; tenant: string | undefined; principal?: string }> = [];

function identityOf(header: unknown) {
  return typeof header === "string" ? verifyPortalIdentity(header, identitySecret, Date.now()) : null;
}

const upstream = createServer((req, res) => {
  void (async () => {
    const path = new URL(req.url!, origin).pathname;
    const identity = identityOf(req.headers["x-portal-identity"]);
    coreCalls.push({ path, tenant: identity?.t, principal: identity?.p });
    res.setHeader("content-type", "application/json");
    if (path === "/keys") return void res.end(JSON.stringify({ keys: [jwk] }));
    if (path === "/token") {
      const idToken = await new SignJWT({ nonce, auth_time: authTime })
        .setProtectedHeader({ alg: "EdDSA", kid: "test-key" })
        .setIssuer(upstreamUrl)
        .setAudience(audience)
        .setSubject("idp-subject")
        .setIssuedAt()
        .setExpirationTime("2m")
        .sign(privateKey);
      return void res.end(JSON.stringify({ access_token: "test-access", id_token: idToken }));
    }
    if (path === "/userinfo")
      return void res.end(
        JSON.stringify({
          sub: "idp-subject",
          ...(email ? { email, email_verified: true } : {}),
          ...(orgs !== undefined ? { orgs } : {}),
        }),
      );
    if (path === "/v1/auth/broker/self-serve") {
      let raw = "";
      for await (const chunk of req) raw += String(chunk);
      const { assertion } = JSON.parse(raw) as { assertion: string };
      const { payload } = await compactVerify(assertion, Buffer.from(identitySecret));
      const claims = JSON.parse(Buffer.from(payload).toString()) as Record<string, unknown>;
      selfServed.push(claims);
      const org = claims.externalOrg as { id: string };
      return void res.end(JSON.stringify({ tenant: orgTenants[org.id] ?? null, created: true }));
    }
    if (path.startsWith("/v1/principals/") && canonicalAs)
      return void res.end(JSON.stringify({ canonicalId: canonicalAs }));
    if (path === "/v1/auth/broker/link-tenant") {
      const link = new URL(req.url!, origin).searchParams;
      return void res.end(JSON.stringify({ tenant: linkTenants[`${link.get("kind")} ${link.get("id")}`] ?? null }));
    }
    if (path.startsWith("/v1/principals/") && canonicalStatus !== 200) {
      res.statusCode = canonicalStatus;
      return void res.end(JSON.stringify({ error: "unauthorized" }));
    }
    if (path === "/v1/auth/invitations/redeem")
      return void res.end(JSON.stringify({ email: "invite@company.test", tenant: alpha }));
    if (path === "/v1/auth/broker/org-tenant") {
      const { _sourceAuthNonce: _, ...query } = Object.fromEntries(new URL(req.url!, origin).searchParams);
      companyLookups.push(query);
      const member =
        query.org === "42"
          ? query.email === "founder@acme.test"
          : query.principal === trustedPrincipal(upstreamUrl, "idp-subject");
      return void res.end(JSON.stringify({ tenant: (member && companyMembers[query.org!]) || null }));
    }
    if (path === "/v1/auth/broker/principal-tenants") {
      principalLookups.push(new URL(req.url!, origin).searchParams.get("principal") ?? "");
      return void res.end(JSON.stringify({ tenants: principalTenants, shared, selfServe }));
    }
    if (path === "/v1/auth/broker/claim") {
      let raw = "";
      for await (const chunk of req) raw += String(chunk);
      const id = (JSON.parse(raw) as { ids: string[] }).ids[0]!;
      const fresh = !claimed.has(id);
      claimed.add(id);
      return void res.end(JSON.stringify({ claimed: fresh ? id : null }));
    }
    if (path === "/v1/auth/broker/email-tenants") return void res.end(JSON.stringify({ tenants, shared }));
    if (path === "/v1/auth/broker/host-tenant") {
      const host = new URL(req.url!, origin).searchParams.get("host");
      return void res.end(
        JSON.stringify(host === "alpha-dash.apps.test" ? { tenant: alpha, app: true } : { tenant: null }),
      );
    }
    if (path === "/v1/auth/broker/email-allowed") {
      admissions.push(identityOf(req.headers["x-portal-identity"])?.t);
      return void res.end(JSON.stringify({ allowed: admitted }));
    }
    if (path === "/v1/admin/whoami") return void res.end(JSON.stringify({ isAdmin: true, role: "org_admin" }));
    if (path === "/v1/surface-config" && identity?.t !== undefined && identity.t === unconfigured)
      return void res.end(JSON.stringify({ modelProviderConfigured: false }));
    surface.push(identityOf(req.headers["x-portal-identity"])?.t);
    res.end(JSON.stringify({ path }));
  })().catch(() => {
    res.statusCode = 500;
    res.end();
  });
});
await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
const upstreamUrl = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`;
Object.assign(process.env, {
  NODE_ENV: "test",
  PUBLIC_WEB_URL: origin,
  PORTAL_APPS_DOMAIN: "apps.test",
  PORTAL_SESSION_SECRET: secret,
  PORTAL_IDENTITY_SECRET: identitySecret,
  CORE_ORG_ID: "acme",
  CORE_SIGNING_SECRET: "tenant-choice-core-secret",
  CORE_API_URL: upstreamUrl,
  WEB_UI_UPSTREAM: upstreamUrl,
  OIDC_ISSUER: upstreamUrl,
  OIDC_AUTH_ENDPOINT: `${upstreamUrl}/authorize`,
  OIDC_TOKEN_ENDPOINT: `${upstreamUrl}/token`,
  OIDC_USERINFO_ENDPOINT: `${upstreamUrl}/userinfo`,
  OIDC_JWKS_URI: `${upstreamUrl}/keys`,
  OIDC_CLIENT_ID: "portal-client",
  OIDC_CLIENT_SECRET: "client-secret",
  OIDC_ALLOWED_EMAILS: "",
  OIDC_ALLOWED_EMAIL_DOMAIN: "",
  OIDC_PRINCIPAL_CLAIM: "email",
  AUTH_BROKER_UPSTREAM: upstreamUrl,
  PORTAL_LOCAL_AUTH_BYPASS: "0",
  PORTAL_PLAYGROUND: "0",
  PORTAL_TRUSTED_OIDC_LABEL: "Company SSO",
  PORTAL_TRUSTED_OIDC: JSON.stringify({
    issuer: upstreamUrl,
    authEndpoint: `${upstreamUrl}/authorize`,
    tokenEndpoint: `${upstreamUrl}/token`,
    userinfoEndpoint: `${upstreamUrl}/userinfo`,
    jwksUri: `${upstreamUrl}/keys`,
    clientId: "trusted-client",
  }),
  PORTAL_TRUSTED_OIDC_CLIENT_SECRET: "trusted-client-secret-0123456789abcdef",
});
const { server } = await import("../src/index.ts");
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
test.after(() => {
  server.close();
  upstream.close();
});

function cookieFrom(response: Response, name: string): string | undefined {
  return response.headers
    .getSetCookie()
    .find((c) => c.startsWith(`${name}=`) && !c.startsWith(`${name}=;`))
    ?.split(";")[0];
}

function sessionOf(response: Response): Record<string, unknown> | null {
  return open(readCookie(cookieFrom(response, "portal_session") ?? "", "portal_session"), sessionKey);
}

async function callback(returnTo = "/", authAge?: number): Promise<Response> {
  const login = await fetch(`${base}/auth/login?returnTo=${encodeURIComponent(returnTo)}`, { redirect: "manual" });
  const tmpCookie = cookieFrom(login, "portal_oidc_tmp")!;
  const tmp = open(readCookie(tmpCookie, "portal_oidc_tmp"), tmpKey)!;
  nonce = tmp.nonce as string;
  authTime = authAge === undefined ? undefined : (tmp.iat as number) - authAge;
  return fetch(`${base}/auth/callback?code=test&state=${tmp.state as string}`, {
    headers: { cookie: tmpCookie },
    redirect: "manual",
  });
}

function choose(choiceCookie: string, tenant: string): Promise<Response> {
  return fetch(`${base}/auth/tenant`, {
    method: "POST",
    headers: { cookie: choiceCookie, origin, "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ tenant }).toString(),
    redirect: "manual",
  });
}

test("an email in one tenant signs in bound to it and every proxied request names it", async () => {
  tenants = [{ id: alpha, brandName: "Alpha" }];
  admissions.length = 0;
  const response = await callback();
  assert.equal(response.status, 302);
  assert.equal(sessionOf(response)?.t, alpha);
  assert.deepEqual(admissions, [alpha]);
  surface.length = 0;
  await fetch(`${base}/`, { headers: { cookie: cookieFrom(response, "portal_session")! }, redirect: "manual" });
  assert.equal(surface.at(-1), alpha);
});

test("an email in no tenant keeps today's untenanted sign-in", async () => {
  tenants = [];
  admissions.length = 0;
  const response = await callback();
  assert.equal(response.status, 302);
  assert.equal(sessionOf(response)?.t, undefined);
  assert.deepEqual(admissions, [undefined]);
});

test("on a shared host, an email no workspace admits gets the no-workspace page instead of a sign-in failure", async () => {
  tenants = [];
  admitted = false;
  email = "moved@company.test";
  try {
    const response = await callback();
    assert.equal(response.status, 403);
    assert.equal(sessionOf(response), null);
    const html = await response.text();
    assert.match(html, /<h1 id="t">No QM workspace for this account yet<\/h1>/);
    assert.match(html, /Signed in as<\/strong>moved@company\.test/);
    shared = false;
    const single = await callback();
    assert.equal(single.status, 400);
    assert.match(await single.text(), /account is not permitted/);
  } finally {
    admitted = true;
    shared = true;
    email = "founder@company.test";
  }
});

test("an email in two tenants picks one on the chooser and signs in under it", async () => {
  tenants = [{ id: alpha, brandName: "Alpha <Co>" }, { id: beta }];
  admissions.length = 0;
  const page = await callback();
  assert.equal(page.status, 200);
  assert.equal(cookieFrom(page, "portal_session"), undefined);
  const html = await page.text();
  assert.match(html, /Choose a workspace/);
  assert.match(html, /Alpha &lt;Co&gt;/);
  assert.match(html, />00000000</);
  assert.deepEqual(admissions, []);
  const choice = cookieFrom(page, "portal_tenant_choice")!;
  const outsider = await choose(choice, "00000000-0000-4000-8000-00000000000c");
  assert.equal(outsider.status, 400);
  assert.equal(cookieFrom(outsider, "portal_session"), undefined);
  const chosen = await choose(choice, beta);
  assert.equal(chosen.status, 302);
  assert.equal(sessionOf(chosen)?.t, beta);
  assert.deepEqual(admissions, [beta]);
});

const navigate = (path: string, headers: Record<string, string>, method = "GET", body?: string) =>
  new Promise<{ body: string; status?: number; location?: string }>((resolve, reject) =>
    request(
      `${base}${path}`,
      { method, headers: { "sec-fetch-dest": "document", "sec-fetch-mode": "navigate", ...headers } },
      (res) => {
        let out = "";
        res.on("data", (c: Buffer) => (out += c));
        res.on("end", () => resolve({ body: out, status: res.statusCode, location: res.headers.location }));
      },
    )
      .on("error", reject)
      .end(body),
  );

const navBody = async (...args: Parameters<typeof navigate>) => (await navigate(...args)).body;

test("only a sign-in the identity provider just performed opens the app without the confirmation card", async () => {
  tenants = [{ id: alpha }];
  const desktop = `/auth/desktop?challenge=${"c".repeat(43)}&state=${"s".repeat(43)}`;
  const follow = async (signedIn: Response) => {
    assert.equal(signedIn.status, 302);
    assert.equal(signedIn.headers.get("location"), desktop);
    const cookie = ["portal_session", "portal_fresh_sign_in"].map((name) => cookieFrom(signedIn, name)).filter(Boolean);
    return navBody(desktop, { cookie: cookie.join("; ") });
  };
  assert.match(
    await follow(await callback(desktop, 0)),
    /href="qm-desktop:\/\/auth\/callback\?code=[^"]+&amp;state=s{43}"/,
  );
  for (const reused of [await callback(desktop, 60), await callback(desktop)])
    assert.match(await follow(reused), /<form method="post"/);
});

test("a tampered session tenant is refused", () => {
  const now = Math.floor(Date.now() / 1000);
  const forged = seal(
    { k: "session", sub: email, org: "acme", t: "not-a-tenant", iat: now, exp: now + 60 },
    sessionKey,
  );
  return fetch(`${base}/`, { headers: { cookie: `portal_session=${forged}` }, redirect: "manual" }).then((r) =>
    assert.notEqual(r.status, 200),
  );
});

test("a signed-in person's admin, connect, drop, desktop and branding calls all name their tenant", async () => {
  const now = Math.floor(Date.now() / 1000);
  const cookie = `portal_session=${seal({ k: "session", sub: email, org: "acme", t: beta, auth: now, iat: now, exp: now + 600 }, sessionKey)}`;
  coreCalls.length = 0;
  for (const path of ["/connect/redeem/abc", "/drop/abc/form", "/connect/google/self-connect", "/"])
    await fetch(`${base}${path}`, { headers: { cookie, accept: "text/html" }, redirect: "manual" });
  await fetch(`${base}/auth/impersonate?target=other%40company.test`, {
    method: "POST",
    headers: { cookie, origin },
    redirect: "manual",
  });
  const named = (prefix: string) => coreCalls.filter((c) => c.path.startsWith(prefix)).map((c) => c.tenant);
  assert.deepEqual(named("/v1/connectors/oauth/consent/redeem/"), [beta]);
  assert.deepEqual(named("/v1/keychain/drops/"), [beta]);
  assert.deepEqual(named("/v1/connectors/oauth/google/start"), [beta]);
  assert.ok(named("/v1/surface-config").includes(beta));
  assert.deepEqual([...new Set(named("/v1/admin/whoami"))], [beta]);
  assert.equal(sessionOf(await redeemDesktop(cookie))?.t, beta);
});

async function redeemDesktop(cookie: string, company = "") {
  const verifier = "v".repeat(43);
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const state = "s".repeat(43);
  const desk = `/auth/desktop?challenge=${challenge}&state=${state}${company}`;
  const confirm = /name="confirm" value="([^"]+)"/.exec(await navBody(desk, { cookie }))![1]!;
  const html = await navBody(
    desk,
    { cookie, origin, "sec-fetch-site": "same-origin" },
    "POST",
    `confirm=${encodeURIComponent(confirm)}`,
  );
  const code = new URL(/href="([^"]+)"/.exec(html)![1]!.replaceAll("&amp;", "&")).searchParams.get("code")!;
  return redeem({ code, verifier, state });
}

async function redeem(fields: Record<string, string>) {
  const redeemed = await fetch(`${base}/auth/desktop/redeem`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(fields).toString(),
  });
  assert.equal(redeemed.status, 200);
  return redeemed;
}

async function trustedCallback(as: string | null, returnTo = "/", fresh = false): Promise<Response> {
  email = as;
  audience = "trusted-client";
  const login = await fetch(`${base}/auth/trusted/login?returnTo=${encodeURIComponent(returnTo)}`, {
    redirect: "manual",
  });
  const tmpCookie = cookieFrom(login, "portal_trusted_tmp")!;
  const tmp = open(readCookie(tmpCookie, "portal_trusted_tmp"), deriveKey(secret, "trusted-entry-tmp"))!;
  nonce = tmp.nonce as string;
  authTime = fresh ? (tmp.iat as number) : undefined;
  try {
    return await fetch(`${base}/auth/trusted/callback?code=test&state=${tmp.state as string}`, {
      headers: { cookie: tmpCookie },
      redirect: "manual",
    });
  } finally {
    audience = "portal-client";
    email = "founder@company.test";
  }
}

test("a trusted sign-in on a shared host picks the tenant by the provider's email but keeps its own principal", async () => {
  shared = true;
  principalTenants = [];
  const principal = trustedPrincipal(upstreamUrl, "idp-subject");

  tenants = [{ id: alpha, brandName: "Alpha" }];
  const one = await trustedCallback("founder@alpha.test");
  assert.equal(one.status, 302);
  assert.deepEqual([sessionOf(one)?.sub, sessionOf(one)?.t], [principal, alpha]);

  tenants = [
    { id: alpha, brandName: "Alpha" },
    { id: beta, brandName: "Beta" },
  ];
  const both = await trustedCallback("partner@both.test");
  assert.equal(both.status, 200);
  assert.match(await both.text(), /Choose a workspace[\s\S]*Alpha[\s\S]*Beta/);
  const chosen = await choose(cookieFrom(both, "portal_tenant_choice")!, beta);
  assert.equal(chosen.status, 302);
  assert.deepEqual([sessionOf(chosen)?.sub, sessionOf(chosen)?.t], [principal, beta]);
  assert.equal(sessionOf(chosen)?.trustedEmail, "partner@both.test");
  surface.length = 0;
  await fetch(`${base}/`, { headers: { cookie: cookieFrom(chosen, "portal_session")! }, redirect: "manual" });
  assert.equal(surface.at(-1), beta);

  tenants = [];
  const nobody = await trustedCallback("stranger@nowhere.test");
  assert.equal(nobody.status, 403);
  const nobodyHtml = await nobody.text();
  assert.match(nobodyHtml, /<h1 id="t">No QM workspace for this account yet<\/h1>/);
  assert.match(nobodyHtml, /<p class="account"><strong>Signed in as<\/strong>stranger@nowhere\.test<\/p>/);
  assert.match(nobodyHtml, /<p class="msg">This account isn&#39;t in a QM workspace yet\.<\/p>/);
  assert.match(
    nobodyHtml,
    /<div class="actions">\s*<a class="btn ghost workspace" href="\/auth\/login">Sign in with a different account<\/a>\s*<\/div>/,
  );
  assert.equal(sessionOf(nobody), null);
});

test("a trusted founder with no workspace opens or joins their company's, and picks among several companies", async () => {
  shared = true;
  tenants = [];
  principalTenants = [];
  selfServed.length = 0;
  Object.assign(orgTenants, { "42": alpha, "43": beta });
  selfServe = true;
  const principal = trustedPrincipal(upstreamUrl, "idp-subject");
  try {
    orgs = [{ id: "42", name: "Acme", partnerChatAccount: "4242" }, { id: "" }, "junk"];
    const one = await trustedCallback("founder@acme.test");
    assert.equal(one.status, 302);
    assert.deepEqual([sessionOf(one)?.sub, sessionOf(one)?.t], [principal, alpha]);
    assert.equal(selfServed.length, 1);
    assert.deepEqual(
      [selfServed[0]!.purpose, selfServed[0]!.issuer, selfServed[0]!.subject, selfServed[0]!.email, selfServed[0]!.org],
      ["trusted-self-serve", upstreamUrl, "idp-subject", "founder@acme.test", "org:acme"],
    );
    assert.deepEqual(selfServed[0]!.externalOrg, { id: "42", name: "Acme" });

    orgs = [
      { id: "42", name: "Acme" },
      { id: "43", name: "Beta Labs" },
    ];
    const several = await trustedCallback("founder@acme.test");
    assert.equal(several.status, 200);
    const page = await several.text();
    assert.match(page, /Pick the one to open a workspace for\.[\s\S]*Acme[\s\S]*Beta Labs/);
    assert.equal(selfServed.length, 1, "nothing is created until the founder picks");
    const cookie = cookieFrom(several, "portal_tenant_choice")!;
    const offered = [...page.matchAll(/name="tenant" value="(org:[^"]+)"/g)].map((m) => m[1]!);
    assert.equal(offered.length, 2);
    assert.equal((await choose(cookie, alpha)).status, 400, "a workspace id is not one of the offered companies");
    assert.equal((await choose(cookie, "org:43")).status, 400, "an organization id alone is not an offer");
    const chosen = await choose(cookie, offered[1]!);
    assert.equal(chosen.status, 302);
    assert.deepEqual([sessionOf(chosen)?.sub, sessionOf(chosen)?.t], [principal, beta]);
    assert.deepEqual(selfServed.at(-1)!.externalOrg, { id: "43", name: "Beta Labs" });

    orgs = Array.from({ length: 40 }, (_, i) => ({ id: `${i}`, name: `Company ${i} ${"x".repeat(200)}` }));
    const many = await trustedCallback("founder@acme.test");
    assert.equal((await many.text()).match(/name="tenant" value="org:/g)?.length, 40, "every organization is offered");
    assert.ok(cookieFrom(many, "portal_tenant_choice")!.length <= 4096);

    tenants = [{ id: beta, brandName: "Beta Labs" }];
    selfServed.length = 0;
    const member = await trustedCallback("founder@acme.test");
    assert.deepEqual([member.status, sessionOf(member)?.t], [302, beta]);
    assert.equal(selfServed.length, 0, "a founder who already has a workspace is not given another");

    tenants = [];
    orgs = [];
    const staff = await trustedCallback("staff@acme.test");
    assert.equal(staff.status, 403);
    assert.match(await staff.text(), /No QM workspace for this account yet/);
    assert.equal(selfServed.length, 0);

    orgs = [{ id: "42", name: "Acme" }];
    selfServe = false;
    const off = await trustedCallback("founder@acme.test");
    assert.equal(off.status, 403, "with self-serve off in core the founder still gets the no-workspace page");
    assert.equal(selfServed.length, 0);
  } finally {
    orgs = undefined;
    selfServe = false;
  }
});

test("a Mac download for a named company signs in to that company, and never to another one", async () => {
  shared = true;
  tenants = [
    { id: alpha, brandName: "Acme" },
    { id: beta, brandName: "Beta Labs" },
  ];
  principalTenants = [];
  selfServe = true;
  selfServed.length = 0;
  companyLookups.length = 0;
  const gamma = "00000000-0000-4000-8000-00000000000c";
  Object.assign(orgTenants, { "44": gamma });
  companyMembers = { "42": alpha, "43": beta };
  orgs = [
    { id: "42", name: "Acme" },
    { id: "43", name: "Beta Labs" },
    { id: "44", name: "Gamma" },
  ];
  const download = (company: string) => `/api/desktop/download?company=${company}`;
  try {
    const picked = await trustedCallback("founder@acme.test", download("43"), true);
    assert.equal(picked.status, 302, "no workspace picker for a named company");
    assert.equal(picked.headers.get("location"), download("43"));
    assert.equal(sessionOf(picked)?.t, beta);
    assert.ok(cookieFrom(picked, "portal_fresh_sign_in"), "the app opens without a second confirmation");
    assert.deepEqual(companyLookups.at(-1), {
      issuer: upstreamUrl,
      org: "43",
      principal: trustedPrincipal(upstreamUrl, "idp-subject"),
      email: "founder@acme.test",
    });
    assert.equal(selfServed.length, 0);

    const desktop = `/auth/desktop?challenge=${"c".repeat(43)}&state=${"s".repeat(43)}&company=42`;
    const app = await trustedCallback("founder@acme.test", desktop);
    assert.deepEqual([app.status, app.headers.get("location"), sessionOf(app)?.t], [302, desktop, alpha]);
    assert.equal(cookieFrom(app, "portal_fresh_sign_in"), undefined, "a silent sign-in still asks to confirm");

    const fresh = await trustedCallback("founder@acme.test", download("44"));
    assert.equal(sessionOf(fresh)?.t, gamma, "a company the provider vouches for gets its workspace opened");
    assert.deepEqual(selfServed.at(-1)!.externalOrg, { id: "44", name: "Gamma" });

    selfServed.length = 0;
    const refused = await trustedCallback("founder@acme.test", download("99"));
    assert.equal(refused.status, 403);
    assert.match(await refused.text(), /can&#39;t open that company|can't open that company/);
    assert.equal(sessionOf(refused), null, "no session in some other workspace");
    selfServe = false;
    const off = await trustedCallback("founder@acme.test", download("44"));
    assert.deepEqual([off.status, sessionOf(off)], [403, null]);
    assert.equal(selfServed.length, 0);

    const unnamed = await trustedCallback("founder@acme.test", "/api/desktop/download");
    assert.equal(unnamed.status, 200, "without a company the usual picker still decides");

    const signedOut = await fetch(`${base}/auth/login?returnTo=${encodeURIComponent(download("43"))}`, {
      redirect: "manual",
    });
    assert.equal(new URL(signedOut.headers.get("location")!, base).pathname, "/auth/trusted/login");
  } finally {
    orgs = undefined;
    selfServe = false;
    companyMembers = {};
  }
});

async function requiresTrustedLogin(signedIn: Response) {
  assert.equal(sessionOf(signedIn)?.t, alpha);
  const cookie = cookieFrom(signedIn, "portal_session")!;
  const prior = { ...sessionOf(signedIn), sub: trustedPrincipal(upstreamUrl, "idp-subject") };
  const legacy = `portal_session=${seal(prior, sessionKey)}`;
  const logout = await fetch(`${base}/auth/logout`, { method: "POST", headers: { origin, cookie: legacy } });
  assert.equal(((await logout.json()) as { redirectTo: string }).redirectTo, "/");
  assert.ok(
    logout.headers.getSetCookie().some((c) => c.startsWith("portal_login_provider=;") && c.includes("Max-Age=0")),
  );
  assert.ok(logout.headers.getSetCookie().some((c) => c.startsWith("portal_session=;") && c.includes("Max-Age=0")));
  const loginStart = await navigate("/auth/trusted/login?returnTo=%2F", { cookie: legacy });
  assert.equal(new URL(loginStart.location!, origin).origin, upstreamUrl);
  const desktop = `/auth/desktop?challenge=${"c".repeat(43)}&state=${"s".repeat(43)}&company=43`;
  companyLookups.length = 0;
  for (const path of [desktop, "/api/desktop/download?company=43"]) {
    const limited = `portal_session=${seal({ ...prior, appOnly: true }, sessionKey)}`;
    assert.equal((await navigate(path, { cookie: limited })).status, 403);
    for (const session of [cookie, legacy]) {
      const response = await navigate(path, { cookie: session, accept: "text/html" });
      const login = new URL(response.location!, origin);
      assert.deepEqual([response.status, login.pathname], [303, "/auth/trusted/login"]);
      const start = await navigate(response.location!, { cookie: session });
      assert.equal(new URL(start.location!, origin).origin, upstreamUrl);
    }
  }
  assert.deepEqual(companyLookups, []);
}

test("company links require trusted sign-in after an invitation or primary login", async () => {
  tenants = [{ id: alpha }];
  await requiresTrustedLogin(await callback());
  const invite = await fetch(`${base}/auth/invite`, {
    method: "POST",
    headers: { origin },
    body: "token=test",
    redirect: "manual",
  });
  await requiresTrustedLogin(invite);
});

test("a signed-in download names the company's workspace in its install token, or refuses", async () => {
  companyMembers = { "42": alpha, "43": beta };
  const signedIn = await trustedCallback("founder@acme.test", "/api/desktop/download?company=42");
  const session = sessionOf(signedIn)!;
  const cookie = cookieFrom(signedIn, "portal_session")!;
  const get = (path: string) =>
    fetch(`${base}${path}`, { headers: { cookie, accept: "text/html" }, redirect: "manual" });
  const installFor = async (path: string) => {
    const response = await get(path);
    assert.equal(response.status, 303);
    const location = new URL(response.headers.get("location")!, origin);
    return {
      company: location.searchParams.get("company"),
      tenant: (await openDesktopInstall(location.searchParams.get("install")!, secret, origin, "acme", 86400))?.session
        .t,
    };
  };
  try {
    const download = await get("/api/desktop/download?company=43");
    const ticket = new URL(download.headers.get("location")!, origin).searchParams.get("install")!;
    for (const result of [await redeemDesktop(cookie, "&company=43"), await redeem({ install: ticket })]) {
      assert.ok(cookieFrom(result, "portal_login_provider"));
      const native = sessionOf(result)!;
      assert.deepEqual(
        [native.t, native.sub, native.trustedSub, native.trustedEmail],
        [beta, session.sub, session.sub, "founder@acme.test"],
      );
      const target = "/api/desktop/download?company=42";
      const resumed = await navigate(`/auth/trusted/login?returnTo=${encodeURIComponent(target)}`, {
        cookie: cookieFrom(result, "portal_session")!,
      });
      assert.equal(resumed.location, target);
    }
    const app = "https://alpha-dash.apps.test/auth/desktop?company=43";
    const resume = await get(`/auth/trusted/login?returnTo=${encodeURIComponent(app)}`);
    assert.equal(resume.headers.get("location"), app);
    assert.deepEqual(await installFor("/api/desktop/download?company=43"), { company: "43", tenant: beta });
    assert.deepEqual(await installFor("/api/desktop/download?company=42"), { company: "42", tenant: alpha });
    assert.deepEqual(await installFor("/api/desktop/download"), { company: null, tenant: alpha });
    unconfigured = "00000000-0000-4000-8000-00000000000d";
    const elsewhere = `portal_session=${seal({ ...session, t: unconfigured }, sessionKey)}`;
    const minted = await fetch(`${base}/api/desktop/download?company=43`, {
      headers: { cookie: elsewhere, accept: "text/html" },
      redirect: "manual",
    });
    const served = await fetch(`${base}${minted.headers.get("location")}`, {
      headers: { cookie: elsewhere, accept: "text/html" },
      redirect: "manual",
    });
    assert.deepEqual([served.status, served.headers.get("location")], [404, null], "passed on, not sent to onboarding");
    const refreshOnce = async (path: string) => {
      const first = await get(path);
      const login = new URL(first.headers.get("location")!, origin);
      assert.deepEqual([first.status, login.pathname], [303, "/auth/trusted/login"]);
      const refresh = await get(`${login.pathname}${login.search}`);
      assert.equal(new URL(refresh.headers.get("location")!, origin).origin, upstreamUrl);
      return login.searchParams.get("returnTo")!;
    };
    const refused = await get(await refreshOnce("/api/desktop/download?company=99"));
    assert.equal(refused.status, 403, "a refreshed sign-in that still lacks the company stops");
    assert.match(await refused.text(), /action="\/auth\/logout"/);
    const desktop = `/auth/desktop?challenge=${"c".repeat(43)}&state=${"s".repeat(43)}&company=99&company_signin=1`;
    assert.match(await navBody(desktop, { cookie }), /can&#39;t open that company|can't open that company/);

    const gamma = "00000000-0000-4000-8000-00000000000c";
    Object.assign(orgTenants, { "44": gamma });
    orgs = [{ id: "44", name: "Gamma" }];
    selfServe = true;
    const back = await refreshOnce("/api/desktop/download?company=44");
    const refreshed = await trustedCallback("founder@acme.test", back);
    assert.deepEqual([refreshed.headers.get("location"), sessionOf(refreshed)?.t], [back, gamma]);
    companyMembers["44"] = gamma;
    const resumed = await fetch(`${base}${back}`, {
      headers: { cookie: cookieFrom(refreshed, "portal_session")!, accept: "text/html" },
      redirect: "manual",
    });
    const install = new URL(resumed.headers.get("location")!, origin).searchParams.get("install")!;
    assert.equal((await openDesktopInstall(install, secret, origin, "acme", 86400))?.session.t, gamma);
  } finally {
    companyMembers = {};
    unconfigured = undefined;
    orgs = undefined;
    selfServe = false;
  }
});

test("a trusted sign-in on a single-tenant install stays untenanted when the directory does not list the email", async () => {
  shared = false;
  tenants = [];
  const response = await trustedCallback("founder@solo.test");
  shared = true;
  assert.equal(response.status, 302);
  assert.equal(sessionOf(response)?.t, undefined);
});

test("a trusted provider that sends no email picks the tenant from the principal's links", async () => {
  shared = true;
  const principal = trustedPrincipal(upstreamUrl, "idp-subject");
  principalLookups.length = 0;

  principalTenants = [
    { id: alpha, brandName: "Alpha" },
    { id: beta, brandName: "Beta" },
  ];
  const both = await trustedCallback(null);
  assert.equal(both.status, 200);
  assert.match(await both.text(), /Choose a workspace[\s\S]*Alpha[\s\S]*Beta/);
  const chosen = await choose(cookieFrom(both, "portal_tenant_choice")!, alpha);
  assert.deepEqual([sessionOf(chosen)?.sub, sessionOf(chosen)?.t], [principal, alpha]);

  principalTenants = [{ id: beta, brandName: "Beta" }];
  const one = await trustedCallback(null);
  assert.equal(one.status, 302);
  assert.deepEqual([sessionOf(one)?.sub, sessionOf(one)?.t], [principal, beta]);

  principalTenants = [];
  const unlinked = await trustedCallback(null);
  assert.equal(unlinked.status, 403);
  assert.match(
    await unlinked.text(),
    /No QM workspace for this account yet[\s\S]*Signed in as<\/strong>an account without an email address/,
  );
  assert.equal(sessionOf(unlinked), null);

  shared = false;
  const solo = await trustedCallback(null);
  shared = true;
  assert.equal(solo.status, 302);
  assert.equal(sessionOf(solo)?.t, undefined);
  assert.deepEqual([...new Set(principalLookups)], [principal]);
});

test("a trusted sign-in with an email also counts the companies that know its principal, each listed once", async () => {
  shared = true;
  const principal = trustedPrincipal(upstreamUrl, "idp-subject");
  principalLookups.length = 0;

  tenants = [];
  principalTenants = [{ id: beta, brandName: "Beta" }];
  const copied = await trustedCallback("founder@copied.test");
  assert.equal(copied.status, 302);
  assert.deepEqual([sessionOf(copied)?.sub, sessionOf(copied)?.t], [principal, beta]);

  tenants = [{ id: alpha, brandName: "Alpha" }];
  principalTenants = [
    { id: beta, brandName: "Beta" },
    { id: alpha, brandName: "Alpha" },
  ];
  const both = await trustedCallback("founder@copied.test");
  assert.equal(both.status, 200);
  const page = await both.text();
  assert.equal(page.match(/>Alpha</g)?.length, 1);
  assert.equal(page.match(/>Beta</g)?.length, 1);
  assert.deepEqual([...new Set(principalLookups)], [principal]);
  principalTenants = [];
});

test("a session core no longer recognises is signed out, while a core outage still says try again", async () => {
  const now = Math.floor(Date.now() / 1000);
  const stale = (sub: string) =>
    `portal_session=${seal({ k: "session", sub, org: "acme", auth: now, iat: now, exp: now + 600 }, sessionKey)}`;
  try {
    canonicalStatus = 401;
    const signedOut = await fetch(`${base}/`, {
      headers: { cookie: stale("untenanted@company.test"), accept: "text/html" },
      redirect: "manual",
    });
    assert.equal(signedOut.status, 302);
    assert.match(signedOut.headers.get("location") ?? "", /^\/auth\/login/);
    assert.ok(signedOut.headers.getSetCookie().some((c) => c.startsWith("portal_session=;")));
    canonicalStatus = 502;
    const outage = await fetch(`${base}/`, {
      headers: { cookie: stale("outage@company.test"), accept: "text/html" },
      redirect: "manual",
    });
    assert.equal(outage.status, 503);
  } finally {
    canonicalStatus = 200;
  }
});

test("a trusted callback with a stale login cookie fails, and its retry link starts a fresh login", async () => {
  const leftover = `portal_trusted_tmp=${seal({ k: "tmp", state: "old", nonce: "n", pkceVerifier: "v", returnTo: "/", iat: 0, exp: 1 }, deriveKey(secret, "trusted-entry-tmp"))}`;
  const failed = await fetch(`${base}/auth/trusted/callback?code=test&state=old`, {
    headers: { cookie: leftover },
    redirect: "manual",
  });
  assert.equal(failed.status, 400);
  assert.ok(failed.headers.getSetCookie().some((c) => c.startsWith("portal_trusted_tmp=;")));
  const retry = /href="(\/auth\/trusted\/login)"/.exec(await failed.text())?.[1];
  assert.equal(retry, "/auth/trusted/login");
  const restarted = await fetch(`${base}${retry}`, { redirect: "manual" });
  assert.equal(restarted.status, 302);
  assert.match(restarted.headers.get("location") ?? "", /\/authorize\?/);
  assert.ok(cookieFrom(restarted, "portal_trusted_tmp"));
});

interface HostResponse {
  status: number;
  location: string;
  cookies: string[];
  body: string;
}

function onHost(host: string, path: string, cookie = ""): Promise<HostResponse> {
  return new Promise((resolve, reject) => {
    const { port } = new URL(base);
    const req = request(
      { host: "127.0.0.1", port, path, headers: { host, accept: "text/html", ...(cookie ? { cookie } : {}) } },
      (res) => {
        let body = "";
        res.on("data", (chunk) => (body += String(chunk)));
        res.on("end", () =>
          resolve({
            status: res.statusCode ?? 0,
            location: String(res.headers.location ?? ""),
            cookies: res.headers["set-cookie"] ?? [],
            body,
          }),
        );
      },
    );
    req.on("error", reject);
    req.end();
  });
}

const pair = (cookies: string[], name: string) =>
  cookies.find((c) => c.startsWith(`${name}=`) && !c.startsWith(`${name}=;`))?.split(";")[0];

async function signInForApp(to: string): Promise<HostResponse> {
  const start = await onHost("portal.test", `/auth/host?to=${encodeURIComponent(to)}`);
  assert.equal(start.status, 302);
  assert.match(start.location, /^\/auth\/login\?returnTo=%2Fauth%2Fhost/);
  const login = await onHost("portal.test", start.location);
  const tmpCookie = pair(login.cookies, "portal_oidc_tmp")!;
  const tmp = open(readCookie(tmpCookie, "portal_oidc_tmp"), tmpKey)!;
  nonce = tmp.nonce as string;
  return onHost("portal.test", `/auth/callback?code=test&state=${tmp.state as string}`, tmpCookie);
}

test("signing in for a company's app binds that company with no chooser, then hands off to the app host", async () => {
  tenants = [{ id: alpha }, { id: beta }];
  const signedIn = await signInForApp("http://alpha-dash.apps.test/inbox?x=1");
  assert.equal(signedIn.status, 302);
  const session = pair(signedIn.cookies, "portal_session")!;
  assert.equal(open(readCookie(session, "portal_session"), sessionKey)?.t, alpha);
  const out = await onHost("portal.test", signedIn.location, session);
  assert.equal(out.status, 302);
  assert.match(out.location, /^http:\/\/alpha-dash\.apps\.test\/auth\/handoff\?token=/);
});

test("signing in for a company's app with an account outside it shows no access and starts no session", async () => {
  tenants = [{ id: beta }];
  const denied = await signInForApp("http://alpha-dash.apps.test/");
  assert.equal(denied.status, 403);
  assert.match(denied.body, /No access to this workspace/);
  assert.equal(pair(denied.cookies, "portal_session"), undefined);
});

test("trusted sign-in ignores a workspace parameter instead of revealing which workspaces exist", async () => {
  const plain = await onHost("portal.test", "/auth/trusted/login?returnTo=%2Finbox");
  const clientOf = (r: HostResponse) => new URL(r.location).searchParams.get("client_id");
  for (const handle of ["beta7", "nosuch", "Bad!"]) {
    const r = await onHost(
      "portal.test",
      `/auth/trusted/login?workspace=${encodeURIComponent(handle)}&returnTo=%2Finbox`,
    );
    assert.equal(r.status, 302);
    assert.equal(clientOf(r), clientOf(plain));
    assert.ok(pair(r.cookies, "portal_trusted_tmp"));
  }
});

test("a staff account in hundreds of workspaces gets a searchable picker, a small cookie, and its recent choice first", async () => {
  shared = true;
  principalTenants = [];
  const many = Array.from({ length: 250 }, (_, i) => ({
    id: `00000000-0000-4000-8000-${String(1000 + i).padStart(12, "0")}`,
    brandName: `Company ${String(i).padStart(3, "0")}`,
    handle: `company${i}`,
  }));
  tenants = many;
  const page = await trustedCallback("partner@staff.test");
  assert.equal(page.status, 200);
  const choice = cookieFrom(page, "portal_tenant_choice")!;
  assert.ok(choice.length < 2048, `choice cookie is ${choice.length} bytes`);
  assert.match(page.headers.get("content-security-policy") ?? "", /script-src 'sha256-/);
  const html = await page.text();
  assert.match(html, /id="workspace-search"/);
  const visible = [...html.matchAll(/<form method="post" action="\/auth\/tenant" data-workspace/g)].length;
  assert.equal(visible, 8);
  assert.match(html, /Showing 8 of 250\. Type to narrow the list\./);
  assert.match(html, /<img src="\/auth\/assets\/becalmed-off-halfway-rock\.webp"/);
  assert.match(html, /<button class="btn ghost workspace" type="submit">/);

  const searched = await fetch(`${base}/auth/tenant?q=company%20249`, { headers: { cookie: choice } });
  const found = await searched.text();
  assert.match(found, /<form method="post" action="\/auth\/tenant" data-workspace="company 249 company249">/);
  assert.equal([...found.matchAll(/<form method="post" action="\/auth\/tenant" data-workspace/g)].length, 1);
  const none = await (await fetch(`${base}/auth/tenant?q=zzz`, { headers: { cookie: choice } })).text();
  assert.match(none, /No workspace matches that search\./);

  const chosen = await choose(choice, many[249]!.id);
  assert.equal(chosen.status, 302);
  assert.equal(sessionOf(chosen)?.t, many[249]!.id);
  const recent = cookieFrom(chosen, "portal_recent_workspaces")!;
  assert.ok(recent);

  tenants = many.slice(0, 249);
  const gone = await choose(choice, many[249]!.id);
  assert.equal(gone.status, 400);
  assert.equal(cookieFrom(gone, "portal_session"), undefined);

  tenants = many;
  const again = await fetch(`${base}/auth/tenant`, { headers: { cookie: `${choice}; ${recent}` } });
  const first = (await again.text()).match(/data-workspace="([^"]+)"/)?.[1];
  assert.equal(first, "company 249 company249");
});

test("six or fewer workspaces stay plain buttons, labelled by handle when unnamed", async () => {
  shared = true;
  principalTenants = [];
  tenants = Array.from({ length: 6 }, (_, i) => ({
    id: `00000000-0000-4000-8000-${String(2000 + i).padStart(12, "0")}`,
    ...(i === 0 ? { handle: "unnamedco" } : { brandName: `Small ${i}` }),
  }));
  const page = await trustedCallback("partner@staff.test");
  assert.equal(page.status, 200);
  assert.doesNotMatch(page.headers.get("content-security-policy") ?? "", /script-src/);
  const html = await page.text();
  assert.doesNotMatch(html, /workspace-search|<script/);
  assert.equal([...html.matchAll(/<form method="post" action="\/auth\/tenant"/g)].length, 6);
  assert.match(html, />unnamedco<\/button>/);
});

test("admin login binds the sole matching tenant and refuses multi-tenant ambiguity", async () => {
  const nowSec = Math.floor(Date.now() / 1000);
  const tok = seal(
    {
      k: "admin-login",
      sub: "admin@company.test",
      aud: origin,
      iat: nowSec,
      exp: nowSec + 300,
      jti: "0123456789abcdef01234567",
    },
    deriveKey(secret, "portal.admin-login.v1"),
  );
  const post = () =>
    fetch(`${base}/auth/admin-login`, {
      method: "POST",
      redirect: "manual",
      headers: { "content-type": "application/x-www-form-urlencoded", origin },
      body: new URLSearchParams({ token: tok }),
    });
  shared = true;
  tenants = [
    { id: alpha, brandName: "Alpha" },
    { id: beta, brandName: "Beta" },
  ];
  const amb = await post();
  assert.equal(amb.status, 403);
  assert.equal(cookieFrom(amb, "portal_session"), undefined);
  tenants = [{ id: alpha, brandName: "Alpha" }];
  coreCalls.length = 0;
  const ok = await post();
  assert.equal(ok.status, 303);
  await requiresTrustedLogin(ok);
  assert.ok(coreCalls.some((c) => c.path === "/v1/admin/whoami" && c.tenant === alpha));
});

test("drop and connect links open in the workspace that minted them, as the signed-in account, only when it belongs there", async () => {
  const now = Math.floor(Date.now() / 1000);
  const signedIn = "link-owner@company.test";
  const cookie = `portal_session=${seal({ k: "session", sub: signedIn, org: "acme", t: beta, auth: now, iat: now, exp: now + 600 }, sessionKey)}`;
  const legs = () =>
    coreCalls.filter((c) => c.path.startsWith("/v1/keychain/drops/") || c.path.startsWith("/v1/connectors/oauth/"));
  linkTenants = {
    "secret_drop minted-in-alpha": alpha,
    "consent_link minted-in-alpha": alpha,
    "oauth_flow minted-in-alpha": alpha,
  };
  canonicalAs = "mapped-in-beta@company.test";
  principalTenants = [{ id: alpha }, { id: beta }];
  coreCalls.length = 0;
  const form = await fetch(`${base}/drop/minted-in-alpha/form?t=tok`, { headers: { cookie } });
  const submit = await fetch(`${base}/drop/minted-in-alpha?t=tok`, {
    method: "POST",
    headers: { cookie, origin, "content-type": "application/json" },
    body: JSON.stringify({ secret: "s" }),
  });
  const connect = await fetch(`${base}/connect/redeem/minted-in-alpha?p=google`, { headers: { cookie } });
  const callback = await fetch(`${base}/v1/connectors/oauth/google/callback?code=c&state=minted-in-alpha`, {
    headers: { cookie },
  });
  assert.deepEqual([form.status, submit.status, connect.status, callback.status], [200, 200, 200, 200]);
  assert.deepEqual(
    legs().map(({ tenant, principal }) => `${tenant} ${principal}`),
    Array(4).fill(`${alpha} ${signedIn}`),
  );
  assert.equal(principalLookups.at(-1), signedIn);

  principalTenants = [{ id: beta }];
  coreCalls.length = 0;
  for (const [path, phrase] of [
    ["/drop/minted-in-alpha/form?t=tok", /link belongs to a different workspace/],
    ["/connect/redeem/minted-in-alpha?p=google", /link belongs to a different workspace/],
    [
      "/v1/connectors/oauth/google/callback?code=c&state=minted-in-alpha",
      /connection belongs to a different workspace/,
    ],
  ] as const) {
    const elsewhere = await fetch(`${base}${path}`, { headers: { cookie } });
    assert.equal(elsewhere.status, 403);
    assert.match(await elsewhere.text(), phrase);
  }
  assert.deepEqual(legs(), []);
  canonicalAs = undefined;
  linkTenants = {};
  principalTenants = [];
});
