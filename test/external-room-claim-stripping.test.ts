import "./support/auto-fake-sprites.ts";

import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { type Core } from "../src/wiring.ts";
import { buildApp, testCore } from "./support/build-app.ts";
import { createServer } from "../src/api/server.ts";
import { createControlService } from "../src/api/control-service.ts";
import { createToolContext } from "../src/tools/primitives.ts";
import { createCredentialCatalog, registerKeychainCredentials } from "../src/core/orchestrator/credential-catalog.ts";
import { resolveChannelMembership } from "../src/slack/identity.ts";
import { scopeId, personalScope, type Principal } from "../src/types.ts";
import {
  CAPABILITY_TTL_MS,
  CREDENTIAL_BROKER_AUD,
  hasExternalStrippableClaims,
  mintCapabilityToken,
  stripExternalRoomClaims,
  verifyCapabilityToken,
  type CapabilityClaims,
} from "../src/auth/capability-token.ts";
import { createPostgresReplayDedupe } from "../src/auth/replay-dedupe.ts";
import { testConfig } from "./support/test-config.ts";
import { testDatabaseUrl } from "./support/test-database.ts";
import { testTenant } from "./support/test-tenant.ts";
import { liveRunStore } from "./support/live-run.ts";

const SECRET = "external-room-strip-secret".repeat(3);
const ORG = scopeId("org", "default-org");
const ROOM = scopeId("channel", "C-STRIP");
const UNSYNCED = scopeId("channel", "C-UNSYNCED");
const FAIL_PUB = scopeId("channel", "C-FAIL");
const GROUP = scopeId("group", "G-STRIP");
const MEMBERS: Principal[] = [
  { id: "U1", type: "internal" },
  { id: "U2", type: "internal" },
];

