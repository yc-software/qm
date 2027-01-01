import { seedMembers } from "./support/directory-fixtures.ts";
import { describe, it, before, after } from "node:test";
import { testTenant } from "./support/test-tenant.ts";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Core } from "../src/wiring.ts";
import { buildApp, testCore } from "./support/build-app.ts";
import { createServer } from "../src/api/server.ts";
import { signRequest } from "../src/auth/source-auth.ts";
import { mintCapabilityToken, CAPABILITY_TTL_MS } from "../src/auth/capability-token.ts";
import { scopeId } from "../src/types.ts";
import { testConfig } from "./support/test-config.ts";
import { createPostgresReplayDedupe } from "../src/auth/replay-dedupe.ts";
import { testDatabaseUrl } from "./support/test-database.ts";
import { ambientTenant } from "../src/tenants/context.ts";

const SECRET = "offboarding-secret".repeat(3);

const member = (principalId: string) => ({ principalId, displayName: principalId, type: "internal" as const });

describe("offboarding: directory sync and the /v1/principals routes drive deactivation (§3)", () => {
  let server: Server;
  let base: string;
  let built: Core;

  const signedPost = (path: string) => {
    const ts = Math.floor(Date.now() / 1000);
    return fetch(`${base}${path}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-timestamp": String(ts),
        "x-signature": signRequest(SECRET, ts, `POST\n${path}\n`),
      },
    });
  };

  before(async () => {
    built = buildApp(
      testConfig({
        dataDir: mkdtempSync(join(tmpdir(), "offboarding-")),
        signingSecret: SECRET,
        emailAuthPrincipals: ["allowed@example.com"],
      }),
    );
    await built.identity.refresh();
    server = createServer(built.app, {
      ...testCore(built),
      replayDedupe: createPostgresReplayDedupe(testDatabaseUrl()),
      signingSecret: SECRET,
    });
    await new Promise<void>((resolve) => server.listen(0, resolve));
    base = `http://localhost:${(server.address() as AddressInfo).port}`;
  });

  after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it("a roster swap that drops a member deactivates them; reappearing reactivates", async () => {
    await seedMembers(built.app, [member("U-stay"), member("U-leave")]);
    assert.equal(built.identity.classify("U-leave").type, "internal");

    await seedMembers(built.app, [member("U-stay")]);
    assert.equal(built.identity.classify("U-leave").type, "guest");
    assert.equal(built.identity.classify("U-stay").type, "internal");
    assert.ok(
      (await built.auditLog.events(testTenant)).some(
        (e) => e.action === "principal.deactivate" && e.principalId === "U-leave",
      ),
    );

    await seedMembers(built.app, [member("U-stay"), member("U-leave")]);
    assert.equal(built.identity.classify("U-leave").type, "internal");
    assert.ok(
      (await built.auditLog.events(testTenant)).some(
        (e) => e.action === "principal.reactivate" && e.principalId === "U-leave",
      ),
    );
  });

  it("a message to a person no chat surface knows lands in a web conversation of their own", async () => {
    await seedMembers(built.app, [member("U-stay")]);
    const send = (recipient: string) =>
      built.app.reachNow({
        tenant: ambientTenant(),
        senderId: "U-stay",
        senderScope: scopeId("personal", "U-stay"),
        recipient,
        text: "hi",
      });
    const offChat = await send("allowed@example.com");
    assert.ok(offChat.ok, JSON.stringify(offChat));
    assert.equal(offChat.delivery.destination.type, "web");
    assert.equal(offChat.delivery.destination.target, "web:allowed@example.com:direct");
    const onChat = await send("U-stay");
    assert.ok(onChat.ok, JSON.stringify(onChat));
    assert.equal(onChat.delivery.destination.type, "principal");
  });

  it("a Slack roster omission does not deactivate or hide a configured email-auth principal", async () => {
    await seedMembers(built.app, [member("U-stay"), member("allowed@example.com")]);
    await seedMembers(built.app, [member("U-stay")]);

    assert.equal(built.identity.classify("allowed@example.com").type, "internal");
    const resolved = await built.app.resolveRecipient("allowed@example.com");
    assert.equal(resolved.kind, "one");
    if (resolved.kind === "one") {
      assert.equal(resolved.member.principalId, "allowed@example.com");
      assert.equal(resolved.member.displayName, "allowed@example.com");
    }
    assert.ok(
      !(await built.auditLog.events(testTenant)).some(
        (e) => e.action === "principal.deactivate" && e.principalId === "allowed@example.com",
      ),
    );
  });

  it("the deactivate/reactivate routes flip classification and are audited", async () => {
    const off = await signedPost("/v1/principals/U-manual/deactivate");
    assert.equal(off.status, 200);
    assert.deepEqual(await off.json(), { ok: true, principalId: "U-manual", active: false });
    assert.equal(built.identity.classify("U-manual").type, "guest");

    await seedMembers(built.app, [member("U-manual")]);
    assert.equal(built.identity.classify("U-manual").type, "guest");

    const on = await signedPost("/v1/principals/U-manual/reactivate");
    assert.equal(on.status, 200);
    assert.deepEqual(await on.json(), { ok: true, principalId: "U-manual", active: true });
    assert.equal(built.identity.classify("U-manual").type, "internal");
    assert.ok(
      (await built.auditLog.events(testTenant)).some(
        (e) => e.action === "principal.reactivate" && e.principalId === "U-manual",
      ),
    );
  });

  it("an agent capability token cannot reach the principals routes (source-auth only)", async () => {
    const cap = await mintCapabilityToken(
      { actorId: "U-stay", scopeId: scopeId("personal", "U-stay"), exp: Date.now() + CAPABILITY_TTL_MS },
      SECRET,
    );
    const res = await fetch(`${base}/v1/principals/U-stay/deactivate`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-agent-capability": cap },
    });
    assert.equal(res.status, 401);
  });
});
