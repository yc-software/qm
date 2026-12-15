import test from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { createServer, request as httpRequest, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";
import { runInNewContext } from "node:vm";
import {
  mintDesktopConfirm,
  mintDesktopInstall,
  mintDesktopLogin,
  openDesktopConfirm,
  openDesktopInstall,
  openDesktopLogin,
} from "../src/desktop-login.ts";
import { deriveKey, openSession, seal, type SessionClaims } from "../src/session.ts";

const secret = "desktop-login-test-session-secret-long-enough";
const origin = "http://127.0.0.1:19997";
const verifier = randomBytes(32).toString("base64url");
const challenge = createHash("sha256").update(verifier).digest("base64url");
const state = randomBytes(32).toString("base64url");
const now = Math.floor(Date.now() / 1000);
const browser: SessionClaims = {
  k: "session",
  sub: "person@example.test",
  org: "desktop-test",
  auth: now - 60,
  iat: now - 30,
  exp: now + 3600,
};
const cookie = `portal_session=${seal(browser, deriveKey(secret, "portal.session.v1"))}`;
const claims = new Set<string>();
const emailed: Array<Record<string, string>> = [];
const tenant = "6f1d2c3b-4a5e-4f60-8a7b-9c0d1e2f3a4b";
let claimsUnavailable = false;
const core = createServer((req, res) => {
  void (async () => {
    const pathname = new URL(req.url!, origin).pathname;
    if (pathname === "/v1/auth/desktop-email/send") {
      let raw = "";
      for await (const chunk of req) raw += chunk;
      emailed.push(JSON.parse(raw));
      res.statusCode = 202;
      return void res.end("{}");
    }
    if (pathname === "/v1/auth/desktop-email/redeem") {
      let raw = "";
      for await (const chunk of req) raw += chunk;
      const link = emailed.find((sent) => sent.email === JSON.parse(raw).token);
      res.statusCode = link ? 200 : 400;
      return void res.end(
        JSON.stringify(link ? { email: link.email, tenant, challenge: link.challenge, state: link.state } : {}),
      );
    }
    if (pathname !== "/v1/auth/broker/claim") return void res.end("{}");
    if (claimsUnavailable) {
      res.statusCode = 503;
      return void res.end("{}");
    }
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    const key = body.ids[0];
    const claimed = claims.has(key) ? null : key;
    claims.add(key);
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ claimed }));
  })().catch(() => {
    res.statusCode = 500;
    res.end();
  });
});
await new Promise<void>((resolve) => core.listen(0, "127.0.0.1", resolve));
const coreUrl = `http://127.0.0.1:${(core.address() as AddressInfo).port}`;
Object.assign(process.env, {
  NODE_ENV: "test",
  PUBLIC_WEB_URL: origin,
  PORTAL_SESSION_SECRET: secret,
  CORE_SIGNING_SECRET: "desktop-core-secret",
  CORE_ORG_ID: browser.org,
  CORE_API_URL: coreUrl,
  PORTAL_LOCAL_AUTH_BYPASS: "0",
});
const { server } = await import("../src/index.ts");
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
test.after(() => {
  server.close();
  core.close();
});
const requestPath = `/auth/desktop?challenge=${challenge}&state=${state}`;
const navGet = { "sec-fetch-dest": "document", "sec-fetch-mode": "navigate" };
const navPost = {
  ...navGet,
  "sec-fetch-site": "same-origin",
  origin,
  "content-type": "application/x-www-form-urlencoded",
};

const rawRequest = (path: string, method = "GET", headers: Record<string, string> = {}, body?: string) =>
  new Promise<{ status: number; headers: IncomingHttpHeaders; text: string }>((resolve, reject) =>
    httpRequest(`${base}${path}`, { method, headers }, (res) => {
      let text = "";
      res.on("data", (c: Buffer) => (text += c));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, text }));
    })
      .on("error", reject)
      .end(body),
  );
const confirmToken = async (sessionCookie = cookie) =>
  (await rawRequest(requestPath, "GET", { ...navGet, cookie: sessionCookie })).text.match(
    /name="confirm" value="([^"]+)"/,
  )![1]!;
