import { seedMembers, storeMembers } from "./support/directory-fixtures.ts";
import "./support/auto-fake-sprites.ts";

import { describe, it, before, after, afterEach } from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { type Core } from "../src/wiring.ts";
import { buildApp, testCore } from "./support/build-app.ts";
import { createServer, createInsecureTestServer } from "../src/api/server.ts";
import { createPrincipalLinkService, PrincipalLinkError } from "../src/identity/principal-links.ts";
import type { UserLink } from "../src/identity/user-store.ts";
import { withTenant } from "../src/tenants/context.ts";
import {
  canonicalPerson,
  installPrincipalLinks,
  personIds,
  personKey,
  samePerson,
  samePersonInDirectory,
} from "../src/directory/person.ts";
import { foundingUserId } from "../src/directory/person-refs.ts";
import { createPostgresDirectoryStore } from "../src/directory/postgres-directory-store.ts";
import { createIdentityService } from "../src/identity/identity-service.ts";
import { mintPortalIdentity, PORTAL_IDENTITY_HEADER } from "../src/auth/portal-identity.ts";
import { createKeychain, type KeychainCredential } from "../src/credentials/keychain.ts";
import { deriveConnectorKey } from "../src/connectors/connector-client-store.ts";
import { adminStatusFromGrants } from "../src/admin/admin-service.ts";
import { computeUsers } from "../src/admin/users.ts";
import { mintCapabilityToken, CAPABILITY_TTL_MS } from "../src/auth/capability-token.ts";
import { mintSignedPayload } from "../src/auth/signed-token.ts";
import { signedRequestHeaders } from "../plugins/chassis/src/source-auth-sign.ts";
import { scopeId } from "../src/types.ts";
import { testConfig } from "./support/test-config.ts";
import { testAdvisoryLock, testDatabaseUrl, testMap, testUserStore } from "./support/test-database.ts";
import { createPostgresReplayDedupe } from "../src/auth/replay-dedupe.ts";
import { testTenant as tenant } from "./support/test-tenant.ts";

const EMAIL = "jordan@acme.test";
const SLACK = "U0JORDAN";
const OIDC = "oidc:1111111111111111111111111111111111111111111111111111111111111111:am9yZGFu";
const EVIDENCE = "SSO email jordan@acme.test matched the Slack-verified directory email";

