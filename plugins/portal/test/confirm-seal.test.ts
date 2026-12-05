import test from "node:test";
import assert from "node:assert/strict";
import { createServer, request } from "node:http";
import type { AddressInfo } from "node:net";
import { deriveKey, seal } from "../src/session.ts";
import { PORTAL_IDENTITY_HEADER, verifyPortalIdentity } from "../../chassis/src/portal-identity.ts";

const identitySecret = "confirm-seal-portal-identity-secret-32+";
const sessionSecret = "confirm-seal-session-secret-at-least-32c";
const signingSecret = "confirm-seal-core-signing-secret-32-chars";
const seen: Array<{ method: string; path: string; person: string | undefined; body: string }> = [];
const core = createServer(async (req, res) => {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  const path = (req.url ?? "").split("?")[0]!;
  if (!path.startsWith("/v1/bot-confirmations/")) {
    res.setHeader("content-type", "application/json");
    return void res.end("{}");
  }
  const header = req.headers[PORTAL_IDENTITY_HEADER];
  const actor = typeof header === "string" ? verifyPortalIdentity(header, identitySecret, Date.now()) : null;
  seen.push({
    method: req.method ?? "",
    path,
    person: actor?.p,
    body: Buffer.concat(chunks).toString("utf8"),
  });
  res.writeHead(200, { "content-type": "text/html; charset=utf-8", "content-security-policy": "default-src 'none'" });
  res.end("<h1>sheet</h1>");
});
await new Promise<void>((resolve) => core.listen(0, "127.0.0.1", resolve));
Object.assign(process.env, {
  PUBLIC_WEB_URL: "http://portal.test",
  PORTAL_SESSION_SECRET: sessionSecret,
  CORE_SIGNING_SECRET: signingSecret,
  PORTAL_IDENTITY_SECRET: identitySecret,
  CORE_API_URL: `http://127.0.0.1:${(core.address() as AddressInfo).port}`,
});
const { server } = await import("../src/index.ts");
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
test.after(() => {
  server.close();
  core.close();
});

const now = Math.floor(Date.now() / 1000);
const cookie = `portal_session=${encodeURIComponent(
  seal(
    { k: "session", sub: "devon@acme", org: "acme", iat: now, exp: now + 3600 },
    deriveKey(sessionSecret, "portal.session.v1"),
  ),
)}`;
const NAVIGATION = { "sec-fetch-dest": "document", "sec-fetch-mode": "navigate" };

function hit(method: string, path: string, headers: Record<string, string>, body = "") {
  return new Promise<{ status: number; headers: Record<string, unknown> }>((resolve, reject) => {
    const sent = request(
      {
        host: "127.0.0.1",
        port: (server.address() as AddressInfo).port,
        method,
        path,
        headers: { cookie, ...headers },
      },
      (res) => {
        res.resume();
        res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers }));
      },
    );
    sent.on("error", reject);
    sent.end(body);
  });
}

test("a confirmation sheet is served only to a real page navigation and commits only from its own form", async () => {
  const scripted = await hit("GET", "/confirm/bx_1", { "sec-fetch-dest": "empty", "sec-fetch-mode": "cors" });
  const framed = await hit("GET", "/confirm/bx_1", { "sec-fetch-dest": "iframe", "sec-fetch-mode": "navigate" });
  const bare = await hit("POST", "/confirm/bx_1", { "content-type": "application/x-www-form-urlencoded" }, "nonce=n");
  const foreign = await hit("POST", "/confirm/bx_1", { ...NAVIGATION, origin: "http://evil.test" }, "nonce=n");
  assert.deepEqual([scripted.status, framed.status, bare.status, foreign.status], [403, 403, 403, 403]);
  assert.deepEqual(seen, [], "a refused request never reaches core");

  const sheet = await hit("GET", "/confirm/bx_1", NAVIGATION);
  assert.equal(sheet.status, 200);
  assert.equal(sheet.headers["cross-origin-opener-policy"], "same-origin");
  assert.equal(sheet.headers["content-security-policy"], "default-src 'none'");
  assert.equal(sheet.headers["x-frame-options"], "DENY");
  assert.equal(sheet.headers["cache-control"], "no-store");
  const sent = await hit(
    "POST",
    "/confirm/bx_1",
    { ...NAVIGATION, origin: "http://portal.test", "sec-fetch-site": "same-origin" },
    "seal=s&decision=send",
  );
  assert.equal(sent.status, 200);
  assert.deepEqual(seen, [
    { method: "GET", path: "/v1/bot-confirmations/bx_1", person: "devon@acme", body: "" },
    {
      method: "POST",
      path: "/v1/bot-confirmations/bx_1",
      person: "devon@acme",
      body: JSON.stringify({ form: "seal=s&decision=send" }),
    },
  ]);
});

test("no script on the app origin can be registered as a service worker", async () => {
  const worker = { "service-worker": "script", "sec-fetch-dest": "serviceworker" };
  for (const path of [
    "/api/ui-canvas/s1/script.js?rev=1",
    "/api/sessions/s1/drive/content?path=sw.js",
    "/confirm/bx_1",
  ])
    assert.equal((await hit("GET", path, worker)).status, 403, path);
});
