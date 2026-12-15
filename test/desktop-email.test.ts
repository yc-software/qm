import "./support/auto-fake-sprites.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { createInsecureTestServer } from "../src/api/server.ts";
import { buildApp, testCore } from "./support/build-app.ts";
import { mintSignedPayload, verifySignedPayload } from "../src/auth/signed-token.ts";
import type { Mailer } from "../plugins/chassis/src/resend.ts";
import { testConfig } from "./support/test-config.ts";
import { testTenant as tenant } from "./support/test-tenant.ts";

const SECRET = "desktop-email-test-secret".repeat(2);
const PORTAL = "https://portal.example.com";
const challenge = "c".repeat(43);
const state = "s".repeat(43);

function start() {
  const sent: Array<{ to: string; text: string; html: string }> = [];
  const mailer: Mailer = {
    async send(message) {
      sent.push(message);
      return "msg-1";
    },
  };
  const built = buildApp(testConfig({ dataDir: mkdtempSync(join(tmpdir(), "desktop-email-")) }));
  const server = createInsecureTestServer(built.app, {
    ...testCore(built),
    portalUrl: PORTAL,
    portalIdentitySecret: SECRET,
    inviteMailer: mailer,
    emailAuthDomain: "corp.example",
  });
  server.listen(0);
  const base = `http://localhost:${(server.address() as AddressInfo).port}`;
  const post = (path: string, body: unknown) =>
    fetch(`${base}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  const settle = () => new Promise((resolve) => setTimeout(resolve, 200));
  return { sent, post, settle, close: () => new Promise<void>((r) => server.close(() => r())) };
}

test("desktop sign-in emails a single-use link to an admitted address and stays silent otherwise", async () => {
  const s = start();
  try {
    assert.equal(
      (await s.post("/v1/auth/desktop-email/send", { email: "a@corp.example", challenge, state: "x" })).status,
      400,
    );
    assert.equal(
      (await s.post("/v1/auth/desktop-email/send", { email: "a@elsewhere.example", challenge, state })).status,
      202,
    );
    await s.settle();
    assert.equal(s.sent.length, 0);
    assert.equal(
      (await s.post("/v1/auth/desktop-email/send", { email: "A@corp.example", challenge, state })).status,
      202,
    );
    assert.equal(
      (await s.post("/v1/auth/desktop-email/send", { email: "a@corp.example", challenge, state })).status,
      202,
    );
    await s.settle();
    assert.equal(s.sent.length, 1, "a second request within the minute sends nothing");
    assert.equal(s.sent[0]!.to, "a@corp.example");
    const link = new URL(s.sent[0]!.text.match(/https:\/\/portal\.example\.com\S+/)![0]);
    assert.equal(link.pathname, "/auth/desktop/link");
    const token = new URLSearchParams(link.hash.slice(1)).get("token")!;
    const claims: any = await verifySignedPayload(token, SECRET);
    const redeem = (value: string) => s.post("/v1/auth/desktop-email/redeem", { token: value });
    assert.equal((await redeem(await mintSignedPayload({ ...claims, exp: Date.now() - 1 }, SECRET))).status, 400);
    assert.equal((await redeem(await mintSignedPayload({ ...claims, purpose: "invite" }, SECRET))).status, 400);
    assert.equal(
      (await redeem(await mintSignedPayload({ ...claims, email: "b@elsewhere.example" }, SECRET))).status,
      403,
    );
    const first = await redeem(token);
    assert.equal(first.status, 200);
    assert.deepEqual(await first.json(), { email: "a@corp.example", tenant: tenant.id, challenge, state });
    assert.equal((await redeem(token)).status, 400);
  } finally {
    await s.close();
  }
});