describe("principal link service: one person, several sign-ins", () => {
  it("links a sign-in to a canonical principal and resolves both directions", async () => {
    const links = createPrincipalLinkService(testUserStore(), testAdvisoryLock());
    const row = await links.link({ principalId: OIDC, canonicalId: EMAIL, evidence: EVIDENCE, linkedBy: "admin" });
    assert.equal(row.canonicalId, EMAIL);
    assert.equal(links.canonical(OIDC), EMAIL);
    assert.deepEqual(links.aliases(EMAIL), [OIDC]);
    assert.equal(links.canonical(EMAIL), undefined, "the canonical id is not itself an alias");
    assert.equal((await links.list()).length, 1);
    const removed = await links.unlink(OIDC);
    assert.equal(removed?.principalId, OIDC);
    assert.equal(links.canonical(OIDC), undefined);
    assert.equal(await links.unlink(OIDC), null);
  });

  it("replaces a set of links in one call and reads them back by key with their origin", async () => {
    const links = createPrincipalLinkService(testUserStore(), testAdvisoryLock());
    const first = {
      principalId: "discord:1500000000000000001",
      canonicalId: EMAIL,
      evidence: EVIDENCE,
      linkedBy: "admin",
    };
    const second = { ...first, principalId: "discord:1500000000000000002", origin: "discord-settings" as const };
    await links.relink(tenant, [], [first]);
    const stored = await links.relink(tenant, [first.principalId], [second]);
    assert.deepEqual(
      stored.map((row) => [row.principalId, row.origin]),
      [[second.principalId, "discord-settings"]],
    );
    assert.deepEqual(
      (await links.linksFor(tenant, [first.principalId, second.principalId])).map((row) => row.principalId),
      [second.principalId],
    );
    assert.equal(links.canonical(first.principalId), undefined);
    await assert.rejects(
      withTenant(randomUUID(), () => links.relink(tenant, [], [first])),
      /used an explicit token for tenant/,
    );
  });

  it("refuses self-links, chains, reversed links, missing evidence, and conflicting re-links", async () => {
    const links = createPrincipalLinkService(testUserStore(), testAdvisoryLock());
    const reject = async (input: Parameters<typeof links.link>[0], status: number, re: RegExp) => {
      await assert.rejects(links.link(input), (e: unknown) => {
        assert.ok(e instanceof PrincipalLinkError);
        assert.equal(e.status, status);
        assert.match(e.message, re);
        return true;
      });
    };
    await reject(
      { principalId: EMAIL, canonicalId: "Jordan@Acme.Test", evidence: EVIDENCE, linkedBy: "a" },
      400,
      /itself/,
    );
    await reject({ principalId: OIDC, canonicalId: EMAIL, evidence: "", linkedBy: "a" }, 400, /evidence/);
    await reject({ principalId: "", canonicalId: EMAIL, evidence: EVIDENCE, linkedBy: "a" }, 400, /non-empty/);
    for (const [principalId, canonicalId] of [
      ["system:digest", EMAIL],
      [SLACK, "system:digest"],
      [`SYSTEM:personal:${EMAIL}`, SLACK],
    ])
      await reject({ principalId, canonicalId, evidence: EVIDENCE, linkedBy: "a" }, 400, /system actor/);
    await links.link({ principalId: OIDC, canonicalId: EMAIL, evidence: EVIDENCE, linkedBy: "a" });
    const again = await links.link({
      principalId: OIDC,
      canonicalId: EMAIL.toUpperCase(),
      evidence: "x",
      linkedBy: "b",
    });
    assert.equal(again.linkedBy, "a", "re-linking to the same canonical is idempotent and keeps the first record");
    await reject(
      { principalId: OIDC, canonicalId: "casey@acme.test", evidence: EVIDENCE, linkedBy: "a" },
      409,
      /already/,
    );
    await reject(
      { principalId: "U0OTHER", canonicalId: OIDC, evidence: EVIDENCE, linkedBy: "a" },
      400,
      /itself linked/,
    );
    await reject(
      { principalId: EMAIL, canonicalId: "casey@acme.test", evidence: EVIDENCE, linkedBy: "a" },
      400,
      /canonical/,
    );
  });

  it("reads links written by another process on refresh", async () => {
    const backing = testUserStore();
    const links = createPrincipalLinkService(backing, testAdvisoryLock());
    await links.refresh(true);
    assert.equal(links.canonical(OIDC), undefined);
    await backing.link({
      principalId: OIDC,
      canonicalId: EMAIL,
      evidence: EVIDENCE,
      linkedBy: "ops",
      createdAt: 1,
    });
    await links.refresh(true);
    assert.equal(links.canonical(OIDC), EMAIL);
  });
});

