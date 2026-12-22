import "./support/auto-fake-sprites.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { buildApp, testCore } from "./support/build-app.ts";
import { createServer } from "../src/api/server.ts";
import { scopeId } from "../src/types.ts";
import { mintCapabilityToken, CAPABILITY_TTL_MS, CONTROL_PLANE_AUD } from "../src/auth/capability-token.ts";
import type { CapabilityClaims } from "../src/auth/capability-token.ts";
import type { SessionStateEvent } from "../src/runs/session-state-bus.ts";
import { uiStateId } from "../src/surfaces/ui-state.ts";
import { testConfig } from "./support/test-config.ts";
import { createPostgresReplayDedupe } from "../src/auth/replay-dedupe.ts";
import { testDatabaseUrl } from "./support/test-database.ts";
import { liveRun, liveRunBinding } from "./support/live-run.ts";

const SECRET = "preferences-test-secret-value!".repeat(2);

test("the agent reads and sets only the asking person's own preferences, and tells their open app", async () => {
  const built = buildApp(testConfig({ signingSecret: SECRET }));
  const runs = new Map([
    ["run-1", { ...liveRun("U1", "web:U1:prefs"), id: "run-1" }],
    ["run-2", { ...liveRun("U2", "web:U2:prefs"), id: "run-2" }],
  ]);
  const server = createServer(built.app, {
    ...testCore(built),
    replayDedupe: createPostgresReplayDedupe(testDatabaseUrl()),
    signingSecret: SECRET,
    runs: { get: async (id: string) => runs.get(id) ?? null } as never,
  });
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const events: SessionStateEvent[] = [];
  built.sessionStateBus.subscribe((event) => void (event.state === "ui" && events.push(event)));
  const call = async (who: "U1" | "U2", method: string, path: string, body?: unknown, extra = {}) => {
    const claims: CapabilityClaims = {
      actorId: who,
      scopeId: scopeId("personal", who),
      aud: CONTROL_PLANE_AUD,
      exp: Date.now() + CAPABILITY_TTL_MS,
      internalAudience: true,
      personAuthority: true,
      ...liveRunBinding(who),
      runId: who === "U1" ? "run-1" : "run-2",
      threadRef: `web:${who}:prefs`,
      sessionId: `s-${who}`,
      ...extra,
    };
    const r = await fetch(`http://localhost:${(server.address() as AddressInfo).port}${path}`, {
      method,
      headers: { "content-type": "application/json", "x-agent-capability": await mintCapabilityToken(claims, SECRET) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: r.status, body: (await r.json()) as any };
  };
  try {
    const before = await call("U1", "GET", "/v1/preferences");
    assert.deepEqual(before.body.preferences["always-steer"], { value: false, choices: [false, true] });

    const set = await call("U1", "PUT", "/v1/preferences/always-steer", { value: true });
    assert.equal(set.status, 200);
    assert.equal(set.body.preferences["always-steer"].value, true);
    assert.equal((await built.uiState.get(uiStateId("U1", "always-steer")))?.value, true);
    assert.deepEqual(
      events.map((e) => [e.participants, e.ui]),
      [[["U1"], { kind: "preferences" }]],
    );

    assert.equal((await call("U2", "GET", "/v1/preferences")).body.preferences["always-steer"].value, false);
    assert.equal((await call("U1", "PUT", "/v1/preferences/always-steer", { value: "yes" })).status, 400);
    assert.equal((await call("U1", "PUT", "/v1/preferences/split-canvas", { value: {} })).status, 404);
    for (const extra of [{ personAuthority: false }, { botActor: true }])
      assert.equal((await call("U1", "PUT", "/v1/preferences/always-steer", { value: false }, extra)).status, 403);
    assert.equal((await built.uiState.get(uiStateId("U1", "always-steer")))?.value, true);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