const confirmPost = (sessionCookie = cookie, confirm?: string, extra: Record<string, string> = {}) =>
  rawRequest(
    requestPath,
    "POST",
    { ...navPost, cookie: sessionCookie, ...extra },
    confirm ? `confirm=${encodeURIComponent(confirm)}` : "",
  );

async function issue(sessionCookie = cookie) {
  const response = await confirmPost(sessionCookie, await confirmToken(sessionCookie));
  assert.equal(response.status, 200);
  const match = response.text.match(/href="(qm-desktop:[^"]+)"/);
  assert.ok(match);
  const callback = new URL(match[1]!.replaceAll("&amp;", "&"));
  assert.equal(callback.searchParams.get("state"), state);
  return callback.searchParams.get("code")!;
}
function redeem(code: string, proof = verifier, requestOrigin = origin) {
  return fetch(`${base}/auth/desktop/redeem`, {
    method: "POST",
    headers: { origin: requestOrigin },
    body: new URLSearchParams({ code, verifier: proof, state }),
  });
}

test("unauthenticated desktop requests preserve their proof across normal login", async () => {
  const response = await rawRequest(requestPath, "GET", navGet);
  assert.equal(response.status, 303);
  assert.equal(response.headers["cross-origin-opener-policy"], "same-origin");
  assert.equal(new URL(String(response.headers.location), origin).searchParams.get("returnTo"), requestPath);
});

test("GET requires explicit confirmation and cannot mint a code", async () => {
  const response = await rawRequest(requestPath, "GET", { ...navGet, cookie });
  assert.equal(response.status, 200);
  assert.match(response.text, /person@example.test/);
  assert.match(response.text, /method="post"/);
  assert.match(response.text, /name="confirm" value="[^"]+"/);
  assert.doesNotMatch(response.text, /qm-desktop:\/\//);
  assert.equal(response.headers["set-cookie"], undefined);
  assert.equal(response.headers["cache-control"], "no-store");
  assert.equal(response.headers["cross-origin-opener-policy"], "same-origin");
});

test("confirmed sign-in launches the app with a CSP-authorized script and retains the fallback link", async () => {
  const response = await confirmPost(cookie, await confirmToken());
  assert.equal(response.status, 200);
  assert.equal(response.headers["cross-origin-opener-policy"], "same-origin");
  const callback = response.text.match(/id="desktop-launch"[^>]+href="([^"]+)"/)?.[1]?.replaceAll("&amp;", "&");
  const script = response.text.match(/<script>([\s\S]*?)<\/script>/i)?.[1];
  assert.ok(callback?.startsWith("qm-desktop://auth/callback?"));
  assert.ok(script);
  const hash = createHash("sha256").update(script).digest("base64");
  assert.ok(String(response.headers["content-security-policy"] ?? "").includes(`script-src 'sha256-${hash}'`));
  const location = { href: "" };
  runInNewContext(script, {
    window: { location },
    document: {
      getElementById: (id: string) => {
        assert.equal(id, "desktop-launch");
        return { href: callback };
      },
    },
  });
  assert.equal(location.href, callback);
  assert.equal(response.headers["cache-control"], "no-store");
});