describe("person primitives fold a linked sign-in to its canonical principal", () => {
  afterEach(() => installPrincipalLinks(null));

  async function installed() {
    const links = createPrincipalLinkService(testUserStore(), testAdvisoryLock());
    await links.link({ principalId: OIDC, canonicalId: EMAIL, evidence: EVIDENCE, linkedBy: "admin" });
    installPrincipalLinks(links);
    return links;
  }

  it("personKey, samePerson, canonicalPerson and personIds agree", async () => {
    assert.equal(samePerson(OIDC, EMAIL), false, "unlinked ids are different people");
    await installed();
    assert.equal(personKey(OIDC), EMAIL);
    assert.equal(samePerson(OIDC, "Jordan@Acme.test"), true);
    assert.equal(canonicalPerson(OIDC), EMAIL);
    assert.equal(canonicalPerson(EMAIL), EMAIL);
    assert.equal(canonicalPerson("U0STRANGER"), "U0STRANGER");
    assert.deepEqual(personIds(OIDC), [EMAIL, OIDC]);
    assert.deepEqual(personIds(EMAIL), [EMAIL, OIDC]);
    assert.deepEqual(personIds("U0STRANGER"), ["U0STRANGER"]);
    assert.equal(samePerson(OIDC, "casey@acme.test"), false);
  });

  it("the directory bridge reaches a linked sign-in through the roster row", async () => {
    await installed();
    const dir = createPostgresDirectoryStore(testDatabaseUrl());
    await storeMembers(dir, [{ principalId: EMAIL, displayName: "Jordan", type: "internal", slackId: SLACK }]);
    assert.equal(await samePersonInDirectory(dir, OIDC, SLACK), true);
    assert.equal(await samePersonInDirectory(dir, OIDC, "U0CASEY"), false);
  });

  it("the identity service classifies a linked sign-in as the canonical principal and deactivates the person", async () => {
    const links = createPrincipalLinkService(testUserStore(), testAdvisoryLock());
    await links.link({ principalId: OIDC, canonicalId: EMAIL, evidence: EVIDENCE, linkedBy: "admin" });
    installPrincipalLinks(links);
    const identity = createIdentityService(testMap(), { externalMembers: testMap(), principalLinks: links });
    await identity.refresh(true);
    assert.equal(identity.classify(OIDC).id, EMAIL);
    assert.equal(identity.resolve({ externalId: OIDC }).id, EMAIL);
    assert.equal(identity.classify("U0STRANGER").id, "U0STRANGER");
    await identity.deactivate(OIDC);
    assert.equal(identity.classify(EMAIL).type, "guest", "deactivating one sign-in deactivates the person");
    await identity.reactivate(EMAIL);
    assert.equal(identity.classify(OIDC).type, "internal");
  });

  it("a deactivation recorded before the link is still reversible after it", async () => {
    installPrincipalLinks(null);
    const links = createPrincipalLinkService(testUserStore(), testAdvisoryLock());
    const identity = createIdentityService(testMap(), { externalMembers: testMap(), principalLinks: links });
    await identity.deactivate(OIDC);
    await identity.putExternalMember({
      email: "guest@partner.test",
      role: "member",
      expiresAt: Date.now() + 60_000,
      invitedBy: "admin",
      createdAt: 1,
      updatedAt: 1,
    });
    await links.link({ principalId: OIDC, canonicalId: EMAIL, evidence: EVIDENCE, linkedBy: "admin" });
    await links.link({
      principalId: "guest@partner.test",
      canonicalId: "U0GUEST",
      evidence: EVIDENCE,
      linkedBy: "admin",
    });
    installPrincipalLinks(links);
    await identity.refresh(true);
    assert.equal(identity.classify(EMAIL).type, "guest");
    await identity.reactivate(EMAIL);
    await identity.refresh(true);
    assert.equal(identity.classify(EMAIL).type, "internal", "reactivation survives a reload");
    assert.equal(identity.classify(OIDC).type, "internal");
    assert.ok(identity.externalMember("U0GUEST"));
    await identity.removeExternalMember("U0GUEST");
    await identity.refresh(true);
    assert.equal(identity.externalMember("guest@partner.test"), undefined, "removal survives a reload");
  });

  it("the keychain stores new credentials under the canonical owner and lists legacy ones from either id", async () => {
    await installed();
    const creds = testMap<KeychainCredential>();
    const keychain = createKeychain({
      lock: testAdvisoryLock(),
      creds,
      grants: testMap(),
      asks: testMap(),
      key: deriveConnectorKey("principal-links-test-key"),
    });
    const saved = await keychain.save({ ownerId: OIDC, service: "github", secret: "ghp_x", envKey: "GITHUB_TOKEN" });
    assert.equal(saved.ownerId, EMAIL);
    const rotated = await keychain.save({ ownerId: EMAIL, service: "github", secret: "ghp_y", envKey: "GITHUB_TOKEN" });
    assert.equal(rotated.id, saved.id, "the same person saving the same service rotates one record");
    assert.equal(await keychain.readOwnSecret(OIDC, saved.id), "ghp_y");
    const legacy = await keychain.save({ ownerId: EMAIL, service: "linear", secret: "lin_x", envKey: "LINEAR_KEY" });
    await creds.merge(legacy.id, { ownerId: OIDC });
    const mine = await keychain.listByOwner(EMAIL);
    assert.deepEqual(mine.map((c) => c.service).sort(), ["github", "linear"]);
    const viaSignIn = await keychain.listByOwner(OIDC);
    assert.deepEqual(viaSignIn.map((c) => c.service).sort(), ["github", "linear"]);
    assert.equal(await keychain.readOwnSecret(OIDC, legacy.id), "lin_x");
    assert.equal(await keychain.readOwnSecret("casey@acme.test", legacy.id), null);
  });

  it("an admin grant held by either id makes the person an admin, and the users list shows one row", async () => {
    await installed();
    const grants = [{ principalId: OIDC, scopeId: scopeId("org", "acme"), role: "org_admin" as const }];
    assert.equal(adminStatusFromGrants(grants, EMAIL).isAdmin, true);
    const users = computeUsers({
      grants,
      roster: [{ id: "u-1", principalId: EMAIL, aliases: [EMAIL, OIDC], kind: "person" }],
      activity: [
        { userId: "u-1", principalId: EMAIL, kind: "person", sessions: 2, turns: 0, lastSeenAt: null, days: [] },
      ],
    });
    assert.equal(users.length, 1);
    assert.equal(users[0]!.principalId, EMAIL);
    assert.equal(users[0]!.sessionCount, 2);
    assert.equal(users[0]!.admin.isAdmin, true);
  });
});

