import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { createServer } from "../src/api/server.ts";
import type { App } from "../src/api/app.ts";
import { CAPABILITY_TTL_MS, CONTROL_PLANE_AUD, mintCapabilityToken } from "../src/auth/capability-token.ts";
import { scopeId } from "../src/types.ts";
import { createPostgresReplayDedupe } from "../src/auth/replay-dedupe.ts";
import { testDatabaseUrl } from "./support/test-database.ts";
import { testCore } from "./support/build-app.ts";

const SECRET = "deploy-always-on-route-secret".repeat(2);

describe("deployment always-on route", () => {
  let server: Server;
  let base: string;
  let flag: boolean | undefined;

  const capFor = (actorId: string) =>
    mintCapabilityToken(
      {
        actorId,
        scopeId: scopeId("personal", actorId),
        audienceScopeId: scopeId("personal", actorId),
        internalAudience: true,
        aud: CONTROL_PLANE_AUD,
        exp: Date.now() + CAPABILITY_TTL_MS,
      },
      SECRET,
    );

  const post = async (path: string, body: unknown, actorId: string) =>
    fetch(`${base}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-agent-capability": await capFor(actorId) },
      body: JSON.stringify(body),
    });

  before(async () => {
    const publishedApp = {
      id: "dep-1",
      name: "warm-app",
      ownerScopeId: scopeId("personal", "U1"),
      createdBy: "U1",
      currentVersion: 1,
      status: "running" as const,
      endpoint: null,
      versions: [{ version: 1, createdAt: 1, entrypoint: "x", snapshotDir: "/tmp" }],
    };
    const app = {
      authorizesCapabilityScope: async () => true,
      roomAudience: async () => ({ internalRoom: true, members: [], audienceSets: [] }),
      getApp: async (id: string) => (id === publishedApp.id || id === publishedApp.name ? publishedApp : null),
      canManageApp: async (_id: string, caller: { actorId: string }) => caller.actorId === "U1",
      setAppAlwaysOn: async (_id: string, alwaysOn: boolean) => {
        flag = alwaysOn;
        return { ...publishedApp, ...(alwaysOn ? { alwaysOn: true } : {}) };
      },
    } as unknown as App;
    server = createServer(app, {
      ...testCore(),
      replayDedupe: createPostgresReplayDedupe(testDatabaseUrl()),
      signingSecret: SECRET,
    });
    await new Promise<void>((resolve) => server.listen(0, resolve));
    base = `http://localhost:${(server.address() as AddressInfo).port}`;
  });

  after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it("lets a manager turn always-on on, by name", async () => {
    const response = await post("/v1/apps/warm-app/always-on", { alwaysOn: true }, "U1");
    assert.equal(response.status, 200);
    const body = (await response.json()) as { app: { alwaysOn?: boolean } };
    assert.equal(body.app.alwaysOn, true);
    assert.equal(flag, true);
  });

  it("rejects a caller who does not manage the app", async () => {
    assert.equal((await post("/v1/apps/warm-app/always-on", { alwaysOn: true }, "U2")).status, 403);
  });

  it("requires a boolean alwaysOn", async () => {
    assert.equal((await post("/v1/apps/warm-app/always-on", { alwaysOn: "yes" }, "U1")).status, 400);
  });

  it("404s an unknown app", async () => {
    assert.equal((await post("/v1/apps/nope/always-on", { alwaysOn: true }, "U1")).status, 404);
  });
});
