import { groupPair, storeGroups } from "./support/directory-fixtures.ts";
import "./support/auto-fake-sprites.ts";

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { createInsecureTestServer } from "../src/api/server.ts";
import { type Core } from "../src/wiring.ts";
import { buildApp, testCore } from "./support/build-app.ts";
import { testConfig } from "./support/test-config.ts";
import { mintCapabilityToken, CAPABILITY_TTL_MS, CONTROL_PLANE_AUD } from "../src/auth/capability-token.ts";
import { liveRunBinding, liveRunStore } from "./support/live-run.ts";

const SECRET = "test-capability-secret";

function start(): { base: string; built: Core; close: () => Promise<void> } {
  const built = buildApp(
    testConfig({
      dataDir: mkdtempSync(join(tmpdir(), "runtime-config-person-authority-")),
      orgId: "default-org",
      capabilitySecret: SECRET,
      seedSkills: false,
    }),
  );
  const server = createInsecureTestServer(built.app, {
    ...testCore(built),
    capabilitySecret: SECRET,
    runs: liveRunStore(),
  });
  server.listen(0);
  return {
    base: `http://localhost:${(server.address() as AddressInfo).port}`,
    built,
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
}

const token = (claims: Record<string, unknown>): Promise<string> =>
  mintCapabilityToken(
    {
      actorId: "alice@default-org",
      scopeId: "group:C123",
      aud: CONTROL_PLANE_AUD,
      exp: Date.now() + CAPABILITY_TTL_MS,
      ...liveRunBinding("alice@default-org"),
      ...claims,
    } as never,
    SECRET,
  );

async function put(base: string, cap: string): Promise<Response> {
  return fetch(`${base}/v1/runtime-config`, {
    method: "PUT",
    headers: { "content-type": "application/json", "x-agent-capability": cap },
    body: JSON.stringify({ modelId: "claude-sonnet-5" }),
  });
}

test("runtime-config accepts a capability carrying a person's authority", async () => {
  const srv = start();
  try {
    await storeGroups(srv.built.directory, [groupPair("C123", "alice@default-org")]);
    const res = await put(srv.base, await token({ internalAudience: true, personAuthority: true }));
    assert.equal(res.status, 200);
    const body = (await res.json()) as {
      effective: { modelId: string; effortLevel: string; fastMode: boolean };
    };
    assert.deepEqual(body.effective, {
      modelId: "claude-sonnet-5",
      effortLevel: "auto",
      fastMode: false,
    });
  } finally {
    await srv.close();
  }
});

test("runtime-config refuses a capability without a person's authority", async () => {
  const srv = start();
  try {
    await storeGroups(srv.built.directory, [groupPair("C123", "alice@default-org")]);
    const res = await put(srv.base, await token({}));
    assert.equal(res.status, 403);
    assert.deepEqual(await res.json(), { error: "authority_required" });
  } finally {
    await srv.close();
  }
});