describe("linked sign-ins across the HTTP surface", () => {
  const SECRET = "principal-links-source-secret".repeat(2);
  let server: Server;
  let base: string;
  let built: Core;
  let nonce = 0;

  const signed = (method: string, rawPath: string, body = "", headers: Record<string, string> = {}) => {
    const path = `${rawPath}${rawPath.includes("?") ? "&" : "?"}_n=${nonce++}`;
    return fetch(`${base}${path}`, {
      method,
      headers: {
        ...signedRequestHeaders(SECRET, method, path, body),
        ...(body ? { "content-type": "application/json" } : {}),
        ...headers,
      },
      ...(body ? { body } : {}),
    });
  };
  const admin = { "x-admin-actor": "admin-alice@default-org" };
  const capFor = (actorId: string, scope = scopeId("personal", actorId)) =>
    mintCapabilityToken({ actorId, scopeId: scope, exp: Date.now() + CAPABILITY_TTL_MS }, SECRET);

  before(async () => {
    built = buildApp(testConfig({ dataDir: mkdtempSync(join(tmpdir(), "principal-links-")), signingSecret: SECRET }));
    await seedMembers(built.app, [
      { principalId: EMAIL, displayName: "Jordan", type: "internal", slackId: SLACK },
      { principalId: "U0LISTED", displayName: "Listed bot", type: "internal", isBot: true },
    ]);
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

  it("only an org admin manages links, the agent never does, and a directory member stays canonical", async () => {
    const body = JSON.stringify({ principalId: OIDC, canonicalId: EMAIL, evidence: EVIDENCE });
    assert.equal(
      (await signed("POST", "/v1/admin/principal-links", body, { "x-admin-actor": "U0STRANGER@default-org" })).status,
      403,
    );
    const agent = await fetch(`${base}/v1/admin/principal-links`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-agent-capability": await capFor("admin-alice") },
      body,
    });
    assert.equal(agent.status, 403);
    for (const memberSide of [EMAIL, EMAIL.toUpperCase(), SLACK]) {
      const reversed = await signed(
        "POST",
        "/v1/admin/principal-links",
        JSON.stringify({ principalId: memberSide, canonicalId: OIDC, evidence: EVIDENCE }),
        admin,
      );
      assert.equal(reversed.status, 400, `${memberSide} is a directory member and stays canonical`);
      assert.match(((await reversed.json()) as { message: string }).message, /directory member/);
    }
    const escalation = await signed(
      "POST",
      "/v1/admin/principal-links",
      JSON.stringify({ principalId: "admin-alice", canonicalId: "casey@acme.test", evidence: EVIDENCE }),
      admin,
    );
    assert.equal(escalation.status, 400, "an admin sign-in cannot make a non-admin canonical principal an admin");
    assert.match(((await escalation.json()) as { message: string }).message, /admin grant/);
    assert.equal(adminStatusFromGrants(await built.admin.listGrants(tenant), "casey@acme.test").isAdmin, false);
    await built.users.record({ id: "B0BOT", source: "turn", at: 1 }).then(() => built.users.markApps(["B0BOT"]));
    for (const [principalId, canonicalId] of Object.entries({
      B0BOT: "casey@acme.test",
      [OIDC]: "B0BOT",
      "sso:x": "U0LISTED",
    })) {
      const linked = JSON.stringify({ principalId, canonicalId, evidence: EVIDENCE });
      assert.equal((await signed("POST", "/v1/admin/principal-links", linked, admin)).status, 400);
    }
    const created = await signed("POST", "/v1/admin/principal-links", body, admin);
    assert.equal(created.status, 200);
    const listed = (await (await signed("GET", "/v1/admin/principal-links", "", admin)).json()) as {
      links: UserLink[];
    };
    assert.equal(listed.links.length, 1);
    assert.equal(listed.links[0]!.linkedBy, "admin-alice");
    const audit = await built.auditLog.tail(tenant, { limit: 50, action: "principal_link.create" });
    assert.ok(audit.some((e) => e.resource === `${OIDC} -> ${EMAIL}`));
  });

  it("surfaces resolve a sign-in to its canonical principal", async () => {
    const r = await signed("GET", `/v1/principals/${encodeURIComponent(OIDC)}/canonical`);
    assert.equal(r.status, 200);
    assert.deepEqual(await r.json(), { principalId: OIDC, canonicalId: EMAIL });
    const plain = await signed("GET", `/v1/principals/${encodeURIComponent(EMAIL)}/canonical`);
    assert.deepEqual(await plain.json(), { principalId: EMAIL, canonicalId: EMAIL });
  });

  it("a secret drop minted for the Slack identity opens and redeems under the linked sign-in", async () => {
    const minted = await fetch(`${base}/v1/keychain/drops`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-agent-capability": await capFor(EMAIL) },
      body: JSON.stringify({ service: "stripe", purpose: "charge cards" }),
    });
    assert.equal(minted.status, 200);
    const { dropId, formPath } = (await minted.json()) as { dropId: string; formPath: string };
    const t = new URL(formPath, "http://x").searchParams.get("t")!;
    const owner = async (id: string) => ({
      [PORTAL_IDENTITY_HEADER]: await mintPortalIdentity({ p: id, exp: Date.now() + 60_000 }, SECRET),
    });
    assert.equal(
      (
        await signed(
          "GET",
          `/v1/keychain/drops/${dropId}/form?t=${encodeURIComponent(t)}`,
          "",
          await owner("casey@acme.test"),
        )
      ).status,
      403,
    );
    assert.equal(
      (await signed("GET", `/v1/keychain/drops/${dropId}/form?t=${encodeURIComponent(t)}`, "", await owner(OIDC)))
        .status,
      200,
    );
    const redeemed = await signed(
      "POST",
      `/v1/keychain/drops/${dropId}?t=${encodeURIComponent(t)}`,
      JSON.stringify({ secret: "sk_live_x" }),
      await owner(OIDC),
    );
    assert.equal(redeemed.status, 200);
    const { credential } = (await redeemed.json()) as { credential: { id: string; ownerId: string } };
    assert.equal(credential.ownerId, EMAIL, "the credential belongs to the canonical principal");
    assert.equal(await built.keychain!.readOwnSecret(OIDC, credential.id), "sk_live_x");
  });

  it("deleting the link restores two separate principals", async () => {
    const removed = await signed("DELETE", `/v1/admin/principal-links/${encodeURIComponent(OIDC)}`, "", admin);
    assert.equal(removed.status, 200);
    assert.equal(
      (await signed("DELETE", `/v1/admin/principal-links/${encodeURIComponent(OIDC)}`, "", admin)).status,
      404,
    );
    assert.equal(samePerson(OIDC, EMAIL), false);
    assert.equal(built.identity.classify(OIDC).id, OIDC);
  });
});

