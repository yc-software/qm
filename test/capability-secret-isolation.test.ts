import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Core } from "../src/wiring.ts";
import { buildApp, testCore } from "./support/build-app.ts";
import { createServer } from "../src/api/server.ts";
import { mintCapabilityToken, CONTROL_PLANE_AUD, CAPABILITY_TTL_MS } from "../src/auth/capability-token.ts";
import { testConfig } from "./support/test-config.ts";
import { createPostgresReplayDedupe } from "../src/auth/replay-dedupe.ts";
import { testDatabaseUrl } from "./support/test-database.ts";
import { personalScope } from "../src/types.ts";
import { signedRequestHeaders } from "../plugins/chassis/src/source-auth-sign.ts";

const SOURCE = "shared-source-auth-secret-for-tests-0001";
const CAP = "core-only-capability-secret-for-tests-01";
const SOURCE_PREVIOUS = "rotated-out-source-auth-secret-for-tests";
const CAP_PREVIOUS = "rotated-out-capability-secret-for-tests1";

describe("capability tokens verify under the core-only capability secret, not the shared source-auth secret", () => {
  let server: Server;
  let base: string;
  let built: Core;

  const cap = async (secret: string) =>
    mintCapabilityToken(
      { actorId: "U1", scopeId: personalScope("U1"), aud: CONTROL_PLANE_AUD, exp: Date.now() + CAPABILITY_TTL_MS },
      secret,
    );

  before(async () => {
    built = buildApp(testConfig({ dataDir: mkdtempSync(join(tmpdir(), "cap-iso-")), signingSecret: SOURCE }));
    server = createServer(built.app, {
      ...testCore(built),
      replayDedupe: createPostgresReplayDedupe(testDatabaseUrl()),
      signingSecret: SOURCE,
      signingSecretPrevious: SOURCE_PREVIOUS,
      capabilitySecret: CAP,
      capabilitySecretPrevious: CAP_PREVIOUS,
    });
    await new Promise<void>((resolve) => server.listen(0, resolve));
    base = `http://localhost:${(server.address() as AddressInfo).port}`;
  });

  after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  const apis = (token: string) => fetch(`${base}/v1/apis`, { headers: { "x-agent-capability": token } });

  it("accepts a capability signed with the capability secret", async () => {
    assert.equal((await apis(await cap(CAP))).status, 200);
  });

  it("rejects a capability forged with only the shared source-auth secret (what a surface holds)", async () => {
    assert.equal((await apis(await cap(SOURCE))).status, 401);
  });

  it("accepts a capability signed with the previous capability secret during rotation, never the previous source secret", async () => {
    assert.equal((await apis(await cap(CAP_PREVIOUS))).status, 200);
    assert.equal((await apis(await cap(SOURCE_PREVIOUS))).status, 401);
  });

  it("accepts a source-signed request under the previous source secret during rotation", async () => {
    const path = "/v1/auth/broker/host-tenant?host=example.com";
    const signed = async (secret: string) =>
      (await fetch(`${base}${path}`, { headers: signedRequestHeaders(secret, "GET", path) })).status;
    assert.deepEqual(
      [await signed(SOURCE), await signed(SOURCE_PREVIOUS), await signed(CAP_PREVIOUS)],
      [200, 200, 401],
    );
  });
});

describe("createServer refuses to boot enforcement that a surface could bypass", () => {
  let built: Core;
  before(() => {
    built = buildApp(testConfig({ dataDir: mkdtempSync(join(tmpdir(), "cap-failclosed-")), signingSecret: SOURCE }));
  });

  const boot = (extra: Record<string, unknown>) =>
    createServer(built.app, {
      ...testCore(built),
      replayDedupe: createPostgresReplayDedupe(testDatabaseUrl()),
      signingSecret: SOURCE,
      requireSignedPortalIdentity: true,
      ...extra,
    });

  it("throws when CAPABILITY_SECRET is absent (it would fall back to the source secret)", () => {
    assert.throws(
      () => boot({ portalIdentitySecret: "portal-only-identity-secret-for-tests-01" }),
      /CAPABILITY_SECRET is not set/,
    );
  });

  it("throws when PORTAL_IDENTITY_SECRET is absent", () => {
    assert.throws(() => boot({ capabilitySecret: CAP }), /PORTAL_IDENTITY_SECRET is not set/);
  });

  it("throws when a split secret equals CORE_SIGNING_SECRET", () => {
    assert.throws(
      () => boot({ capabilitySecret: SOURCE, portalIdentitySecret: "portal-only-identity-secret-for-tests-01" }),
      /CAPABILITY_SECRET must differ/,
    );
    assert.throws(
      () => boot({ capabilitySecret: CAP, portalIdentitySecret: SOURCE }),
      /PORTAL_IDENTITY_SECRET must differ/,
    );
  });

  it("throws when portal identity and capability signing share a key", () => {
    assert.throws(
      () => boot({ capabilitySecret: CAP, portalIdentitySecret: CAP }),
      /PORTAL_IDENTITY_SECRET must differ from CAPABILITY_SECRET/,
    );
  });

  it("boots when both split secrets are present and distinct", () => {
    const server = boot({ capabilitySecret: CAP, portalIdentitySecret: "portal-only-identity-secret-for-tests-01" });
    assert.ok(server);
    server.close();
  });

  it("does not gate when enforcement is off, even with shared secrets", () => {
    const server = createServer(built.app, {
      ...testCore(built),
      replayDedupe: createPostgresReplayDedupe(testDatabaseUrl()),
      signingSecret: SOURCE,
    });
    assert.ok(server);
    server.close();
  });

  it("production refuses an unauthenticated core unless explicitly isolated", () => {
    assert.throws(() => createServer(built.app, { ...testCore(built), production: true }), /CORE_SIGNING_SECRET/);
    const server = createServer(built.app, { ...testCore(built), production: true, allowUnauthenticatedCore: true });
    server.close();
  });

  it("production enables signed-identity enforcement without a separate opt-in", () => {
    assert.throws(
      () =>
        createServer(built.app, {
          ...testCore(built),
          replayDedupe: createPostgresReplayDedupe(testDatabaseUrl()),
          production: true,
          signingSecret: SOURCE,
        }),
      /CAPABILITY_SECRET is not set/,
    );
  });
});
