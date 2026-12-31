import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { createServer } from "../src/api/server.ts";
import type { App, RedeployInput } from "../src/api/app.ts";
import { CONTROL_PLANE_AUD, mintCapabilityToken } from "../src/auth/capability-token.ts";
import { signRequest } from "../src/auth/source-auth.ts";
import { mintSignedPayload } from "../src/auth/signed-token.ts";
import { scopeId } from "../src/types.ts";
import { createPostgresReplayDedupe } from "../src/auth/replay-dedupe.ts";
import { testDatabaseUrl } from "./support/test-database.ts";
import { testCore } from "./support/build-app.ts";

const SECRET = "deploy-redeploy-route-secret".repeat(2);
const PID = "deploy-redeploy-route-portal".repeat(2);

describe("deployment redeploy route", () => {
  let server: Server;
  let base: string;
  let received: RedeployInput | undefined;

  const post = async (path: string, body: unknown, imp?: string) => {
    const raw = JSON.stringify(body);
    const ts = Math.floor(Date.now() / 1000);
    return fetch(`${base}${path}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-timestamp": String(ts),
        "x-signature": signRequest(SECRET, ts, `POST\n${path}\n${raw}`),
        "x-portal-identity": await mintSignedPayload({ p: "U1", imp, exp: Date.now() + 60_000 }, PID),
      },
      body: raw,
    });
  };

  before(async () => {
    const publishedApp = {
      id: "dep-1",
      name: "envy",
      ownerScopeId: scopeId("personal", "U1"),
      createdBy: "U1",
      currentVersion: 1,
      status: "running" as const,
      endpoint: null,
      versions: [{ version: 1, createdAt: 1, entrypoint: "x", snapshotDir: "/tmp" }],
    };
    const app = {
      getApp: async (id: string) => (id === publishedApp.id || id === publishedApp.name ? publishedApp : null),
      canManageApp: async () => true,
      authorizesCapabilityScope: async () => true,
      redeploy: async (_id: string, input: RedeployInput) => {
        received = input;
        return publishedApp;
      },
    } as unknown as App;
    server = createServer(app, {
      ...testCore(),
      replayDedupe: createPostgresReplayDedupe(testDatabaseUrl()),
      signingSecret: SECRET,
      portalIdentitySecret: PID,
    });
    await new Promise<void>((resolve) => server.listen(0, resolve));
    base = `http://localhost:${(server.address() as AddressInfo).port}`;
  });

  after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it("forwards env, home files and alwaysOn to the deploy service and answers with the view", async () => {
    const body = {
      entrypoint: "node app.js",
      files: [{ path: "app.js", data: "listen" }],
      homeFiles: [{ path: ".npmrc", data: "token" }],
      env: { DB_URL: "postgres://one" },
      alwaysOn: false,
    };
    const response = await post("/v1/apps/envy/redeploy", body);
    assert.equal(response.status, 200);
    assert.deepEqual(received, { ...body, actor: "U1", publisherAuthority: true });
    const { app: publishedApp } = (await response.json()) as {
      app: { versions: Record<string, unknown>[] };
    };
    assert.deepEqual(Object.keys(publishedApp.versions[0]!), ["version", "createdAt"], "no snapshot paths or env");
  });

  it("does not accept turn capabilities on source-only version routes", async () => {
    const scope = scopeId("personal", "U1");
    const token = await mintCapabilityToken(
      {
        actorId: "U1",
        scopeId: scope,
        audienceScopeId: scope,
        personAuthority: true,
        internalAudience: true,
        aud: CONTROL_PLANE_AUD,
        exp: Date.now() + 60_000,
      },
      SECRET,
    );
    for (const action of ["redeploy", "rollback"]) {
      const res = await fetch(`${base}/v1/apps/envy/${action}`, {
        method: "POST",
        headers: { "x-agent-capability": token, "content-type": "application/json" },
        body: "{}",
      });
      assert.equal(res.status, 403);
    }
  });

  it("does not grant publisher authority to an impersonating operator", async () => {
    const body = { entrypoint: "node app.js", files: [] };
    const response = await post("/v1/apps/envy/redeploy", body, "U2");
    assert.equal(response.status, 200);
    assert.deepEqual(received, { ...body, actor: "U1", publisherAuthority: false });
  });

  it("still requires an entrypoint and files", async () => {
    assert.equal((await post("/v1/apps/envy/redeploy", { env: { A: "1" } })).status, 400);
  });

  it("rejects malformed optional fields", async () => {
    const valid = { entrypoint: "node app.js", files: [] };
    for (const bad of [
      { publisherAuthority: true },
      { botActor: false },
      { alwaysOn: "false" },
      { env: "DB=two" },
      { env: null },
      { env: ["A=1"] },
      { homeFiles: null },
    ]) {
      const response = await post("/v1/apps/envy/redeploy", { ...valid, ...bad });
      assert.equal(response.status, 400, JSON.stringify(bad));
    }
  });
});