describe("the portal identity gate accepts a linked sign-in for the canonical viewer", () => {
  const PID = "portal-only-identity-secret-for-tests-02";
  let server: Server;
  let base: string;
  let built: Core;

  before(async () => {
    built = buildApp(testConfig({ dataDir: mkdtempSync(join(tmpdir(), "principal-links-gate-")) }));
    await built.principalLinks.link({ principalId: OIDC, canonicalId: EMAIL, evidence: EVIDENCE, linkedBy: "test" });
    await built.identity.refresh(true);
    server = createInsecureTestServer(built.app, {
      ...testCore(built),
      portalIdentitySecret: PID,
      requireSignedPortalIdentity: true,
    });
    await new Promise<void>((resolve) => server.listen(0, resolve));
    base = `http://localhost:${(server.address() as AddressInfo).port}`;
  });

  after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  const get = async (p: string, viewer: string) =>
    fetch(`${base}/v1/sessions/nope?viewer=${encodeURIComponent(viewer)}`, {
      headers: { "x-portal-identity": await mintSignedPayload({ p, exp: Date.now() + 60_000 }, PID) },
    });

  it("passes for the canonical viewer, the sign-in itself, and rejects another person", async () => {
    assert.equal((await get(OIDC, EMAIL)).status, 404);
    assert.equal((await get(OIDC, OIDC)).status, 404);
    assert.equal((await get(EMAIL, OIDC)).status, 404);
    assert.equal((await get(OIDC, "casey@acme.test")).status, 403);
  });
});

