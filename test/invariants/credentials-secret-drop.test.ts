import "../support/auto-fake-sprites.ts";

import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { type Core } from "../../src/wiring.ts";
import { buildApp, testCore } from "../support/build-app.ts";
import { createServer } from "../../src/api/server.ts";
import { mintCapabilityToken, CAPABILITY_TTL_MS } from "../../src/auth/capability-token.ts";
import { signedRequestHeaders } from "../../plugins/chassis/src/source-auth-sign.ts";
import { scopeId } from "../../src/types.ts";
import { testConfig } from "../support/test-config.ts";
import { materializeGrant } from "../support/materialize-grant.ts";
import { testDatabaseUrl } from "../support/test-database.ts";
import { createPostgresReplayDedupe } from "../../src/auth/replay-dedupe.ts";

const SECRET = "inv-secret-drop-signing".repeat(3);
const CHANNEL = scopeId("channel", "C1");

describe("INV-C6 secret-drop single use", () => {
  let server: Server;
  let base: string;
  let built: Core;
  let nonce = 0;
  const cap = () =>
    mintCapabilityToken(
      { actorId: "U_A", scopeId: CHANNEL, exp: Date.now() + CAPABILITY_TTL_MS, internalAudience: true },
      SECRET,
    );
  const redeem = (dropId: string, t: string, secret: string) => {
    const path = `/v1/keychain/drops/${dropId}?t=${encodeURIComponent(t)}&_n=${nonce++}`;
    const body = JSON.stringify({ secret });
    return fetch(`${base}${path}`, {
      method: "POST",
      headers: {
        ...signedRequestHeaders(SECRET, "POST", path, body),
        "x-drop-owner": "U_A",
        "x-drop-owner-org": "acme",
        "content-type": "application/json",
      },
      body,
    });
  };

  before(async () => {
    built = buildApp(testConfig({ dataDir: mkdtempSync(join(tmpdir(), "inv-drop-")), signingSecret: SECRET }));
    await built.directory.replaceChannels(
      [{ channelId: "C1", name: "drops", isPrivate: false }],
      [{ channelId: "C1", principalId: "U_A" }],
    );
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

  it("concurrent submissions of one link: only the accepted secret may end up stored and granted", async () => {
    const violations: string[] = [];
    for (let round = 0; round < 6; round++) {
      const minted = await fetch(`${base}/v1/keychain/drops`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-agent-capability": await cap() },
        body: JSON.stringify({ service: `svc${round}`, purpose: "p", envKey: "SVC_KEY" }),
      });
      assert.equal(minted.status, 200, await minted.clone().text());
      const { dropId, formPath } = (await minted.json()) as { dropId: string; formPath: string };
      const t = new URL(formPath, "http://x").searchParams.get("t")!;
      const secrets = Array.from({ length: 6 }, (_, i) => `sk_r${round}_${i}`);
      const responses = await Promise.all(secrets.map((s) => redeem(dropId, t, s)));
      const accepted = secrets.filter((_, i) => responses[i]!.status === 200);
      assert.equal(accepted.length, 1, "exactly one submission is accepted");
      const grant = (await built.keychain!.grantsForScope(CHANNEL, { includePersonGrants: true })).find(
        (g) => g.credential.service === `svc${round}`,
      )!;
      const m = await materializeGrant(built.keychain!, grant.grant.id, CHANNEL, "U_A");
      const stored = m.kind === "env" ? m.env[0]!.value : "";
      if (stored !== accepted[0]) violations.push(`round ${round}: accepted ${accepted[0]}, stored ${stored}`);
    }
    assert.deepEqual(violations, [], "a refused (404) submission overwrote the accepted secret");
  });
});
