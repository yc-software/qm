import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { z } from "zod";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { createServer } from "../src/api/server.ts";
import type { App } from "../src/api/app.ts";
import { CAPABILITY_TTL_MS, CONTROL_PLANE_AUD, mintCapabilityToken } from "../src/auth/capability-token.ts";
import { scopeId } from "../src/types.ts";
import { createPostgresReplayDedupe } from "../src/auth/replay-dedupe.ts";
import { testDatabaseUrl } from "./support/test-database.ts";
import { testCore } from "./support/build-app.ts";

const SECRET = "deploy-saved-edits-route-secret".repeat(2);
const APP = {
  id: "d1",
  name: "app",
  ownerScopeId: scopeId("personal", "owner"),
  createdBy: "owner",
  currentVersion: 1,
  status: "running",
  public: false,
  createdAt: 1,
  updatedAt: 1,
  versions: [{ version: 1, createdAt: 1, entrypoint: "npm start", snapshotDir: "/unused" }],
};

describe("deployment view with saved edits", () => {
  let server: Server;
  let base: string;

  const get = async (actorId: string) => {
    const cap = await mintCapabilityToken(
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
    const r = await fetch(`${base}/v1/apps/d1`, { headers: { "x-agent-capability": cap } });
    return z
      .object({ app: z.object({ savedEdits: z.unknown().optional(), served: z.unknown().optional() }) })
      .parse(await r.json()).app;
  };

  before(async () => {
    const app = {
      authorizesCapabilityScope: async () => true,
      roomAudience: async () => ({ internalRoom: true, members: [] }),
      getApp: async () => APP,
      appGitPermissionFor: async (_id: string, who: { actorId: string }) =>
        who.actorId === "owner" ? "write" : "read",
      canManageApp: async (_id: string, who: { actorId: string }) => who.actorId === "owner",
      canManageArtifactHome: async (_home: string, _createdBy: string, who: string) => who === "owner",
      appGitUrlFor: async () => null,
      appUrl: () => undefined,
      appLiveEdit: async () => ({
        draft: {
          deploymentId: "d1",
          commit: "c",
          entrypoint: "npm run dev",
          hot: true,
          savedBy: "owner",
          savedAt: 5,
          reloads: 1,
          failure: "build failed",
        },
      }),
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

  it("shows a publisher the saved edits and the last publish failure", async () => {
    assert.deepEqual(await get("owner"), {
      savedEdits: { commit: "c", savedAt: 5, publishFailure: "build failed" },
      served: { version: 1, live: 1 },
    });
  });

  it("hides them from a viewer", async () => {
    assert.deepEqual(await get("viewer"), {});
  });
});