function stalledLinks(backing: ReturnType<typeof testUserStore>) {
  const [started, release] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
  let delay = true;
  const links = async () => {
    const rows = await backing.links();
    if (!delay) return rows;
    delay = false;
    started.resolve();
    await release.promise;
    return rows;
  };
  return { started: started.promise, release: release.resolve, store: { ...backing, links } };
}

describe("recording people a turn claims", () => {
  it("records everyone else in a batch when one person's id can't be stored", async () => {
    const users = testUserStore();
    const links = createPrincipalLinkService(users, testAdvisoryLock());
    const people = [`claim-a-${randomUUID()}`, `claim-b-${randomUUID()}`];
    for (const key of [...people, randomBytes(3000).toString("base64")]) links.claim(key, randomUUID());
    for (let i = 0; i < 100 && (await users.resolve(people)).size < people.length; i++) await sleep(50);
    assert.equal((await users.resolve(people)).size, people.length);
  });

  it("keeps a claimed person when a refresh snapshot taken before ensure commits finishes later", async () => {
    const backing = testUserStore();
    const stalled = stalledLinks(backing);
    const ensured = Promise.withResolvers<void>();
    const ensure = (ids: readonly string[]) => backing.ensure(ids).finally(ensured.resolve);
    const links = createPrincipalLinkService({ ...stalled.store, ensure }, testAdvisoryLock());
    const key = `claim-race-${randomUUID()}`;
    const id = foundingUserId(key);
    const pending = links.refresh(true);
    await stalled.started;
    links.claim(key, id);
    await ensured.promise;
    await sleep(0);
    stalled.release();
    await pending;
    assert.deepEqual([links.userId(key), links.canonical(id)], [id, key]);
    await links.refresh(true);
    assert.equal(links.userId(key), id);
  });
});