test("non-navigation, framed, cross-origin, and missing or mismatched confirm tokens are refused", async () => {
  const token = await confirmToken();
  const other = createHash("sha256").update(randomBytes(32).toString("base64url")).digest("base64url");
  const badChallenge = mintDesktopConfirm(browser, secret, origin, other, state, 600);
  const badSub = mintDesktopConfirm({ ...browser, sub: "other@example.test" }, secret, origin, challenge, state, 600);
  const body = new URLSearchParams({ confirm: token }).toString();
  const blocked = [
    ["fetch GET", rawRequest(requestPath, "GET", { cookie, "sec-fetch-dest": "empty", "sec-fetch-mode": "cors" })],
    [
      "iframe GET",
      rawRequest(requestPath, "GET", { cookie, "sec-fetch-dest": "iframe", "sec-fetch-mode": "navigate" }),
    ],
    ["fetch POST", confirmPost(cookie, token, { "sec-fetch-dest": "empty", "sec-fetch-mode": "cors" })],
    ["iframe POST", confirmPost(cookie, token, { "sec-fetch-dest": "iframe" })],
    [
      "cross-site POST",
      confirmPost(cookie, token, { origin: "https://attacker.test", "sec-fetch-site": "cross-site" }),
    ],
    ["missing site POST", rawRequest(requestPath, "POST", { ...navGet, origin, cookie }, body)],
    ["missing confirm", confirmPost(cookie)],
    ["mismatched challenge", confirmPost(cookie, badChallenge)],
    ["mismatched subject", confirmPost(cookie, badSub)],
  ] as const;
  for (const [label, pending] of blocked) {
    const res = await pending;
    assert.equal(res.status, 403, label);
    assert.equal(res.headers["cross-origin-opener-policy"], "same-origin", label);
    assert.equal(res.headers["set-cookie"], undefined, label);
  }
  assert.equal(openDesktopConfirm(token, browser, secret, origin, challenge, state, Date.now() + 601_000), "expired");
  const expired = await confirmPost(
    cookie,
    mintDesktopConfirm(browser, secret, origin, challenge, state, 600, Date.now() - 601_000),
  );
  assert.equal(expired.status, 410);
  assert.equal(expired.headers["cross-origin-opener-policy"], "same-origin");
  assert.match(expired.text, /Start sign-in again from the QM app/);
  assert.doesNotMatch(expired.text, /method="post"/);
  assert.doesNotMatch(expired.text, /qm-desktop:\/\//);
  for (const h of [{ "service-worker": "script" }, { "sec-fetch-dest": "serviceworker" }] as Record<string, string>[])
    assert.equal((await rawRequest("/api/ui-canvas/s1/script.js?rev=1", "GET", { cookie, ...h })).status, 403);
});

test("wrong proof cannot consume a code and one of concurrent valid redemptions succeeds", async () => {
  const code = await issue();
  assert.equal((await redeem(code, randomBytes(32).toString("base64url"))).status, 400);
  assert.equal((await redeem(code, verifier, "https://attacker.test")).status, 403);
  const results = await Promise.all([redeem(code), redeem(code)]);
  assert.deepEqual(results.map((r) => r.status).sort(), [200, 400]);
  const success = results.find((r) => r.status === 200)!;
  const sessionCookie = success.headers.getSetCookie().find((c) => c.startsWith("portal_session="))!;
  const token = sessionCookie.split(";")[0]!.slice("portal_session=".length);
  const session = openSession(token, deriveKey(secret, "portal.session.v1"), Date.now(), browser.org);
  assert.equal(session?.sub, browser.sub);
  assert.equal(session?.auth, browser.auth);
  assert.equal(session?.exp, browser.exp);
  assert.match(sessionCookie, /HttpOnly/);
});

test("claim store outages fail closed without issuing a session", async () => {
  const code = await issue();
  claimsUnavailable = true;
  try {
    const response = await redeem(code);
    assert.equal(response.status, 503);
    assert.equal(response.headers.get("set-cookie"), null);
  } finally {
    claimsUnavailable = false;
  }
});

test("codes are bounded by signature, audience, organization, state, and browser lifetime", () => {
  const code = mintDesktopLogin(browser, secret, origin, challenge, state);
  const verify = (value = code, target = origin, org = browser.org, when = Date.now(), expectedState = state) =>
    openDesktopLogin(value, verifier, expectedState, secret, target, org, 86400, when);
  assert.ok(verify());
  assert.equal(verify(`${code}x`), null);
  assert.equal(verify(code, "https://other.test"), null);
  assert.equal(verify(code, origin, "other-org"), null);
  assert.equal(verify(code, origin, browser.org, Date.now() + 121_000), null);
  assert.equal(verify(code, origin, browser.org, Date.now(), randomBytes(32).toString("base64url")), null);
  const old = mintDesktopLogin({ ...browser, auth: now - 86401 }, secret, origin, challenge, state);
  assert.equal(verify(old), null);
});

test("desktop handoff renews a browser session near expiry without resetting its original authentication", async () => {
  const testNow = Math.floor(Date.now() / 1000);
  const oldBrowser = { ...browser, auth: testNow - 900_000, iat: testNow - 604_770, exp: testNow + 30 };
  const oldCookie = `portal_session=${seal(oldBrowser, deriveKey(secret, "portal.session.v1"))}`;
  const page = await rawRequest(requestPath, "GET", { ...navGet, cookie: oldCookie });
  assert.equal(page.status, 200);
  assert.ok((page.headers["set-cookie"] ?? []).some((value) => value.startsWith("portal_session=")));
  const code = await issue(oldCookie);
  const effective = openDesktopLogin(
    code,
    verifier,
    state,
    secret,
    origin,
    browser.org,
    2_592_000,
    (testNow + 31) * 1000,
  );
  assert.equal(effective?.session.auth, oldBrowser.auth);
  assert.ok(effective && effective.session.exp >= testNow + 604_800);
});

test("app-only sessions cannot mint desktop sessions", async () => {
  assert.throws(() => mintDesktopLogin({ ...browser, appOnly: true }, secret, origin, challenge, state), /app-only/);
  const appCookie = `portal_session=${seal({ ...browser, appOnly: true }, deriveKey(secret, "portal.session.v1"))}`;
  for (const method of ["GET", "POST"]) {
    const response = await fetch(`${base}${requestPath}`, { method, headers: { origin, cookie: appCookie } });
    assert.equal(response.status, 403);
    assert.equal(response.headers.get("set-cookie"), null);
  }
});

test("a signed-in Mac download carries a single-use install token that signs the app in", async () => {
  const download = await rawRequest("/api/desktop/download", "GET", { cookie });
  assert.equal(download.status, 303);
  const location = new URL(String(download.headers.location), origin);
  assert.equal(location.pathname, "/api/desktop/download");
  const install = location.searchParams.get("install")!;
  const opened = openDesktopInstall(install, secret, origin, browser.org, 86400);
  assert.equal(opened?.session.sub, browser.sub);
  assert.equal(opened?.session.auth, browser.auth);
  assert.equal(openDesktopInstall(install, secret, origin, browser.org, 86400, Date.now() + 901_000), null);
  assert.equal(
    openDesktopInstall(mintDesktopLogin(browser, secret, origin, challenge, state), secret, origin, browser.org, 86400),
    null,
  );
  assert.throws(() => mintDesktopInstall({ ...browser, appOnly: true }, secret, origin), /app-only/);
  const redeemInstall = () =>
    fetch(`${base}/auth/desktop/redeem`, {
      method: "POST",
      headers: { origin },
      body: new URLSearchParams({ install }),
    });
  const first = await redeemInstall();
  assert.equal(first.status, 200);
  const token = first.headers
    .getSetCookie()
    .find((c) => c.startsWith("portal_session="))!
    .split(";")[0]!
    .split("=")[1]!;
  assert.equal(openSession(token, deriveKey(secret, "portal.session.v1"), Date.now(), browser.org)?.sub, browser.sub);
  assert.equal((await redeemInstall()).status, 400);
});

test("an emailed sign-in link opens only the app that asked for it", async () => {
  const ask = (email: string) =>
    fetch(`${base}/auth/desktop/email`, { method: "POST", body: new URLSearchParams({ email, challenge, state }) });
  assert.equal((await ask("person@example.test")).status, 202);
  assert.equal((await ask("nobody@example.test")).status, 202);
  assert.equal((await fetch(`${base}/auth/desktop/email`, { method: "POST", body: "email=x" })).status, 400);
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.deepEqual(emailed[0], { email: "person@example.test", challenge, state });
  const page = await rawRequest("/auth/desktop/link");
  assert.equal(page.status, 200);
  assert.doesNotMatch(page.text, /qm-desktop:/);
  const open = (token: string) =>
    rawRequest(
      "/auth/desktop/link",
      "POST",
      { origin, "sec-fetch-site": "same-origin", "content-type": "application/x-www-form-urlencoded" },
      `token=${encodeURIComponent(token)}`,
    );
  assert.equal((await open("unknown@example.test")).status, 400);
  const launched = await open("person@example.test");
  assert.equal(launched.status, 200);
  const callback = new URL(launched.text.match(/href="(qm-desktop:[^"]+)"/)![1]!.replaceAll("&amp;", "&"));
  const code = callback.searchParams.get("code")!;
  assert.equal(
    openDesktopLogin(code, randomBytes(32).toString("base64url"), state, secret, origin, browser.org, 86400),
    null,
  );
  const signedIn = openDesktopLogin(code, verifier, state, secret, origin, browser.org, 86400);
  assert.equal(signedIn?.session.sub, "person@example.test");
  assert.equal(signedIn?.session.t, tenant);
});
