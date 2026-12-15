import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { deriveKey, seal } from "../src/session.ts";
import { PORTAL_IDENTITY_HEADER, verifyPortalIdentity } from "../../chassis/src/portal-identity.ts";

const identitySecret = "slack-account-portal-identity-secret-32";
const calls: string[] = [];
const core = createServer((req, res) => {
  const url = new URL(req.url ?? "/", "http://core.test");
  res.setHeader("content-type", "application/json");
  if (!url.pathname.startsWith("/v1/slack/account-link/")) return void res.end("{}");
  const header = req.headers[PORTAL_IDENTITY_HEADER];
  const actor = typeof header === "string" ? verifyPortalIdentity(header, identitySecret, Date.now()) : null;
  calls.push(`${req.method} ${url.pathname} as ${actor?.p}`);
  const states: Record<string, string> = { GET: "ready", POST: "connected" };
  const state = url.pathname.endsWith("/undo") ? "disconnected" : states[req.method ?? ""];
  res.end(JSON.stringify({ state, slack: "Ada <Acme>" }));
});
await new Promise<void>((resolve) => core.listen(0, "127.0.0.1", resolve));
const sessionSecret = "slack-account-session-secret-at-least-32";
Object.assign(process.env, {
  PUBLIC_WEB_URL: "http://portal.test",
  PORTAL_SESSION_SECRET: sessionSecret,
  CORE_SIGNING_SECRET: "slack-account-core-signing-secret-32chars",
  PORTAL_IDENTITY_SECRET: identitySecret,
  CORE_API_URL: `http://127.0.0.1:${(core.address() as AddressInfo).port}`,
});
const { server } = await import("../src/index.ts");
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
const page = `http://127.0.0.1:${(server.address() as AddressInfo).port}/connect/slack-account/ticket.one`;
test.after(() => {
  server.close();
  core.close();
});

const now = Math.floor(Date.now() / 1000);
const cookie = `portal_session=${encodeURIComponent(
  seal(
    { k: "session", sub: "oidc:idp:founder", org: "acme", iat: now, exp: now + 3600 },
    deriveKey(sessionSecret, "portal.session.v1"),
  ),
)}`;

test("the Slack account link asks for sign-in first and changes nothing without one", async () => {
  const opened = await fetch(page, { redirect: "manual" });
  assert.equal(opened.status, 302);
  assert.equal(opened.headers.get("location"), "/auth/login?returnTo=%2Fconnect%2Fslack-account%2Fticket.one");
  const posted = await fetch(page, { method: "POST", redirect: "manual" });
  assert.equal(posted.headers.get("location"), "/connect/slack-account/ticket.one");
  assert.deepEqual(calls, []);
});

test("a signed-in person confirms on the page, and another site cannot confirm for them", async () => {
  const ready = await fetch(page, { headers: { cookie } });
  const html = await ready.text();
  assert.equal(ready.status, 200);
  assert.match(html, /<form method="post" action="\/connect\/slack-account\/ticket\.one">/);
  assert.match(html, /Ada &lt;Acme&gt;/);

  const forged = await fetch(page, { method: "POST", headers: { cookie, origin: "https://elsewhere.test" } });
  assert.equal(forged.status, 403);
  const confirmed = await fetch(page, { method: "POST", headers: { cookie, origin: "http://portal.test" } });
  const done = await confirmed.text();
  assert.match(done, /all set/);
  assert.match(done, /<form method="post" action="\/connect\/slack-account\/ticket\.one\/undo">/);
  const undone = await fetch(`${page}/undo`, { method: "POST", headers: { cookie, origin: "http://portal.test" } });
  assert.match(await undone.text(), /Not connected/);
  assert.deepEqual(calls, [
    "GET /v1/slack/account-link/ticket.one as oidc:idp:founder",
    "POST /v1/slack/account-link/ticket.one as oidc:idp:founder",
    "POST /v1/slack/account-link/ticket.one/undo as oidc:idp:founder",
  ]);
});