describe("link mutation serialization", () => {
  it("rejects concurrent chains", async () => {
    const links = createPrincipalLinkService(testUserStore(), testAdvisoryLock());
    const results = await Promise.allSettled([
      links.link({ principalId: "A", canonicalId: "B", evidence: "qa", linkedBy: "qa" }),
      links.link({ principalId: "B", canonicalId: "C", evidence: "qa", linkedBy: "qa" }),
    ]);
    assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
    assert.equal((await links.list()).length, 1);
  });
  it("does not reuse a snapshot begun before the mutation lock", async () => {
    const backing = testUserStore();
    const lock = testAdvisoryLock();
    const stalled = stalledLinks(backing);
    const a = createPrincipalLinkService(stalled.store, lock);
    const b = createPrincipalLinkService(backing, lock);
    const pending = a.refresh(true);
    await stalled.started;
    await b.link({ principalId: "B", canonicalId: "C", evidence: "qa", linkedBy: "qa" });
    const result = a.link({ principalId: "A", canonicalId: "B", evidence: "qa", linkedBy: "qa" });
    stalled.release();
    await pending;
    await assert.rejects(result, /itself linked/);
  });
  it("manual blocks win over directory records during hydration and refresh in either order", async () => {
    for (const reverse of [false, true]) {
      const links = createPrincipalLinkService(testUserStore(), testAdvisoryLock());
      await links.link({ principalId: "A", canonicalId: "B", evidence: "qa", linkedBy: "qa" });
      installPrincipalLinks(links);
      try {
        const store = testMap<import("../src/identity/identity-service.ts").DeactivationRecord>();
        const rows: import("../src/identity/identity-service.ts").DeactivationRecord[] = [
          { principalId: "A", source: reverse ? "directory-sync" : "manual", at: 1 },
          { principalId: "B", source: reverse ? "manual" : "directory-sync", at: 2 },
        ];
        for (const row of reverse ? rows.reverse() : rows) await store.put(row.principalId, row);
        const identity = createIdentityService(store, {
          externalMembers: testMap(),
          principalLinks: links,
          directorySyncProtected: ["B"],
        });
        await identity.refresh();
        assert.equal(identity.classify("B").type, "guest");
        await identity.refresh(true);
        assert.equal(identity.classify("B").type, "guest");
      } finally {
        installPrincipalLinks(null);
      }
    }
  });
});

