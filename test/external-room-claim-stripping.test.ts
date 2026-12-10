import "./support/auto-fake-sprites.ts";
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { buildApp, testCore } from "./support/build-app.ts";
import { createServer } from "../src/api/server.ts";
import { createControlService } from "../src/api/control-service.ts";
import { createToolContext } from "../src/tools/primitives.ts";
import { createCredentialCatalog, registerKeychainCredentials } from "../src/core/orchestrator/credential-catalog.ts";
import { resolveChannelMembership } from "../src/slack/identity.ts";
import { scopeId, personalScope, type Principal } from "../src/types.ts";
import * as capTok from "../src/auth/capability-token.ts";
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
const MEMBERS: Principal[] = ["U1", "U2"].map((id) => ({ id, type: "internal" }));
const scopeClaims = (s: typeof ROOM) => ({
  scopeId: s,
  audienceScopeId: s,
  memory: { read: [s, ORG], write: s, orgWrite: ORG },
});

describe("mid-turn stripping of external-room capability claims", () => {
  let built: ReturnType<typeof buildApp>;
  let server: ReturnType<typeof createServer>;
  let base = "";
  let grantId = "";

  const baseClaims = (claims: Partial<capTok.CapabilityClaims> = {}): capTok.CapabilityClaims => ({
    actorId: "U1",
    ...scopeClaims(ROOM),
    internalAudience: true,
    members: MEMBERS,
    keychainMembers: MEMBERS,
    personAuthority: true,
    actAsActor: true,
    ownerConnections: true,
    exp: Date.now() + capTok.CAPABILITY_TTL_MS,
    ...claims,
  });
  const mint = (claims: Partial<capTok.CapabilityClaims> = {}) =>
    capTok.mintCapabilityToken(baseClaims(claims), SECRET);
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
    const addSvc = (slug: string, host: string, secret: string, prefix: string, extra = {}) =>
      built.serviceCreds.setServiceCredential(ORG, {
        slug,
        name: slug,
        secret,
        host,
        allowedMethods: ["GET", "POST"],
        allowedPathPrefixes: [prefix],
        ...extra,
      });
    await addSvc("svc-api", "api.example", "top-secret-api", "/v1/");
    await addSvc("svc-git", "git.example", "basic-fixture", "/acme/repo.git", { injection: { scheme: "Basic " } });
    const cred = await built.keychain!.save({ ownerId: "U1", service: "own-key", secret: "sec-1" });
    const g = await built.keychain!.createGrant({
      ownerId: "U1",
      credentialId: cred.id,
      audienceScopeId: ROOM,
      mode: "standing",
      purpose: "test",
    });
    grantId = g.id;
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
        getToken: async () => ({ accessToken: "tok", source: "own" }),
        enabledToolkits: async () => new Set(["slack"]),
        configured: () => true,
        sharedUseAllowed: async () => false,
      },
    } as never);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  after(async () => new Promise<void>((resolve) => server.close(() => resolve())));

  it("preserves unsynced directories and strips all 6 claims on confirmed mid-turn guest join", async () => {
    const broker = (s = ROOM) =>
      mint({ ...scopeClaims(s), aud: capTok.CREDENTIAL_BROKER_AUD, credentials: ["svc-api", "svc-git"] });
    await built.directory.replaceChannels(
      [{ channelId: "C-UNSYNCED", name: "unsynced", isPrivate: false }],
      [{ channelId: "C-UNSYNCED", principalId: "U1" }],
    );
    assert.deepEqual(
      await probe(await mint(scopeClaims(UNSYNCED)), await broker(UNSYNCED), "missing"),
      [200, 200, 404, 200, 200],
    );

    const dirMember = (principalId: string, type: "internal" | "guest" = "internal") => ({
      principalId,
      displayName: principalId,
      type,
    });
    await built.directory.replace([dirMember("U1"), dirMember("U2"), dirMember("G1", "guest")]);
    const syncChannel = (ids: string[], at: number, isExternal = false) =>
      built.directory.replaceChannels(
        [
          { channelId: "C-STRIP", name: "strip", isPrivate: true, isExternal },
          { channelId: "C-FAIL", name: "fail-pub" },
        ],
        ids.map((principalId) => ({ channelId: "C-STRIP", principalId })),
        at,
        ["C-STRIP"],
      );
    await syncChannel(["U1", "U2"], Date.now());

    const cap = await mint();
    const brokerCap = await broker();
    const dropToken = async (service: string) => {
      const res = await req("POST", "/v1/keychain/drops", cap, { service, purpose: "test" });
      const form = ((await res.json()) as { formPath: string }).formPath;
      return capTok.verifyCapabilityToken(new URL(form, "http://x").searchParams.get("t")!, SECRET);
    };

    assert.deepEqual(await probe(cap, brokerCap, "missing"), [200, 200, 404, 200, 200]);
    const beforeTok = await dropToken("demo");
    assert.deepEqual([beforeTok?.personAuthority, beforeTok?.members?.length], [true, 2]);

    await syncChannel(["U1", "U2", "G1"], Date.now() + 1000);
    assert.deepEqual(await probe(cap, brokerCap, grantId), [403, 403, 403, 403, 403]);
    assert.equal(
      await code("POST", "/v1/memory/facts", await mint(scopeClaims(personalScope("U1"))), {
        scope: "org",
        facts: ["dm stays"],
      }),
      200,
    );
    const afterTok = await dropToken("demo2");
    assert.deepEqual(
      [afterTok?.personAuthority, afterTok?.members, afterTok?.internalAudience],
      [undefined, undefined, undefined],
    );
    await syncChannel(["U1"], Date.now() + 2000, true);
    assert.equal(await code("GET", "/v1/composio/slack", cap), 403);
    await built.directory.upsertGroup("G-STRIP", ["U1", "U2"], "slack", Date.now());
    const groupCap = await mint(scopeClaims(GROUP));
    const groupCode = () => code("GET", "/v1/composio/slack", groupCap);
    assert.equal(await groupCode(), 200);
    await built.identity.deactivate("U2");
    assert.equal(await groupCode(), 403);
    await built.identity.reactivate("U2");
    assert.equal(await groupCode(), 200);
    await built.directory.upsertGroup("G-STRIP", ["U1", "U2", "G1"], "slack", Date.now() + 5000);
    assert.equal(await code("POST", "/v1/memory/facts", groupCap, { scope: "org", facts: ["grp guest"] }), 403);
    const failAud = await built.app.roomAudience(baseClaims(scopeClaims(FAIL_PUB)));
    assert.deepEqual([failAud.internalRoom, failAud.confirmedExternal], [false, false]);
    assert.equal(
      await code("POST", "/v1/memory/facts", await mint(scopeClaims(FAIL_PUB)), { scope: "org", facts: ["ok"] }),
      200,
    );
    const checkSlack = (fail: boolean) =>
      resolveChannelMembership({
        memberIds: ["U1", "U_G"],
        actor: { externalId: "U1", isExternalGuest: false },
        actorSlackId: "U1",
        info: { is_private: false },
        classify: async (id) => ({
          actor: { externalId: id, isExternalGuest: id === "U_G" },
          ok: !fail || id === "U1",
        }),
      });
    const [guestRes, errRes] = await Promise.all([checkSlack(false), checkSlack(true)]);
    assert.deepEqual([guestRes.confirmedExternal, errRes.confirmedExternal], [true, undefined]);
  });

  it("strips claims in-process across tool context, controlOp, and credential catalog", async () => {
    let externalJoined = false;
    const seenActAs: boolean[] = [];
    const seenPersonAuth: Array<boolean | undefined> = [];
    const controlClaims = baseClaims({
      credentials: ["svc-api"],
      memory: { read: [ROOM], write: ROOM, orgWrite: ORG },
    });
    const stripped = capTok.stripExternalRoomClaims(controlClaims);
    const hasClaims = capTok.hasExternalStrippableClaims;
    assert.deepEqual(
      [hasClaims(controlClaims), hasClaims(stripped), stripped.memory],
      [true, false, { read: [ROOM], write: ROOM }],
    );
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
      } as never,
      personAuthority: true,
      actAsActor: true,
      control: createControlService(built.app),
      controlClaims,
      confirmedExternalAudience: async () => externalJoined,
      mcp: {
        call: async (...a: unknown[]) => (
          seenActAs.push(Boolean((a[5] as { actAsActor?: boolean })?.actAsActor)),
          "ok"
        ),
        needsApproval: async (...a: unknown[]) => (
          seenActAs.push(Boolean((a[4] as { actAsActor?: boolean })?.actAsActor)),
          false
        ),
      } as never,
      authorizeCommand: () => true,
    } as never);
    const runTools = async (id: string) => [
      await ctx.memoryRead(ORG),
      await ctx.callMcpTool("tool", {}),
      await ctx.mcpToolNeedsApproval("tool", {}),
      await ctx.memoryDelete(["f1"], id),
    ];
    assert.match(String((await runTools("c1"))[0]), /org fact/);
    externalJoined = true;
    assert.equal((await runTools("c2"))[0], null);
    assert.deepEqual(seenActAs, [true, true, false, false]);
    assert.deepEqual(seenPersonAuth, [true, undefined]);
    assert.equal((await ctx.shareArtifact({ type: "deploy", id: "missing", scope: ROOM })).ok, false);

    const [saved] = await built.keychain!.listByOwner("U1");
    const [entry] = await built.keychain!.grantsForScope(ROOM, { includePersonGrants: true });
    const svcMap = async () => new Map([["svc-api", ORG]]);
    const catalog = await createCredentialCatalog({
      tenant: testTenant,
      deps: { keychain: built.keychain, config: built.config, serviceCreds: built.serviceCreds },
      input: { origin: { kind: "human" } },
      actor: { id: "U1", type: "internal" },
      conversation: { kind: "channel", threadRef: "ch:C-STRIP:1" },
      internalAudience: true,
      ownerAuthorityTurn: true,
      scopeId: ROOM,
      environmentId: ROOM,
      resolution: { orgScopeId: ORG },
      isCurrentSharedScopeMember: async () => true,
      audit: () => {},
      scopeKeychainGrants: async () => [{ grant: entry!.grant, credential: saved!, grantScope: ROOM }],
      serviceAllowed: () => true,
      aclGrantedServiceCredSlugs: svcMap,
      grantedServiceCredSlugs: svcMap,
      orgWideAudience: true,
      confirmedExternalAudience: async () => externalJoined,
    } as never);
    await registerKeychainCredentials(catalog, catalog.addCredentialToCatalog);
    await assert.rejects(() => catalog.authorizeOwnerCredentials(), /no longer authorized/);
    await assert.rejects(() => catalog.authorizeServiceCredential("svc-api"), /no longer available/);
    assert.equal(catalog.commandCredentials.length, 1);
    await assert.rejects(() => catalog.commandCredentials[0]!.resolve!(), /no longer/);
  });
});
