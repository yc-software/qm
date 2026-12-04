import { test } from "node:test";
import assert from "node:assert/strict";
import {
  createKeychain,
  KeychainError,
  type Keychain,
  type KeychainCredential,
  type KeychainGrant,
} from "../../src/credentials/keychain.ts";
import { deriveConnectorKey } from "../../src/connectors/connector-client-store.ts";
import type { DurableMap } from "../../src/persistence/durable-map.ts";
import { scopeId } from "../../src/types.ts";
import { testAdvisoryLock, testMap } from "../support/test-database.ts";

const KEY = deriveConnectorKey("invariants-credentials-key");
const CHANNEL = scopeId("channel", "C_INV");
const OTHER = scopeId("channel", "C_OTHER");
const GH = { ownerId: "U_OWNER", service: "github", secret: "ghp_v1", envKey: "GITHUB_TOKEN" };

function kc(over: { creds?: DurableMap<KeychainCredential>; grants?: DurableMap<KeychainGrant> } = {}): Keychain {
  return createKeychain({
    lock: testAdvisoryLock(),
    creds: over.creds ?? testMap(),
    grants: over.grants ?? testMap(),
    asks: testMap(),
    key: KEY,
  });
}

async function rejects(p: Promise<unknown>, status: number): Promise<void> {
  await assert.rejects(p, (e: unknown) => e instanceof KeychainError && e.status === status);
}

test("INV-C1: N concurrent commits of one once-grant — exactly one succeeds", async () => {
  const k = kc();
  const cred = await k.save(GH);
  const grant = await k.createGrant({
    credentialId: cred.id,
    ownerId: "U_OWNER",
    audienceScopeId: CHANNEL,
    mode: "once",
    purpose: "one push",
  });
  const prepared = await Promise.all(
    Array.from({ length: 12 }, (_, i) => k.prepareMaterialize(grant.id, CHANNEL, `U_${i}`)),
  );
  const results = await Promise.allSettled(prepared.map((p) => p.commit()));
  assert.equal(results.filter((r) => r.status === "fulfilled").length, 1, "exactly one commit wins");
  for (const r of results)
    if (r.status === "rejected") assert.ok(r.reason instanceof KeychainError && r.reason.status === 410);
  await rejects(k.prepareMaterialize(grant.id, CHANNEL, "U_late"), 410);
});

test("INV-C2: revoke between prepare and commit blocks the commit (standing and once)", async () => {
  const k = kc();
  const cred = await k.save(GH);
  for (const mode of ["standing", "once"] as const) {
    const g = await k.createGrant({
      credentialId: cred.id,
      ownerId: "U_OWNER",
      audienceScopeId: CHANNEL,
      mode,
      purpose: mode,
    });
    const p = await k.prepareMaterialize(g.id, CHANNEL, "U_X");
    assert.equal(await k.revokeGrant("U_OWNER", g.id), true);
    await rejects(p.commit(), 410);
  }
});

test("INV-C3: a grant cannot be materialized from another scope", async () => {
  const k = kc();
  const cred = await k.save(GH);
  const g = await k.createGrant({
    credentialId: cred.id,
    ownerId: "U_OWNER",
    audienceScopeId: CHANNEL,
    mode: "standing",
    purpose: "p",
  });
  await rejects(k.prepareMaterialize(g.id, OTHER, "U_X"), 403);
});

test("INV-C4: ask approval is owner-only, scoped to the asking conversation, and decline is final", async () => {
  const k = kc();
  const cred = await k.save(GH);
  const { ask } = await k.createAsk({
    credentialId: cred.id,
    requesterId: "U_REQ",
    requesterScopeId: CHANNEL,
    purpose: "need to push",
  } as Parameters<Keychain["createAsk"]>[0]);
  await rejects(k.approveAsk({ askId: ask.id, ownerId: "U_REQ", mode: "standing", purpose: "self-approve" }), 403);
  await rejects(k.declineAsk({ askId: ask.id, ownerId: "U_REQ" }), 403);
  assert.equal((await k.getAsk(ask.id))!.status, "pending");
  assert.deepEqual(await k.listGrants({}), []);

  const { grant } = await k.approveAsk({ askId: ask.id, ownerId: "U_OWNER", mode: "once", purpose: "ok" });
  assert.equal(grant.audienceScopeId, CHANNEL);

  const { ask: second } = await k.createAsk({
    credentialId: cred.id,
    requesterId: "U_REQ",
    requesterScopeId: OTHER,
    purpose: "again",
  } as Parameters<Keychain["createAsk"]>[0]);
  await k.declineAsk({ askId: second.id, ownerId: "U_OWNER" });
  await rejects(k.approveAsk({ askId: second.id, ownerId: "U_OWNER", mode: "standing", purpose: "late" }), 410);
  assert.equal((await k.listGrants({ audienceScopeId: OTHER })).length, 0);
});

test("INV-C5 counterexample: a grant minted concurrently with delete survives and revives on re-save", async () => {
  const grants = testMap<KeychainGrant>();
  let parkPut: Promise<void> | undefined;
  let release!: () => void;
  let reachedPut!: () => void;
  const atPut = new Promise<void>((r) => (reachedPut = r));
  const gated: DurableMap<KeychainGrant> = Object.create(grants);
  gated.put = async (id, value) => {
    if (parkPut) {
      reachedPut();
      await parkPut;
    }
    return grants.put(id, value);
  };
  gated.all = () => grants.all();
  gated.get = (id) => grants.get(id);
  gated.update = (id, fn) => grants.update(id, fn);
  gated.select = (q) => grants.select(q);
  const k = kc({ grants: gated });
  const cred = await k.save(GH);

  parkPut = new Promise<void>((r) => (release = r));
  const minting = k.createGrant({
    credentialId: cred.id,
    ownerId: "U_OWNER",
    audienceScopeId: CHANNEL,
    mode: "standing",
    purpose: "share with the channel",
  });
  await atPut;
  assert.equal(await k.remove("U_OWNER", cred.id), true);
  parkPut = undefined;
  release();
  await minting;

  const resaved = await k.save({ ...GH, secret: "ghp_v2_after_delete" });
  assert.equal(resaved.id, cred.id, "same owner/service/slot → same credential id");
  const leaked = await k.grantsForScope(CHANNEL, { includePersonGrants: true });
  assert.deepEqual(
    leaked.map((g) => g.credential.id),
    [],
    "after delete, a re-saved credential must not be reachable from a scope through a pre-delete grant",
  );
});

test("INV-C7: connector tokens never cross principals", async () => {
  const k = kc();
  await k.setConnectorToken("slack.com", "U_ONE", { accessToken: "xoxp-one" });
  await k.setConnectorToken("slack.com", "U_TWO", { accessToken: "xoxp-two" });
  assert.equal(await k.connectorAccessToken("slack.com", "U_ONE"), "xoxp-one");
  assert.equal(await k.connectorAccessToken("slack.com", "U_TWO"), "xoxp-two");
  assert.equal(await k.connectorAccessToken("slack.com", "U_THREE"), null);
  assert.equal(await k.connectorAccessToken("slack.com", "U_ONE", "company"), null, "account types are separate slots");
  await k.deleteConnectorToken("slack.com", "U_ONE");
  assert.equal(await k.connectorAccessToken("slack.com", "U_ONE"), null);
  assert.equal(await k.connectorAccessToken("slack.com", "U_TWO"), "xoxp-two");
});