describe("canonical portal claims retain proof of the original sign-in", () => {
  it("verifies a linked sign-in without reloading identity, and reloads once to see a link made elsewhere", async () => {
    const secret = "authenticated-as-test-secret-0123456789";
    const app = buildApp(testConfig({ dataDir: mkdtempSync(join(tmpdir(), "slack-link-reload-")) }));
    const backing = testUserStore();
    let loads = 0;
    const counted = new Proxy(backing, {
      get: (target, key, receiver) =>
        key === "links"
          ? () => {
              loads++;
              return target.links();
            }
          : Reflect.get(target, key, receiver),
    });
    const links = createPrincipalLinkService(counted, testAdvisoryLock());
    const identity = createIdentityService(testMap(), { externalMembers: testMap(), principalLinks: links });
    installPrincipalLinks(links);
    await identity.refresh(true);
    const server = createInsecureTestServer(app.app, {
      ...testCore(app),
      portalIdentitySecret: secret,
      requireSignedPortalIdentity: true,
      identity,
    });
    await new Promise<void>((resolve) => server.listen(0, resolve));
    const base = `http://localhost:${(server.address() as AddressInfo).port}`;
    const get = async () =>
      (
        await fetch(`${base}/v1/sessions/missing?viewer=${encodeURIComponent(EMAIL)}`, {
          headers: {
            "x-portal-identity": await mintSignedPayload(
              { p: EMAIL, authenticatedAs: OIDC, exp: Date.now() + 60000 },
              secret,
            ),
          },
        })
      ).status;
    try {
      assert.equal(await get(), 401);
      const replica = createPrincipalLinkService(backing, testAdvisoryLock());
      await replica.link({ principalId: OIDC, canonicalId: EMAIL, evidence: EVIDENCE, linkedBy: "qa" });
      assert.equal(await get(), 404, "a link made on another replica is honored on the next request");
      const settled = loads;
      assert.equal(await get(), 404);
      assert.equal(await get(), 404);
      assert.equal(loads, settled, "a verified sign-in does not reload identity from Postgres");
    } finally {
      installPrincipalLinks(null);
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("accepts a linked sign-in and rejects its stale canonical claim after unlink", async () => {
    const secret = "authenticated-as-test-secret-0123456789";
    const app = buildApp(testConfig({ dataDir: mkdtempSync(join(tmpdir(), "slack-link-proof-")) }));
    await app.principalLinks.link({ principalId: OIDC, canonicalId: EMAIL, evidence: EVIDENCE, linkedBy: "qa" });
    await app.identity.refresh(true);
    const server = createInsecureTestServer(app.app, {
      ...testCore(app),
      portalIdentitySecret: secret,
      requireSignedPortalIdentity: true,
    });
    await new Promise<void>((resolve) => server.listen(0, resolve));
    const base = `http://localhost:${(server.address() as AddressInfo).port}`;
    const token = await mintSignedPayload({ p: EMAIL, authenticatedAs: OIDC, exp: Date.now() + 60000 }, secret);
    const get = () =>
      fetch(`${base}/v1/sessions/missing?viewer=${encodeURIComponent(EMAIL)}`, {
        headers: { "x-portal-identity": token },
      });
    try {
      assert.equal((await get()).status, 404);
      const impersonation = await mintSignedPayload(
        { p: "another-person", imp: EMAIL, authenticatedAs: OIDC, exp: Date.now() + 60000 },
        secret,
      );
      const impersonate = () =>
        fetch(`${base}/v1/sessions/missing?viewer=another-person`, {
          headers: { "x-portal-identity": impersonation },
        });
      assert.equal((await impersonate()).status, 404);
      await app.principalLinks.unlink(OIDC);
      assert.equal((await impersonate()).status, 401);
      assert.equal((await get()).status, 401);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      installPrincipalLinks(null);
    }
  });
});

describe("directory sync and bot sign-ins", () => {
  it("splits a listed bot off the person it was linked to, and an unsynced row changes nobody", async () => {
    const app = buildApp(testConfig({ dataDir: mkdtempSync(join(tmpdir(), "bot-split-")) }));
    const pat = "pat@acme.test";
    const link = (principalId: string, canonicalId = pat) =>
      app.principalLinks.link({ principalId, canonicalId, evidence: EVIDENCE, linkedBy: "admin-alice" });
    await link("U0BOT");
    await link("U0STALE", "sso:stale");
    for (const id of ["U0OLDAPP", "U0RESET"]) await app.users.record({ id, source: "turn", at: 1 });
    await app.users.markApps(["U0OLDAPP", "U0RESET", "sso:stale"]);
    const person = (await app.users.get(pat))!;
    const flags = { [pat]: false, U0BOT: true, U0OLDAPP: undefined, U0RESET: false, U0STALE: false };
    const members = Object.entries(flags).map(([principalId, isBot]) => ({
      principalId,
      displayName: "",
      type: "internal" as const,
      isBot,
    }));
    await seedMembers(app.app, members);
    const bot = (await app.users.get("U0BOT"))!;
    assert.deepEqual([bot.kind, bot.aliases, (await app.users.get(pat))?.aliases], ["app", ["U0BOT"], [pat]]);
    assert.equal(app.identity.classify("U0BOT").id, "U0BOT", "the bot no longer counts as the person");
    const [split] = await app.auditLog.tail(tenant, { limit: 5, action: "user_sign_in_split" });
    const moved = {
      alias: "U0BOT",
      userId: bot.id,
      evidence: EVIDENCE,
      linkedBy: (await app.users.get("admin-alice"))?.id,
    };
    assert.deepEqual(
      [split?.principalId, split?.resource, split?.scopeLabel, JSON.parse(split?.detail ?? "{}")],
      ["system:directory-sync", person.id, "users", { movedSignIns: [moved] }],
    );
    assert.deepEqual(
      await Promise.all(["U0RESET", "U0OLDAPP", "sso:stale"].map(async (id) => (await app.users.get(id))?.kind)),
      ["person", "app", "app"],
    );
    await seedMembers(app.app, members);
    const reviews = await app.auditLog.tail(tenant, { limit: 5, action: "user_sign_in_review" });
    assert.deepEqual(
      reviews.map((e) => e.resource),
      [(await app.users.get("sso:stale"))?.id],
    );
    await assert.rejects(link("U0OLDAPP"), PrincipalLinkError);
  });
});