describe("mid-turn stripping of external-room capability claims", () => {
  let built: Core;
  let server: Server;
  let base: string;
  let grantId: string;

  const baseClaims = (claims: Partial<CapabilityClaims> = {}): CapabilityClaims => ({
    actorId: "U1",
    scopeId: ROOM,
    audienceScopeId: ROOM,
    internalAudience: true,
    members: MEMBERS,
    keychainMembers: MEMBERS,
    personAuthority: true,
    actAsActor: true,
    ownerConnections: true,
    memory: { read: [ROOM, ORG], write: ROOM, orgWrite: ORG },
    exp: Date.now() + CAPABILITY_TTL_MS,
    ...claims,
  });
  const mint = (claims: Partial<CapabilityClaims> = {}) => mintCapabilityToken(baseClaims(claims), SECRET);
  const scopeClaims = (s: typeof ROOM) => ({
    scopeId: s,
    audienceScopeId: s,
    memory: { read: [s, ORG], write: s, orgWrite: ORG },
  });
  const req = (method: string, path: string, token: string, body?: unknown) =>
    fetch(`${base}${path}`, {
      method,
      headers: { "x-agent-capability": token, ...(body !== undefined ? { "content-type": "application/json" } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
  const code = (m: string, p: string, t: string, b?: unknown) => req(m, p, t, b).then((r) => r.status);
  const probe = (c: string, b: string, grant: string) =>
    Promise.all([
      code("POST", "/v1/memory/facts", c, { scope: "org", facts: ["org fact"] }),
      code("GET", "/v1/composio/slack", c),
      code("POST", `/v1/keychain/grants/${grant}/revoke`, c, {}),
      code("POST", "/v1/credentials/broker", b, {
        credential: "svc-api",
        method: "GET",
        url: "https://api.example/v1/p",
      }),
      code("GET", "/v1/credentials/git/svc-git/acme/repo.git/info/refs?service=git-upload-pack", b),
    ]);

  before(async () => {
    built = buildApp(testConfig({ dataDir: mkdtempSync(join(tmpdir(), "ext-strip-")), signingSecret: SECRET }));
    await built.serviceCreds.setServiceCredential(ORG, {
      slug: "svc-api",
      name: "API",
      secret: "top-secret-api",
      host: "api.example",
      allowedMethods: ["GET"],
      allowedPathPrefixes: ["/v1/"],
    });
    await built.serviceCreds.setServiceCredential(ORG, {
      slug: "svc-git",
      name: "Git",
      secret: "basic-fixture",
      host: "git.example",
      injection: { scheme: "Basic " },
      allowedMethods: ["GET", "POST"],
      allowedPathPrefixes: ["/acme/repo.git"],
    });
    const cred = await built.keychain!.save({ ownerId: "U1", service: "own-key", secret: "sec-1" });
    grantId = (
      await built.keychain!.createGrant({
        ownerId: "U1",
        credentialId: cred.id,
        audienceScopeId: ROOM,
        mode: "standing",
        purpose: "test",
      })
    ).id;
    for (const s of [ORG, personalScope("U1"), ROOM, UNSYNCED, FAIL_PUB, GROUP])
      await built.config.setSharingPosture(s, "open");
    server = createServer(built.app, {
      ...testCore(built),
      replayDedupe: createPostgresReplayDedupe(testDatabaseUrl()),
      signingSecret: SECRET,
      runs: liveRunStore(built.runs),
      brokerFetch: async () => ({ status: 200, contentType: "application/json", text: async () => '{"ok":true}' }),
      gitHttpFetch: async () => ({
        status: 200,
        headers: { "content-type": "application/x-git-upload-pack-advertisement" },
        body: Readable.from([Buffer.from("001e# service=git-upload-pack\n0000")]),
      }),
      composio: {
        listToolkits: async () => [],
        listConnections: async () => [],
        getToken: async () => ({ accessToken: "tok", source: "own" as const }),
        connectUrl: async () => ({ redirectUrl: "https://example.test", connectionId: "c1" }),
        disconnect: async () => {},
        refreshStatus: async () => "active" as const,
        enabledToolkits: async () => new Set(["slack"]),
        configured: () => true,
        allowSharedUse: async () => {},
        sharedUseAllowed: async () => false,
      } as never,
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it("preserves unsynced directories and strips all 6 claims on confirmed mid-turn guest join", async () => {
    const unsyncedCap = await mint(scopeClaims(UNSYNCED));
    const unsyncedBroker = await mint({
      ...scopeClaims(UNSYNCED),
      aud: CREDENTIAL_BROKER_AUD,
      credentials: ["svc-api", "svc-git"],
    });
    assert.deepEqual(await probe(unsyncedCap, unsyncedBroker, "missing"), [200, 200, 404, 200, 200]);

    await built.directory.replace([
      { principalId: "U1", displayName: "Alice", type: "internal" },
      { principalId: "U2", displayName: "Bob", type: "internal" },
      { principalId: "G1", displayName: "Guest", type: "guest" },
    ]);
    const syncChannel = (ids: string[], at: number, isExternal = false) =>
      built.directory.replaceChannels(
        [
          { channelId: "C-STRIP", name: "strip", isPrivate: true, ...(isExternal ? { isExternal: true } : {}) },
          { channelId: "C-FAIL", name: "fail-pub", isPrivate: false },
        ],
        ids.map((principalId) => ({ channelId: "C-STRIP", principalId })),
        at,
        ["C-STRIP"],
      );
    await syncChannel(["U1", "U2"], Date.now());

    const cap = await mint();
    const brokerCap = await mint({ aud: CREDENTIAL_BROKER_AUD, credentials: ["svc-api", "svc-git"] });
    const dmCap = await mint(scopeClaims(personalScope("U1")));
    const dropToken = async (service: string) => {
      const res = await req("POST", "/v1/keychain/drops", cap, { service, purpose: "test" });
      assert.equal(res.status, 200);
      return verifyCapabilityToken(
        new URL(((await res.json()) as { formPath: string }).formPath, "http://x").searchParams.get("t")!,
        SECRET,
      );
    };

    assert.deepEqual(await probe(cap, brokerCap, "missing"), [200, 200, 404, 200, 200]);
    const beforeToken = await dropToken("demo");
    assert.deepEqual([beforeToken?.personAuthority, beforeToken?.members?.length], [true, 2]);

    await syncChannel(["U1", "U2", "G1"], Date.now() + 1000);
    assert.deepEqual(await probe(cap, brokerCap, grantId), [403, 403, 403, 403, 403]);
    assert.equal(await code("POST", "/v1/memory/facts", dmCap, { scope: "org", facts: ["dm stays"] }), 200);
    const afterToken = await dropToken("demo2");
    assert.deepEqual(
      [afterToken?.personAuthority, afterToken?.members, afterToken?.internalAudience],
      [undefined, undefined, undefined],
    );
    await syncChannel(["U1"], Date.now() + 2000, true);
    assert.equal(await code("GET", "/v1/composio/slack", cap), 403);
    await built.directory.upsertGroup("G-STRIP", ["U1", "U2"], "slack", Date.now());
    const groupCap = await mint(scopeClaims(GROUP));
    assert.equal(await code("GET", "/v1/composio/slack", groupCap), 200);
    await built.identity.deactivate("U2");
    assert.equal(await code("GET", "/v1/composio/slack", groupCap), 403);
    await built.identity.reactivate("U2");
    assert.equal(await code("GET", "/v1/composio/slack", groupCap), 200);
    await built.directory.upsertGroup("G-STRIP", ["U1", "U2", "G1"], "slack", Date.now() + 5000);
    assert.equal(await code("POST", "/v1/memory/facts", groupCap, { scope: "org", facts: ["grp guest"] }), 403);
    const failCap = await mint(scopeClaims(FAIL_PUB));
    const failAud = await built.app.roomAudience(baseClaims(scopeClaims(FAIL_PUB)));
    assert.deepEqual([failAud.internalRoom, failAud.confirmedExternal], [false, false]);
    assert.equal(await code("POST", "/v1/memory/facts", failCap, { scope: "org", facts: ["transient fail"] }), 200);
    const actor = { externalId: "U1", isExternalGuest: false };
    const classify = (fail: boolean) => async (id: string) => ({
      actor: { externalId: id, isExternalGuest: id === "U_G" },
      ok: !fail || id === "U1",
    });
    const [guestRes, errRes] = await Promise.all(
      [false, true].map((fail) =>
        resolveChannelMembership({
          memberIds: ["U1", "U_G"],
          actor,
          actorSlackId: "U1",
          info: { is_private: false },
          classify: classify(fail),
        }),
      ),
    );
    assert.deepEqual([guestRes?.confirmedExternal, errRes?.confirmedExternal], [true, undefined]);
  });

  it("strips claims in-process across tool context, controlOp, and credential catalog", async () => {
    let externalJoined = false;
    const seenActAs: boolean[] = [];
    const seenPersonAuth: Array<boolean | undefined> = [];
    const controlClaims = baseClaims({
      credentials: ["svc-api"],
      memory: { read: [ROOM], write: ROOM, orgWrite: ORG },
    });
    const stripped = stripExternalRoomClaims(controlClaims);
    assert.deepEqual(
      [hasExternalStrippableClaims(controlClaims), hasExternalStrippableClaims(stripped), stripped.memory],
      [true, false, { read: [ROOM], write: ROOM }],
    );
    const mcp = {
      call: async (...a: unknown[]) => (seenActAs.push(Boolean((a[5] as { actAsActor?: boolean })?.actAsActor)), "ok"),
      needsApproval: async (...a: unknown[]) => (
        seenActAs.push(Boolean((a[4] as { actAsActor?: boolean })?.actAsActor)),
        false
      ),
    } as unknown as NonNullable<Parameters<typeof createToolContext>[0]["mcp"]>;
    const ctx = createToolContext({
      tenant: testTenant,
      createdBy: "U1",
      writableScopeId: ROOM,
      audienceScopeId: ROOM,
      readOnlyScopeIds: [ORG],
      memoryScopeId: ROOM,
      memoryAccess: { read: [ROOM], write: ROOM, orgWrite: ORG },
      memory: {
        read: async () => "org fact",
        delete: async (_s: string, _ids: string[], by?: { personAuthority?: true }) => (
          seenPersonAuth.push(by?.personAuthority),
          { deleted: [] }
        ),
      } as unknown as Core["memory"],
      personAuthority: true,
      actAsActor: true,
      control: createControlService(built.app),
      controlClaims,
      confirmedExternalAudience: async () => externalJoined,
      mcp,
      provision: async () => ({}) as never,
      sandbox: {} as never,
      deploy: {} as never,
      files: {} as never,
      acl: built.acl,
      config: built.config,
      commandPolicy: { mode: "open" } as never,
      authorizeCommand: () => true,
      grantedHandles: [],
    });
    assert.match((await ctx.memoryRead(ORG)) ?? "", /org fact/);
    await ctx.callMcpTool("tool", {});
    await ctx.mcpToolNeedsApproval("tool", {});
    await ctx.memoryDelete(["f1"], "c1");
    externalJoined = true;
    assert.equal(await ctx.memoryRead(ORG), null);
    await ctx.callMcpTool("tool", {});
    await ctx.mcpToolNeedsApproval("tool", {});
    await ctx.memoryDelete(["f1"], "c2");
    assert.deepEqual(
      [seenActAs, seenPersonAuth],
      [
        [true, true, false, false],
        [true, undefined],
      ],
    );
    assert.equal((await ctx.shareArtifact({ type: "deploy", id: "missing", scope: ROOM })).ok, false);

    const saved = (await built.keychain!.listByOwner("U1")).find((c) => c.service === "own-key")!;
    const grant = (await built.keychain!.grantsForScope(ROOM, { includePersonGrants: true }))[0]!.grant;
    const catalog = await createCredentialCatalog({
      tenant: testTenant,
      deps: { keychain: built.keychain, config: built.config, serviceCreds: built.serviceCreds } as never,
      input: { origin: { kind: "human" } } as never,
      actor: { id: "U1", type: "internal" },
      conversation: { kind: "channel", threadRef: "ch:C-STRIP:1" } as never,
      external: false,
      strictReadOnly: false,
      internalAudience: true,
      ownerAuthorityTurn: true,
      scopeId: ROOM,
      environmentId: ROOM,
      resolution: { orgScopeId: ORG } as never,
      isCurrentSharedScopeMember: async () => true,
      audit: () => {},
      scopeKeychainGrants: async () => [{ grant, credential: saved, grantScope: ROOM }],
      serviceAllowed: () => true,
      aclGrantedServiceCredSlugs: async () => new Map([["svc-api", ORG]]),
      grantedServiceCredSlugs: async () => new Map([["svc-api", ORG]]),
      orgWideAudience: true,
      reviewGate: false,
      confirmedExternalAudience: async () => externalJoined,
    });
    await registerKeychainCredentials(catalog, catalog.addCredentialToCatalog);
    await assert.rejects(() => catalog.authorizeOwnerCredentials(), /no longer authorized/);
    await assert.rejects(() => catalog.authorizeServiceCredential("svc-api"), /no longer available/);
    assert.equal(catalog.commandCredentials.length, 1);
    await assert.rejects(() => catalog.commandCredentials[0]!.resolve!(), /no longer/);
  });
});
