import "./support/auto-fake-sprites.ts";

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { createInsecureTestServer } from "../src/api/server.ts";
import { buildApp } from "../src/wiring.ts";
import type { SpawnMeta } from "../src/types.ts";
import { testConfig } from "./support/test-config.ts";
import { personalScope } from "../src/types.ts";
import { testCore } from "./support/build-app.ts";

test("GET /v1/sessions rows carry no spawn metadata or entry flag", async () => {
  const built = buildApp(testConfig({ dataDir: mkdtempSync(join(tmpdir(), "lean-list-")) }));
  const child = await built.sessions.getOrCreateByThread(
    "subagent:root:2",
    "dm",
    personalScope("U1"),
    undefined,
    "web",
  );
  await built.sessions.setSpawnMeta(child.id, {
    surface: "web",
    conversation: { kind: "dm", threadRef: "web:U1:root", audience: [] },
    actor: { id: "U1", type: "internal" },
  } as unknown as SpawnMeta);
  await built.sessions.addParticipant(child.id, "U1", "Research task");
  const server = createInsecureTestServer(built.app, testCore(built));
  server.listen(0);
  try {
    const port = (server.address() as AddressInfo).port;
    const res = await fetch(`http://localhost:${port}/v1/sessions?principalId=U1`);
    assert.equal(res.status, 200);
    const body = (await res.json()) as { sessions: Record<string, unknown>[] };
    const row = body.sessions.find((session) => session.id === child.id);
    assert.ok(row);
    assert.equal(row.title, "Research task");
    for (const field of ["spawnMeta", "hasEntries"]) assert.equal(field in row, false, field);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await built.runtime.stop();
  }
});
