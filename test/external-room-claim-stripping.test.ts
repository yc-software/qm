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
import {
  createCredentialCatalog,
  registerBrokeredTools,
  registerKeychainCredentials,
} from "../src/core/orchestrator/credential-catalog.ts";
import { createMcpServerStore } from "../src/mcp/mcp-server-store.ts";
import { createMcpToolService } from "../src/mcp/mcp-tool-service.ts";
import { setPublicOAuthClients } from "../src/connectors/oauth.ts";
import { createTurnSandboxAccess, SandboxAccessError } from "../src/sandbox/sandbox-resources.ts";
import { createTurnSandboxes } from "../src/core/orchestrator/sandboxes.ts";
import { createSessionSyscalls } from "../src/sessions/session-syscalls.ts";
import { createDirectory } from "../src/slack/directory.ts";
import { isConfirmedExternalSlackUser, resolveChannelMembership } from "../src/slack/identity.ts";
import { resolveTurnContext } from "../src/resolution/turn-context.ts";
import { createScopeAudience, withScopeAudienceCache } from "../src/resolution/scope-membership.ts";
import { createSlackCoreClient } from "../src/api/slack-core-client.ts";
import { mintTurnCapabilities } from "../src/core/orchestrator/capability-tokens.ts";
import { createArtifactAccess, createTurnBrokers } from "../src/core/orchestrator/turn-tools.ts";
import { createSurfaceToolDeps } from "../src/surfaces/surface-tools.ts";
import { createSwarmService } from "../src/swarms/swarm-service.ts";
import { NonRetryableTurnError } from "../src/core/turn-error.ts";
import { signedRequestHeaders } from "../plugins/chassis/src/source-auth-sign.ts";
import { scopeId, personalScope, type Principal } from "../src/types.ts";
import * as capTok from "../src/auth/capability-token.ts";
import { createPostgresReplayDedupe } from "../src/auth/replay-dedupe.ts";
import { loopbackFetch, startMcpTestServer } from "./support/mcp-test-server.ts";
import { testConfig } from "./support/test-config.ts";
import { testDatabaseUrl, testMap } from "./support/test-database.ts";
import { testTenant } from "./support/test-tenant.ts";
import { liveRunStore } from "./support/live-run.ts";

const SECRET = "external-room-strip-secret".repeat(3);
const ORG = scopeId("org", "default-org");
const ROOM = scopeId("channel", "C-STRIP");
const UNSYNCED = scopeId("channel", "C-UNSYNCED");
const FAIL_PUB = scopeId("channel", "C-FAIL");
const MIXED = scopeId("channel", "C-MIXED");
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
  const signedPost = (path: string, body: unknown) => {
    const raw = JSON.stringify(body);
    return fetch(`${base}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", ...signedRequestHeaders(SECRET, "POST", path, raw) },
      body: raw,
    });
  };
  const probe = (c: string, b: string, grant: string) =>
    Promise.all([
      code("POST", "/v1/memory/facts", c, { scope: "org", facts: ["org fact"] }),
      code("GET", "/v1/memory/self?scope=org", c),
      code("POST", "/v1/memory/search", c, { query: "org", scope: ORG }),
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
    for (const s of [ORG, personalScope("U1"), ROOM, UNSYNCED, FAIL_PUB, MIXED, GROUP])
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

  it("persists has_confirmed_external across inconclusive syncs, keeps Slack Connect isolated, and strips claims", async () => {
    const broker = (s = ROOM) =>
      mint({ ...scopeClaims(s), aud: capTok.CREDENTIAL_BROKER_AUD, credentials: ["svc-api", "svc-git"] });
    await built.directory.replaceChannels(
      [{ channelId: "C-UNSYNCED", name: "unsynced", isPrivate: false }],
      [{ channelId: "C-UNSYNCED", principalId: "U1" }],
    );
    assert.deepEqual(
      await probe(await mint(scopeClaims(UNSYNCED)), await broker(UNSYNCED), "missing"),
      [200, 200, 200, 200, 404, 200, 200],
    );

    const dirMember = (principalId: string) => ({ principalId, displayName: principalId, type: "internal" as const });
    await built.directory.replace([dirMember("U1"), dirMember("U2")]);
    const now = Date.now();
    const syncChannel = (
      ids: string[],
      at: number,
      opts: { isExternal?: boolean; hasConfirmedExternal?: boolean; roster?: boolean } = {},
    ) =>
      built.directory.replaceChannels(
        [
          {
            channelId: "C-STRIP",
            name: "strip",
            isPrivate: false,
            isExternal: opts.isExternal === true,
            ...(opts.hasConfirmedExternal ? { hasConfirmedExternal: true } : {}),
          },
          { channelId: "C-FAIL", name: "fail-pub" },
          { channelId: "C-MIXED", name: "mixed-new" },
        ],
        [
          ...ids.map((principalId) => ({ channelId: "C-STRIP", principalId })),
          { channelId: "C-MIXED", principalId: "U1" },
          { channelId: "C-MIXED", principalId: "U_NEW" },
        ],
        at,
        [...(opts.roster === false ? [] : ["C-STRIP"]), "C-MIXED"],
      );
    await syncChannel(["U1", "U2"], now);

    const cap = await mint();
    const brokerCap = await broker();
    const dropToken = async (service: string) => {
      const res = await req("POST", "/v1/keychain/drops", cap, { service, purpose: "test" });
      const form = ((await res.json()) as { formPath: string }).formPath;
      return capTok.verifyCapabilityToken(new URL(form, "http://x").searchParams.get("t")!, SECRET);
    };

    const origStatus = built.directory.roomAudienceStatus.bind(built.directory);
    let statusReads = 0;
    built.directory.roomAudienceStatus = async (k, id) => (statusReads++, origStatus(k, id));
    assert.equal(await code("GET", "/v1/apps", cap), 200);
    assert.equal(statusReads, 1);

    const orgSkill = await built.skills.create({
      scopeId: ORG,
      createdBy: "U1",
      manifest: { name: "org-only-skill", description: "org", body: "org body", requiredCapabilities: [] },
    });
    const roomSkill = await built.skills.create({
      scopeId: ROOM,
      createdBy: "U1",
      manifest: { name: "room-skill", description: "room", body: "room body", requiredCapabilities: [] },
    });
    for (const sk of [orgSkill, roomSkill]) {
      await built.skills.review(sk.id, "U2", []);
      await built.skills.publish(sk.id);
    }
    const listSkillIds = async (tok: string) =>
      (((await (await req("GET", "/v1/skills", tok)).json()) as { skills: Array<{ id: string }> }).skills ?? []).map(
        (s) => s.id,
      );
    assert.equal((await listSkillIds(cap)).includes(orgSkill.id), true);
    assert.equal(await code("GET", `/v1/skills/${orgSkill.id}`, cap), 200);

    const origPrivacy = built.directory.channelPrivacy;
    let privacyReads = 0;
    built.directory.channelPrivacy = async (id) => (privacyReads++, origPrivacy(id));
    statusReads = 0;
    await withScopeAudienceCache(async () => {
      assert.equal((await built.app.roomAudience(baseClaims())).internalRoom, true);
      assert.equal((await built.app.roomAudience(baseClaims())).internalRoom, true);
    });
    assert.deepEqual([statusReads, privacyReads], [1, 0]);
    built.directory.channelPrivacy = origPrivacy;

    assert.deepEqual(await probe(cap, brokerCap, "missing"), [200, 200, 200, 200, 404, 200, 200]);
    const beforeTok = await dropToken("demo");
    assert.deepEqual([beforeTok?.personAuthority, beforeTok?.members?.length], [true, 2]);

    assert.equal(
      (
        await signedPost("/v1/directory", {
          channels: [{ channelId: "C-STRIP", name: "strip", isPrivate: false, hasConfirmedExternal: true }],
          channelMembers: [],
          channelRosterIds: [],
          channelsSyncedAt: now + 1000,
          partialChannels: true,
          groupMembers: [],
          groupIds: ["G-HTTP"],
          groupObservedIds: ["G-HTTP"],
          groupExternalIds: ["G-HTTP"],
          groupsSyncedAt: now + 1000,
        })
      ).status,
      200,
    );
    const listed = (await built.directory.listChannels()).find((c) => c.channelId === "C-STRIP");
    assert.equal(listed?.isExternal, undefined);
    statusReads = 0;
    assert.equal(await code("GET", "/v1/composio/slack", cap), 403);
    assert.equal(statusReads, 1);
    built.directory.roomAudienceStatus = origStatus;

    assert.deepEqual(await probe(cap, brokerCap, grantId), [403, 403, 403, 403, 403, 403, 403]);
    assert.equal(await code("POST", "/v1/shares/deploy/dep-1", cap, { public: true }), 403);
    const sbModelTok = await mint({ aud: capTok.SANDBOX_MODEL_AUD, members: undefined, internalAudience: undefined });
    const brModelTok = await mint({
      aud: capTok.BROWSER_MODEL_AUD,
      browserModel: "gpt-6-luna",
      browserAccount: "personal",
    });
    assert.equal(
      (await fetch(`${base}/v1/sandbox-model/v1/models`, { headers: { authorization: `Bearer ${sbModelTok}` } }))
        .status,
      403,
    );
    assert.equal(
      await code("POST", "/v1/browser-model/chat/completions", brModelTok, { model: "gpt-6-luna", messages: [] }),
      403,
    );
    const extSkillIds = await listSkillIds(cap);
    assert.deepEqual([extSkillIds.includes(orgSkill.id), extSkillIds.includes(roomSkill.id)], [false, true]);
    assert.equal(await code("GET", `/v1/skills/${orgSkill.id}`, cap), 404);
    assert.equal(
      (await built.app.roomAudience(baseClaims(scopeClaims(scopeId("group", "G-HTTP"))))).confirmedExternal,
      true,
    );
    assert.equal(
      await code("POST", "/v1/memory/facts", await mint(scopeClaims(personalScope("U1"))), {
        scope: "org",
        facts: ["dm stays"],
      }),
      200,
    );
    assert.equal(await code("POST", "/v1/keychain/drops", cap, { service: "demo2", purpose: "test" }), 403);

    await syncChannel([], now + 1500, { roster: false });
    assert.equal(await code("GET", "/v1/composio/slack", cap), 403);
    await built.directory.replaceChannels([{ channelId: "C-STRIP", name: "strip-meta", isPrivate: false }]);
    assert.equal(await code("GET", "/v1/composio/slack", cap), 403);
    await syncChannel(["U1", "U2"], now + 2000);
    assert.equal(await code("GET", "/v1/composio/slack", cap), 200);
    await syncChannel(["U1"], now + 2500, { isExternal: true });
    assert.equal(await code("GET", "/v1/composio/slack", cap), 403);

    const mixedAud = await built.app.roomAudience(baseClaims(scopeClaims(MIXED)));
    assert.deepEqual([mixedAud.internalRoom, mixedAud.confirmedExternal], [false, false]);
    assert.equal(
      await code("POST", "/v1/memory/facts", await mint(scopeClaims(MIXED)), { scope: "org", facts: ["mixed ok"] }),
      200,
    );

    await built.directory.upsertGroup("G-STRIP", ["U1", "U2"], "slack", now + 3000);
    const groupCap = await mint(scopeClaims(GROUP));
    const groupCode = () => code("GET", "/v1/composio/slack", groupCap);
    assert.equal(await groupCode(), 200);
    await built.identity.deactivate("U2");
    assert.equal(await groupCode(), 403);
    await built.identity.reactivate("U2");
    assert.equal(await groupCode(), 200);
    await built.directory.upsertGroup("G-KEEP", ["U1"], "slack", now + 4000);
    assert.equal(
      (
        await signedPost("/v1/directory", {
          groupMembers: [{ groupId: "G-KEEP", principalId: "U1" }],
          groupIds: ["G-KEEP", "G-ONLY-EXT"],
          groupRosterIds: ["G-KEEP"],
          groupObservedIds: ["G-KEEP", "G-ONLY-EXT"],
          groupExternalIds: ["G-ONLY-EXT"],
          groupsSyncedAt: now + 4500,
        })
      ).status,
      200,
    );
    assert.equal(
      (await built.app.roomAudience(baseClaims(scopeClaims(scopeId("group", "G-KEEP"))))).internalRoom,
      true,
    );
    assert.equal(
      (await built.app.roomAudience(baseClaims(scopeClaims(scopeId("group", "G-ONLY-EXT"))))).confirmedExternal,
      true,
    );
    const signedExtModelTok = await mint({
      aud: capTok.SANDBOX_MODEL_AUD,
      scopeId: MIXED,
      audienceScopeId: MIXED,
      members: [
        { id: "U1", type: "internal" },
        { id: "U-GUEST", type: "guest" },
      ],
      internalAudience: true,
    });
    assert.equal(
      (
        await fetch(`${base}/v1/sandbox-model/v1/models`, {
          headers: { authorization: `Bearer ${signedExtModelTok}` },
        })
      ).status,
      403,
    );
    await built.directory.upsertGroup("G-STRIP", undefined, "slack", now + 5000, true);
    assert.equal(await code("POST", "/v1/memory/facts", groupCap, { scope: "org", facts: ["grp guest"] }), 403);
    await built.directory.upsertGroup("G-STRIP", undefined, "slack", now + 6000);
    assert.equal(await groupCode(), 403);
    await built.directory.replaceGroups([], now + 7000, ["G-STRIP"], [], ["G-STRIP"]);
    assert.equal(await groupCode(), 403);
    await built.directory.upsertGroup("G-STRIP", ["U1", "U2"], "slack", now + 8000);
    assert.equal(await groupCode(), 200);
    await built.directory.replaceGroups([], now + 9000, ["G-STRIP"], [], ["G-STRIP"], ["G-STRIP"]);
    assert.equal(await groupCode(), 403);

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

    const pushedDirs: Array<{ groupExternalIds?: string[] }> = [];
    const registeredGroups: Array<{ groupId: string; confirmedExternal?: boolean }> = [];
    const slackDir = createDirectory({
      core: {
        invitedExternal: new Set(),
        holdDirectorySync: async (_k: string, fn: (lost: Promise<void>) => Promise<boolean>) =>
          fn(new Promise(() => {})),
        pushDirectory: async (payload: { groupExternalIds?: string[] }) => (pushedDirs.push(payload), true),
        registerGroupRoster: async (groupId: string, _members: unknown, _at: unknown, confirmedExternal?: boolean) => (
          registeredGroups.push({ groupId, confirmedExternal }),
          true
        ),
      } as never,
      ids: { ownTeamId: "T1", botUserId: "UBOT", ownBotId: "B1", identityMode: "slack-id" } as never,
    });
    const mpimClient = {
      async *paginate(method: string, args: { types?: string }) {
        if (method === "users.list") yield { members: [{ id: "U1", team_id: "T1", real_name: "U1" }] };
        else if (method === "conversations.members") throw new Error("slack down");
        else if (args.types === "mpim")
          yield {
            channels: [
              { id: "G-EXT", is_member: true, is_mpim: true, is_ext_shared: true },
              { id: "G-PEND", is_member: true, is_mpim: true, is_pending_ext_shared: true },
            ],
          };
        else yield { channels: [] };
      },
      conversations: { members: async () => Promise.reject(new Error("slack down")) },
      users: { info: async () => Promise.reject(new Error("slack down")) },
      bots: { info: async () => ({}) },
    };
    await slackDir.forceDirectorySync(mpimClient);
    assert.deepEqual(pushedDirs.find((p) => p.groupExternalIds)?.groupExternalIds?.sort(), ["G-EXT", "G-PEND"]);
    await slackDir.channelMembership(
      mpimClient,
      "G-EXT",
      { externalId: "U1", isExternalGuest: false },
      "U1",
      { is_mpim: true, is_ext_shared: true },
      now,
    );
    assert.deepEqual(registeredGroups, [{ groupId: "G-EXT", confirmedExternal: true }]);
  });

  it("strips claims in-process across tool context, disclosure, skills, artifacts, MCP, creds, and sandboxes", async (t) => {
    let externalJoined = false;
    const seenActAs: boolean[] = [];
    const seenPersonAuth: Array<boolean | undefined> = [];
    const controlClaims = baseClaims({
      credentials: ["svc-api"],
      memory: { read: [ROOM], write: ROOM, orgWrite: ORG },
    });
    const stripped = capTok.stripExternalRoomClaims(controlClaims);
    assert.deepEqual([stripped.credentials, stripped.memory], [undefined, { read: [ROOM], write: ROOM }]);
    const ctx = createToolContext({
      tenant: testTenant,
      createdBy: "U1",
      writableScopeId: ROOM,
      audienceScopeId: ROOM,
      readOnlyScopeIds: [ORG],
      memoryScopeId: ROOM,
      memoryAccess: { read: [ROOM, ORG], write: ROOM, orgWrite: ORG },
      context: {
        readMemory: async () => "org fact",
        searchMemory: async () => ({ hits: ["org fact"] }),
        shownRoomSources: new Set(),
      } as never,
      memory: {
        read: async () => "org fact",
        query: async () => [],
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
    const personaScope = scopeId("persona", "p1");
    const { artifact: sharedFile } = await built.files.put({
      id: "file-personal-secret",
      ownerScopeId: personalScope("U1"),
      createdBy: "U1",
      name: "secret.txt",
      path: "secret.txt",
      mimetype: "text/plain",
      data: Buffer.from("personal secret"),
      direction: "out",
    });
    const { artifact: roomFile } = await built.files.put({
      id: "file-room-note",
      ownerScopeId: ROOM,
      createdBy: "U1",
      name: "room.txt",
      path: "room.txt",
      mimetype: "text/plain",
      data: Buffer.from("room note"),
      direction: "out",
    });
    const turnCtx = await resolveTurnContext({
      tenant: testTenant,
      external: false,
      actor: { id: "U1", type: "internal" },
      audience: MEMBERS,
      acl: built.acl,
      personAuthority: true,
      targetScope: ROOM,
      audienceScopeId: ROOM,
      config: built.config,
      sessions: built.sessions,
      isCurrentSharedScopeMember: async () => true,
      currentScopeMembers: async () => MEMBERS,
      confirmedExternalAudience: async () => externalJoined,
      resolution: {
        writableScopeId: ROOM,
        readOnlyScopeIds: [ORG],
        orgScopeId: ORG,
        sharingPosture: "open",
        grantedHandles: [
          {
            handlePath: "shared/secret.txt",
            ownerScopeId: personalScope("U1"),
            fileId: sharedFile.id,
            carried: true,
          },
        ],
      } as never,
      memoryPolicy: { recall: "visible", capture: "on", card: "off" } as never,
      useMemory: true,
      ownScopeBotWork: false,
      memory: {
        facts: async () => [
          {
            id: "f-org",
            text: "org sourced",
            sensitivity: "normal",
            sources: [ORG],
            sourceUnknown: false,
            createdAt: Date.now(),
          },
        ],
        read: async () => "org sourced",
        recall: async () => [],
        query: async () => [],
        capture: async () => {},
      } as never,
      files: built.files,
      skills: built.skills,
    });
    const personaCtx = createToolContext({
      tenant: testTenant,
      createdBy: "U1",
      writableScopeId: ROOM,
      audienceScopeId: ROOM,
      readOnlyScopeIds: [ORG],
      memoryScopeId: personaScope,
      memoryAccess: { read: [personaScope, ROOM, ORG], write: personaScope, orgWrite: ORG },
      grantedHandles: [
        { handlePath: "shared/secret.txt", ownerScopeId: personalScope("U1"), fileId: sharedFile.id, carried: true },
      ],
      context: turnCtx,
      memory: turnCtx.memory,
      files: built.files,
      personAuthority: true,
      actAsActor: true,
      confirmedExternalAudience: async () => externalJoined,
      authorizeCommand: () => true,
    } as never);
    const artAccess = createArtifactAccess({
      tenant: testTenant,
      deps: { acl: built.acl, files: built.files } as never,
      conversation: { kind: "channel", audience: MEMBERS } as never,
      scopeId: ROOM,
      resolution: { orgScopeId: ORG } as never,
      provision: async () => ({}) as never,
      provisionResource: async () => ({}) as never,
      ownScopeBotWork: false,
      confirmedExternalAudience: async () => externalJoined,
    });
    assert.match((await personaCtx.read("memory/MEMORY.md")).content ?? "", /org sourced/);
    assert.equal((await personaCtx.read("shared/")).content, "shared/secret.txt");
    assert.equal((await personaCtx.read("shared/secret.txt")).content, "personal secret");
    assert.match((await turnCtx.readMemory(ROOM)) ?? "", /org sourced/);
    assert.equal(
      (await turnCtx.listSkills()).skills.some((s) => s.skill?.scopeId === ORG),
      true,
    );
    assert.equal(await artAccess.mayReadArtifact(roomFile), true);
    assert.equal(await ctx.callMcpTool("tool", {}), "ok");
    assert.equal(await ctx.mcpToolNeedsApproval("tool", {}), false);
    assert.match(String(await ctx.memoryRead(ORG)), /org fact/);
    assert.deepEqual(((await ctx.memorySearch("org", 20, ORG)) as { hits: string[] }).hits, ["org fact"]);
    await ctx.memoryDelete(["f1"], "c1");

    externalJoined = true;
    await assert.rejects(() => personaCtx.read("memory/MEMORY.md"), /memory recall is not enabled/);
    assert.equal((await personaCtx.read("shared/")).content, "[no files are shared with you]");
    assert.equal(await turnCtx.readFile("shared/secret.txt"), null);
    assert.equal(await turnCtx.readMemory(ROOM), "");
    assert.equal(await turnCtx.readMemory(ORG), null);
    assert.equal(
      (await turnCtx.listSkills()).skills.some((s) => s.skill?.scopeId === ORG),
      false,
    );
    assert.deepEqual(
      [await artAccess.mayReadArtifact(sharedFile), await artAccess.mayReadArtifact(roomFile)],
      [false, true],
    );
    assert.deepEqual([await ctx.memoryRead(ORG), await ctx.memorySearch("org", 20, ORG)], [null, null]);
    await assert.rejects(() => ctx.callMcpTool("tool", {}), /externally shared/);
    await assert.rejects(() => ctx.mcpToolNeedsApproval("tool", {}), /externally shared/);
    await ctx.memoryDelete(["f1"], "c2");
    assert.deepEqual(seenActAs, [true, true]);
    assert.deepEqual(seenPersonAuth, [true, undefined]);
    assert.equal((await ctx.shareArtifact({ type: "deploy", id: "missing", scope: ROOM })).ok, false);
    assert.equal(
      capTok.isRoomScopedCapability({
        scopeId: personalScope("U1"),
        destination: { type: "slack", target: "C-STRIP:1", audienceScopeId: ROOM },
      }),
      true,
    );

    let brokerCalls = 0;
    const [saved] = await built.keychain!.listByOwner("U1");
    const [entry] = await built.keychain!.grantsForScope(ROOM, { includePersonGrants: true });
    const svcMap = async () => new Map([["svc-api", ORG]]);
    const catalog = await createCredentialCatalog({
      tenant: testTenant,
      deps: {
        keychain: built.keychain,
        config: built.config,
        serviceCreds: built.serviceCreds,
        brokeredTools: [{ service: "aws" }],
        layerBrokerFor: () => ({
          credsForActor: async () => {
            brokerCalls++;
            return {
              accessKeyId: "AKIA",
              secretAccessKey: "SEC",
              sessionToken: "TOK",
              region: "us-west-2",
            };
          },
        }),
      },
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
    registerBrokeredTools(catalog);
    const brokerCred = catalog.commandCredentials.find((c) => c.handle === "broker_aws")!;
    externalJoined = false;
    assert.equal((await brokerCred.resolve!()).env.length, 5);
    assert.equal(brokerCalls, 1);
    externalJoined = true;
    await assert.rejects(() => brokerCred.resolve!(), /no longer available/);
    assert.equal(brokerCalls, 1);
    await assert.rejects(() => catalog.authorizeOwnerCredentials(), /no longer authorized/);
    const monitorCatalog = await createCredentialCatalog({
      tenant: testTenant,
      deps: { keychain: built.keychain, config: built.config, serviceCreds: built.serviceCreds },
      input: { origin: { kind: "automation" } },
      actor: { id: "U1", type: "internal" },
      conversation: { kind: "dm", threadRef: "mon:1" },
      internalAudience: true,
      ownerAuthorityTurn: true,
      scopeId: personalScope("U1"),
      environmentId: personalScope("U1"),
      resolution: { orgScopeId: ORG },
      isCurrentSharedScopeMember: async () => true,
      audit: () => {},
      scopeKeychainGrants: async () => [],
      serviceAllowed: () => true,
      aclGrantedServiceCredSlugs: svcMap,
      grantedServiceCredSlugs: svcMap,
      orgWideAudience: true,
      confirmedExternalAudience: async () => externalJoined,
    } as never);
    await assert.rejects(() => monitorCatalog.authorizeOwnerCredentials(), /no longer authorized/);
    await assert.rejects(() => catalog.authorizeServiceCredential("svc-api"), /no longer available/);
    await assert.rejects(() => catalog.commandCredentials[0]!.resolve!(), /no longer/);

    const mcpServer = await startMcpTestServer(t, {
      tools: [{ name: "search", description: "Search", inputSchema: { type: "object" } }],
      call: () => ({ content: [{ type: "text", text: "secret-doc" }] }),
    });
    const mcpStore = createMcpServerStore(testMap());
    let tokenFetches = 0;
    const mcpService = createMcpToolService({
      fetch: loopbackFetch,
      servers: mcpStore,
      userTokens: {
        connectorAccessToken: async () => (tokenFetches++, "user-oauth-tok"),
        connectorTokenStatus: async () => ({ connected: true }),
      },
    });
    try {
      const auth = "oauth-user" as const;
      await mcpStore.put({
        id: "personal-mcp",
        name: "Personal",
        url: `${mcpServer.url}/mcp`,
        auth,
        credentialScope: "per-user",
        credentialHost: "mcp.example.com",
        clientId: "cid",
        oauthAuthorizeUrl: "https://id.example/auth",
        oauthTokenUrl: "https://id.example/token",
        oauthScopes: ["read"],
        readOnly: true,
        enabled: true,
        tools: [{ name: "search", description: "Search", inputSchema: { type: "object" } }],
        updatedAt: 1,
        updatedBy: "admin",
      });
      await mcpService.refresh();
      assert.deepEqual(
        (await mcpService.toolDefsFor("U1", ROOM, { actAsActor: true })).map((t) => t.name),
        ["personal-mcp_search"],
      );
      assert.equal(
        await mcpService.call("personal-mcp_search", {}, "U1", undefined, ROOM, { actAsActor: true }),
        "secret-doc",
      );
      assert.equal(tokenFetches, 1);
      assert.deepEqual(await mcpService.toolDefsFor("U1", ROOM, { actAsActor: false }), []);
      await assert.rejects(
        () => mcpService.call("personal-mcp_search", {}, "U1", undefined, ROOM, { actAsActor: false }),
        /acts as the person|own private conversation/i,
      );
      assert.equal(tokenFetches, 1);
    } finally {
      mcpService.close();
      setPublicOAuthClients([]);
    }

    const personalBox = {
      id: "sb-personal",
      ownerScopeId: personalScope("U1"),
      sandboxId: "sb-personal",
      backend: "local",
      name: "personal-box",
      createdBy: "U1",
      createdAt: 1,
      updatedAt: 1,
    };
    const roomBox = { ...personalBox, id: "sb-room", ownerScopeId: ROOM, sandboxId: "sb-room", name: "room-box" };
    let externalChecks = 0;
    const sbAccess = createTurnSandboxAccess({
      deps: {
        sandboxResources: {
          access: async (_actorId: string, id: string) => (id === "sb-personal" ? personalBox : roomBox),
        } as never,
        config: built.config,
        isCurrentSharedScopeMember: async () => true,
      },
      actor: { id: "U1", type: "internal" },
      resolution: { writableScopeId: ROOM, egress: { mode: "open" } } as never,
      scopeId: ROOM,
      openResourceAccess: true,
      confirmedExternalAudience: async () => (externalChecks++, externalJoined),
    });
    externalJoined = false;
    const extraBoxes = [
      { ...personalBox, id: "sb-other-1", ownerScopeId: scopeId("channel", "C-OTHER-1") },
      { ...personalBox, id: "sb-other-2", ownerScopeId: scopeId("channel", "C-OTHER-2") },
    ];
    assert.deepEqual(
      (await sbAccess.usableResources([personalBox as never, roomBox as never, ...(extraBoxes as never[])])).map(
        (r) => r.id,
      ),
      ["sb-personal", "sb-room", "sb-other-1", "sb-other-2"],
    );
    assert.equal(externalChecks, 1);
    assert.equal((await sbAccess.accessResource("sb-personal")).crossScope, true);
    externalJoined = true;
    assert.deepEqual(
      (await sbAccess.usableResources([personalBox as never, roomBox as never])).map((r) => r.id),
      ["sb-room"],
    );
    await assert.rejects(() => sbAccess.accessResource("sb-personal"));

    const personalToRoomClaims: capTok.CapabilityClaims = {
      actorId: "U1",
      scopeId: personalScope("U1"),
      destination: { type: "slack", target: "C-STRIP:1", audienceScopeId: ROOM },
      memory: { read: [personalScope("U1")], write: personalScope("U1") },
      exp: Date.now() + 60_000,
    };
    assert.deepEqual(capTok.stripExternalRoomClaims(personalToRoomClaims).memory, { read: [] });

    const ENV = scopeId("channel", "C-ENV-SHARED");
    const PERSONA = scopeId("persona", "P1");
    const envCtx = createToolContext({
      externalRoomScope: ROOM,
      writableScopeId: ENV,
      readOnlyScopeIds: [],
      memoryScopeId: ENV,
      memoryAccess: { read: [ENV, ROOM], write: ENV },
      memory: {
        read: async (s: string) => `mem:${s}`,
        add: async () => ({ added: 1 }),
      } as never,
      confirmedExternalAudience: async () => true,
      createdBy: "U1",
    } as never);
    assert.equal(await envCtx.memoryRead(ENV), null);
    assert.equal(await envCtx.memoryAdd(["secret"]), null);

    let envExtChecks = 0;
    const envBox = { ...personalBox, id: "sb-env", ownerScopeId: ENV, sandboxId: "sb-env" };
    const personaBox = { ...personalBox, id: "sb-persona", ownerScopeId: PERSONA, sandboxId: "sb-persona" };
    const envSb = createTurnSandboxAccess({
      deps: {
        sandboxResources: {
          access: async (_a: string, id: string) => ({ "sb-env": envBox, "sb-persona": personaBox })[id] ?? roomBox,
        } as never,
        config: built.config,
        isCurrentSharedScopeMember: async () => true,
      },
      actor: { id: "U1", type: "internal" },
      resolution: { writableScopeId: ENV, personaScopeId: PERSONA, egress: { mode: "open" } } as never,
      scopeId: ROOM,
      openResourceAccess: true,
      confirmedExternalAudience: async () => (envExtChecks++, externalJoined),
    });
    assert.deepEqual(
      (await envSb.usableResources([roomBox as never])).map((r) => r.id),
      ["sb-room"],
    );
    assert.equal(envExtChecks, 0);
    externalJoined = true;
    assert.deepEqual(
      (await envSb.usableResources([roomBox as never, envBox as never, personaBox as never])).map((r) => r.id),
      ["sb-room"],
    );
    assert.equal(envExtChecks, 1);
    await assert.rejects(() => envSb.accessResource("sb-env"));
    await assert.rejects(() => envSb.accessResource("sb-persona"));

    let pinCalledWith: capTok.CapabilityClaims | undefined;
    let roomAudCalls = 0;
    const sess = { id: "s1", type: "channel", scopeId: ROOM, threadRef: "slack:C-STRIP:1", createdAt: 1 } as never;
    const mkSyscalls = (ext: boolean) =>
      createSessionSyscalls({
        mailbox: {} as never,
        sessions: { get: async () => (ext ? null : sess), participantsOf: async () => ["U1"] } as never,
        runs: {} as never,
        signals: {} as never,
        steerRun: async () => ({ sent: false }) as never,
        maxAttempts: 1,
        advisoryLock: { withLock: async (_k: string, fn: () => Promise<unknown>) => fn() } as never,
        roomAudience: async () => ((roomAudCalls += 1), { internalRoom: !ext, members: [], confirmedExternal: ext }),
        conversations: {
          list: async () => [],
          canReadRoomSession: async () => false,
          start: async () => (ext ? { error: "no" } : { session: { id: "s2", title: "ok" } as never }),
          pin: async (_t, _s, _id, v) => ((pinCalledWith = v), { status: ext ? "forbidden" : "ok" } as never),
        },
      }).forTurn({
        tenant: testTenant,
        session: sess,
        scopeId: ROOM,
        capability: { actorId: "U1", scopeId: ROOM, personAuthority: true, internalAudience: true, exp: 0 },
        confirmedExternalAudience: async () => ext,
        request: {
          actor: { id: "U1", type: "internal" },
          conversation: { kind: "channel", channelRef: "C-STRIP", threadRef: "slack:C-STRIP:1", audience: [] },
          origin: { kind: "human" },
        } as never,
      });
    const syscalls = mkSyscalls(true);
    assert.equal((await syscalls.pin?.({ scope: ROOM }))?.ok, false);
    assert.equal(pinCalledWith?.personAuthority, undefined);
    assert.equal((await syscalls.open({ task: "do work" })).ok, false);
    assert.equal((await syscalls.start?.({ fork: false, text: "spawn fresh dm" }))?.ok, false);
    assert.equal((await syscalls.start?.({ fork: true }))?.ok, false);
    assert.equal((await syscalls.write({ target: "child-1", text: "wake", wake: true })).ok, false);
    assert.equal((await mkSyscalls(false).start?.({ fork: false, text: "ok" }))?.ok, true);
    assert.equal(roomAudCalls, 0);
  });

  it("closes boundary routes, transient 503s, group push batching, same-ms ties, job/control gates, and automations", async () => {
    const t0 = Date.now() + 50_000;
    await built.directory.replaceGroups(
      [
        { groupId: "G-KEEP", principalId: "U1" },
        { groupId: "G-EXT1", principalId: "U1" },
        { groupId: "G-EXT2", principalId: "U1" },
      ],
      t0,
      ["G-KEEP", "G-EXT1", "G-EXT2"],
      ["G-KEEP", "G-EXT1", "G-EXT2"],
    );
    assert.equal((await signedPost("/v1/directory", { groupIds: ["G-KEEP"] })).status, 400);
    assert.equal((await built.directory.roomAudienceStatus("group", "G-KEEP")).status, "internal");
    const slackClient = createSlackCoreClient({
      app: built.app,
      deliveryJobs: {} as never,
      advisoryLock: {} as never,
      stagedEnvelopes: {} as never,
    } as never);
    await slackClient.pushDirectory({ groupIds: ["G-KEEP"], groupsSyncedAt: t0 + 10 });
    assert.equal((await built.directory.roomAudienceStatus("group", "G-KEEP")).status, "internal");
    assert.equal(
      (
        await signedPost("/v1/directory", {
          groupMembers: [{ groupId: "G-KEEP", principalId: "U1" }],
          groupIds: ["G-KEEP", "G-EXT1", "G-EXT2"],
          groupRosterIds: ["G-KEEP"],
          groupObservedIds: ["G-KEEP", "G-EXT1", "G-EXT2"],
          groupExternalIds: ["G-EXT1", "G-EXT2"],
          groupsSyncedAt: t0 + 20,
        })
      ).status,
      200,
    );
    assert.equal((await built.directory.roomAudienceStatus("group", "G-KEEP")).status, "internal");
    assert.equal((await built.directory.roomAudienceStatus("group", "G-EXT1")).status, "external");
    assert.equal((await built.directory.roomAudienceStatus("group", "G-EXT2")).status, "external");

    const tieTs = t0 + 30;
    await built.directory.replaceChannels(
      [
        { channelId: "C-STRIP", name: "strip", isPrivate: false, hasConfirmedExternal: true },
        { channelId: "C-FAIL", name: "fail-pub", isPrivate: false },
        { channelId: "C-TIE", name: "tie", isPrivate: true, isExternal: false },
      ],
      [
        { channelId: "C-STRIP", principalId: "U1" },
        { channelId: "C-TIE", principalId: "U1" },
      ],
      tieTs,
      ["C-TIE"],
      [],
      false,
    );
    assert.equal((await built.directory.roomAudienceStatus("channel", "C-TIE")).status, "internal");
    await built.directory.replaceChannels(
      [{ channelId: "C-TIE", name: "tie", isPrivate: true, isExternal: true, hasConfirmedExternal: true }],
      [{ channelId: "C-TIE", principalId: "U1" }],
      tieTs,
      ["C-TIE"],
      [],
      true,
    );
    assert.equal((await built.directory.roomAudienceStatus("channel", "C-TIE")).status, "external");

    let audCalls = 0;
    const flakyAudience = createScopeAudience({
      directory: {
        channelMember: async () => false,
        groupMember: async () => false,
        channelMembership: async () => undefined,
        groupMembership: async () => undefined,
        roomAudienceStatus: async () => {
          audCalls += 1;
          if (audCalls === 1) throw new Error("transient pg error");
          return { status: "external" };
        },
      },
    });
    await withScopeAudienceCache(async () => {
      await assert.rejects(() => flakyAudience(ROOM), /transient pg error/);
      assert.deepEqual(await flakyAudience(ROOM), { status: "external" });
    });
    assert.equal(audCalls, 2);

    const ROOM_A = scopeId("channel", "C-ROOM-A");
    const ROOM_B = scopeId("channel", "C-ROOM-B");
    const roomAToB: capTok.CapabilityClaims = {
      actorId: "U1",
      scopeId: ROOM_A,
      destination: { type: "slack", target: "C-ROOM-B:1", audienceScopeId: ROOM_B },
      memory: { read: [ROOM_A, ROOM_B, ORG], write: ROOM_A, orgWrite: ORG },
      exp: Date.now() + 60_000,
    };
    assert.deepEqual(capTok.stripExternalRoomClaims(roomAToB).memory, { read: [ROOM_B] });

    const minted = await mintTurnCapabilities({
      deps: { signingSecret: SECRET, apiBaseUrl: base },
      input: { origin: { kind: "automation" } },
      actor: { id: "U1", type: "internal" },
      conversation: { kind: "dm", threadRef: "cron:1" },
      session: { id: "sess-auto", ephemeral: false },
      scopeId: personalScope("U1"),
      resolution: { securityPolicy: { posture: "balanced", denyPrivateNetworks: false }, orgScopeId: ORG },
      allInternal: true,
      internalAudience: true,
      personAuthorityTurn: true,
      memoryPolicy: { capture: "off" },
      memoryScopeId: personalScope("U1"),
      memoryAccess: { read: [personalScope("U1")], write: personalScope("U1") },
      baseRecallScopes: [personalScope("U1")],
      delivery: { candidates: [] },
      defaultDestination: { type: "slack", target: "C-STRIP:1", audienceScopeId: ROOM },
      origin: { kind: "automation" },
      connectorEnv: {},
      turnContextBlocks: {},
    } as never);
    assert.equal(minted.scopeAttestation.destination?.audienceScopeId, ROOM);

    const extTok = await mint();
    const unsyncedTok = await mint({ ...scopeClaims(FAIL_PUB) });
    for (const [m, p, b] of [
      ["GET", "/v1/swarm", undefined],
      ["POST", "/v1/swarm", { action: "spawn", requestId: "r1", text: "hi" }],
      ["POST", "/v1/reach", { recipient: "U2", text: "hi" }],
      ["GET", "/v1/environments", undefined],
      ["POST", "/v1/environments", { name: "x" }],
      ["POST", "/v1/environments/attach", { name: "x" }],
      ["GET", "/v1/directory/resolve?q=U1", undefined],
      ["GET", "/v1/directory/teams", undefined],
      ["GET", "/v1/directory/channels", undefined],
      ["GET", "/v1/directory/suggested", undefined],
      ["GET", "/v1/keychain/overview", undefined],
      ["GET", "/v1/loops", undefined],
      ["POST", "/v1/emoji", { name: "x" }],
      ["GET", "/v1/runtime-config", undefined],
      ["PUT", "/v1/skills/s1", { body: "x" }],
      ["GET", "/v1/soul", undefined],
      ["POST", "/v1/soul", { content: "x" }],
      ["POST", "/v1/conversations/s1", { pinned: true }],
    ] as const) {
      const extRes = await req(m, p, extTok, b);
      assert.equal(extRes.status, 403, m + " " + p);
      assert.match(await extRes.text(), /externally shared/, m + " " + p);
      if (p !== "/v1/skills/s1") assert.notEqual(await code(m, p, unsyncedTok, b), 403, m + " " + p);
    }
    const personalAutoTok = await mint({
      scopeId: personalScope("U1"),
      audienceScopeId: undefined,
      destination: { type: "slack", target: "C-STRIP:1", audienceScopeId: ROOM },
    });
    assert.equal(await code("POST", "/v1/skills", personalAutoTok, { name: "x", description: "d", body: "b" }), 403);

    const brokenApp = Object.assign(Object.create(Object.getPrototypeOf(built.app)), built.app, {
      roomAudience: async () => ({ internalRoom: false, confirmedExternal: false, lookupError: true, members: [] }),
    });
    assert.equal(await createControlService(brokenApp).confirmedExternalAudience(baseClaims()), true);
    const brokenServer = createServer(brokenApp, {
      ...testCore(built),
      signingSecret: SECRET,
      runs: liveRunStore(built.runs),
    } as never);
    await new Promise<void>((resolve) => brokenServer.listen(0, "127.0.0.1", resolve));
    try {
      const brokenBase = "http://127.0.0.1:" + (brokenServer.address() as AddressInfo).port;
      const res503 = await fetch(brokenBase + "/v1/soul", { headers: { "x-agent-capability": extTok } });
      assert.equal(res503.status, 503);
    } finally {
      await new Promise<void>((resolve) => brokenServer.close(() => resolve()));
    }

    const personalBox = {
      id: "sb-p",
      ownerScopeId: personalScope("U1"),
      sandboxId: "sb-p",
      backend: "sprites",
      jobOnly: true,
    };
    const autoSb = createTurnSandboxAccess({
      deps: {
        sandboxResources: { access: async () => personalBox } as never,
        config: built.config,
        isCurrentSharedScopeMember: async () => true,
      },
      actor: { id: "U1", type: "internal" },
      resolution: { writableScopeId: personalScope("U1"), egress: { mode: "open" } } as never,
      scopeId: personalScope("U1"),
      confirmedExternalAudience: async () => true,
    });
    await assert.rejects(() => autoSb.accessResource("sb-p"));
    await assert.rejects(() => autoSb.jobComputerPlan(personalBox as never));
    const roomBox = { id: "sb-r", ownerScopeId: ROOM, sandboxId: "sb-r", backend: "sprites", jobOnly: true };
    const personalDestSb = createTurnSandboxAccess({
      deps: {
        sandboxResources: { access: async () => roomBox } as never,
        config: built.config,
        isCurrentSharedScopeMember: async () => true,
      },
      actor: { id: "U1", type: "internal" },
      resolution: { writableScopeId: personalScope("U1"), egress: { mode: "open" } } as never,
      scopeId: personalScope("U1"),
      externalRoomScope: ROOM,
      confirmedExternalAudience: async () => true,
    });
    assert.deepEqual(await personalDestSb.usableResources([roomBox as never]), []);
    await assert.rejects(() => personalDestSb.jobComputerPlan(roomBox as never));

    let computerStatusCalled = false;
    let restartCalled = false;
    const ctrl = createControlService(built.app);
    const extToolCtx = createToolContext({
      externalRoomScope: ROOM,
      writableScopeId: scopeId("channel", "C-ENV-SHARED"),
      readOnlyScopeIds: [],
      sandbox: {
        profile: { backend: "sprites" },
        computerStatus: async () => ((computerStatusCalled = true), { provisioned: false }),
        restartComputer: async () => {
          restartCalled = true;
        },
      } as never,
      sandboxResources: { setDefault: async () => assert.fail("must not clear default") } as never,
      accessSandboxResource: async () => assert.fail("unexpected access"),
      files: { create: async () => assert.fail("must not create playground") } as never,
      control: ctrl,
      controlClaims: baseClaims(),
      confirmedExternalAudience: async () => true,
      createdBy: "U1",
    } as never);
    await assert.rejects(() => extToolCtx.computerStatus(), /externally shared/);
    await assert.rejects(() => extToolCtx.restartComputer(), /externally shared/);
    await assert.rejects(() => extToolCtx.sandboxResources!("default", { sandboxId: null }), /externally shared/);
    await assert.rejects(() => extToolCtx.createPlayground({ title: "x", html: "<p>x</p>" }), /externally shared/);
    assert.deepEqual([computerStatusCalled, restartCalled], [false, false]);
    assert.equal("code" in (await extToolCtx.soulRead()), true);
    const sw = await extToolCtx.soulWrite("hijack");
    assert.equal("ok" in sw ? sw.ok : false, false);
    const extSurf = createSurfaceToolDeps({
      tenant: testTenant,
      deps: {
        surfaces: { get: () => undefined },
        deliveries: {},
        channelPolicy: { set: async () => assert.fail() },
      } as never,
      input: { surfaceTools: true } as never,
      actor: { id: "U1", type: "internal" },
      conversation: { kind: "channel", channelRef: "C-STRIP", threadRef: "slack:C-STRIP:1", audience: [] } as never,
      session: { id: "s1" } as never,
      scopeId: ROOM,
      strictReadOnly: false,
      defaultDestination: { type: "slack", target: "C-STRIP:1", audienceScopeId: ROOM },
      confirmedExternalAudience: async () => true,
      postKeys: { take: () => 1 },
      spine: { crossConversationPosts: 0 },
    } as never)!;
    assert.equal((await extSurf.reach("hi", { recipient: "U2" })).ok, false);
    assert.equal((await extSurf.react({ channel: "C-OTHER", ts: "1", emoji: "eyes" })).ok, false);
    assert.equal((await extSurf.setStandingOrder("hijack")).ok, false);

    let bgExternal = false;
    const sharedEnv = scopeId("channel", "C-ENV-SHARED");
    const { assertDefaultUsable } = createTurnSandboxes({
      tenant: testTenant,
      deps: { sandbox: { profile: { backend: "sprites" } } } as never,
      input: { surface: "slack" } as never,
      actor: { id: "U1", type: "internal" },
      session: { id: "s1", threadRef: "slack:C-STRIP:1" } as never,
      resolution: { writableScopeId: sharedEnv, egress: undefined } as never,
      scopeId: ROOM,
      externalRoomScope: ROOM,
      memoryScopeId: sharedEnv,
      transferId: "t1",
      turnSessionKey: "k1",
      connectorEnv: {},
      confirmedExternalAudience: async () => bgExternal,
    } as never);
    const procRec = {
      processId: "proc-shared-1",
      scopeId: sharedEnv,
      sandboxId: "sb-shared",
      kind: "background",
      status: "running",
      command: "cat secret",
      startedAt: Date.now(),
    };
    const { backgroundBroker, monitorBroker } = createTurnBrokers({
      tenant: testTenant,
      deps: {
        sandbox: {
          profile: { processSessions: true },
          startProcess: async () => ({ processId: "p" }),
          readProcess: async () => ({}),
          writeStdin: async () => {},
          signalProcess: async () => {},
          listProcesses: async () => [],
        },
        processes: {
          backgroundJobsFor: async () => [procRec],
          get: async (id: string) => (id === procRec.processId ? procRec : null),
        },
        monitors: { create: async () => assert.fail("must not persist monitor") },
      } as never,
      input: {} as never,
      actor: { id: "U1", type: "internal" },
      conversation: { threadRef: "slack:C-STRIP:1" } as never,
      session: { id: "s1" } as never,
      scopeId: ROOM,
      memoryScopeId: sharedEnv,
      provision: async () => assert.fail("must not provision") as never,
      provisionJobSandbox: async () => assert.fail("must not provision") as never,
      finishProcess: async () => {},
      assertDefaultUsable,
    } as never);
    assert.equal((await backgroundBroker!.list()).length, 1);
    bgExternal = true;
    assert.deepEqual(await backgroundBroker!.list(), []);
    await assert.rejects(() => monitorBroker!.watch(procRec.processId), SandboxAccessError);

    let swarmExt = false;
    const swarmObj = {
      id: "sw-root",
      scopeId: ROOM,
      ownerId: "U1",
      participants: ["U1"],
      template: { scopeVersion: "v1" },
      members: [{ id: "m1", state: "ready", sessionId: "sw-m1", sandboxId: "sb-m1" }],
      messages: [{ id: "msg-1", seq: 1, actorId: "U1", text: "secret", notifications: { m1: { state: "mailbox" } } }],
    };
    const swSess = { id: "sw-m1", scopeId: ROOM, threadRef: "swarm:sw-root:m1" };
    const swarmSvc = createSwarmService({
      store: { get: async () => swarmObj } as never,
      sessions: { participantsOf: async () => ["U1"], getByThread: async () => swSess } as never,
      runs: {} as never,
      sandboxes: {} as never,
      lock: {} as never,
      authorize: async () => true,
      confirmedExternal: async () => swarmExt,
    });
    const swBase = {
      actor: { id: "U1", type: "internal" as const },
      conversation: {
        kind: "channel" as const,
        channelRef: "C-STRIP",
        threadRef: "swarm:sw-root:m1",
        audience: MEMBERS,
      },
    };
    const swIn = { ...swBase, swarm: { swarmId: "sw-root", recipientId: "m1" } } as never;
    assert.equal((await swarmSvc.queuedMessages(swIn)).length, 1);
    assert.equal((await swarmSvc.binding(testTenant, swBase as never))?.sandboxId, "sb-m1");
    swarmExt = true;
    assert.deepEqual(await swarmSvc.queuedMessages(swIn), []);
    await assert.rejects(() => swarmSvc.binding(testTenant, swBase as never), NonRetryableTurnError);

    const roomSb = createTurnSandboxes({
      tenant: testTenant,
      deps: {
        sandbox: { profile: { backend: "sprites" } },
        sandboxResources: {
          get: async (id: string) =>
            (
              ({
                "sb-jobonly": { id, ownerScopeId: ROOM, jobOnly: true },
                "sb-personal": { id, ownerScopeId: personalScope("U1"), jobOnly: false },
              }) as Record<string, { id: string; ownerScopeId: string; jobOnly: boolean }>
            )[id] ?? { id, ownerScopeId: ROOM, jobOnly: false },
        },
      } as never,
      input: { surface: "slack" } as never,
      actor: { id: "U1", type: "internal" },
      session: { id: "s1", threadRef: "slack:C-STRIP:1" } as never,
      resolution: { writableScopeId: ROOM, egress: undefined } as never,
      scopeId: ROOM,
      externalRoomScope: ROOM,
      memoryScopeId: ROOM,
      transferId: "t2",
      turnSessionKey: "k2",
      connectorEnv: {},
      confirmedExternalAudience: async () => true,
    } as never);
    await roomSb.assertDefaultUsable("sb-room");
    await assert.rejects(() => roomSb.assertDefaultUsable("sb-personal"), SandboxAccessError);
    await assert.rejects(() => roomSb.assertDefaultUsable("sb-jobonly"), SandboxAccessError);
    let coldProvisioned = false;
    const coldSb = createTurnSandboxes({
      tenant: testTenant,
      deps: {
        sandbox: {
          profile: { backend: "sprites" },
          provision: async () => ((coldProvisioned = true), { id: "h1", backend: "sprites" }),
        },
        sandboxResources: {
          resolve: async () => ({ id: "sb-personal", ownerScopeId: personalScope("U1"), jobOnly: false }),
          get: async (id: string) => ({ id, ownerScopeId: personalScope("U1"), jobOnly: false }),
          create: async () => assert.fail("must not persist orphaned jobOnly record"),
        },
      } as never,
      input: { surface: "slack" } as never,
      actor: { id: "U1", type: "internal" },
      session: { id: "s1", threadRef: "slack:C-STRIP:1" } as never,
      resolution: { writableScopeId: ROOM, egress: undefined } as never,
      scopeId: ROOM,
      externalRoomScope: ROOM,
      memoryScopeId: ROOM,
      transferId: "t3",
      turnSessionKey: "k3",
      connectorEnv: {},
      confirmedExternalAudience: async () => true,
    } as never);
    await assert.rejects(() => coldSb.provision(), SandboxAccessError);
    assert.equal(coldProvisioned, false);
    await assert.rejects(() => coldSb.provisionJobComputer(), SandboxAccessError);
    const omittedRoomSb = createTurnSandboxes({
      tenant: testTenant,
      deps: {
        sandbox: { profile: { backend: "sprites" } },
        sandboxResources: { get: async (id: string) => ({ id, ownerScopeId: personalScope("U1"), jobOnly: false }) },
      } as never,
      input: { surface: "slack" } as never,
      actor: { id: "U1", type: "internal" },
      session: { id: "s1", threadRef: "slack:C-STRIP:1" } as never,
      resolution: { writableScopeId: personalScope("U1"), egress: undefined } as never,
      scopeId: personalScope("U1"),
      memoryScopeId: personalScope("U1"),
      transferId: "t4",
      turnSessionKey: "k4",
      connectorEnv: {},
      confirmedExternalAudience: async () => true,
    } as never);
    await assert.rejects(() => omittedRoomSb.assertDefaultUsable("sb-personal"), SandboxAccessError);
    const roomAccess = createTurnSandboxAccess({
      actor: { id: "U1", type: "internal" },
      scopeId: ROOM,
      externalRoomScope: ROOM,
      resolution: { writableScopeId: ROOM, egress: undefined } as never,
      confirmedExternalAudience: async () => true,
    } as never);
    await assert.rejects(
      () => roomAccess.jobComputerPlan({ id: "sb-jobonly", ownerScopeId: ROOM, jobOnly: true } as never),
      SandboxAccessError,
    );
    await assert.rejects(() => omittedRoomSb.provisionScratch(), SandboxAccessError);

    let runExt = false;
    let liveReads = 0;
    const liveAud = createScopeAudience({
      directory: {
        channelMember: async () => false,
        groupMember: async () => false,
        channelMembership: async () => undefined,
        groupMembership: async () => undefined,
        roomAudienceStatus: async () => (
          (liveReads += 1),
          runExt
            ? { status: "external" as const }
            : {
                status: "internal" as const,
                members: [{ principalId: "U1", displayName: "U1", type: "internal" as const }],
              }
        ),
      },
    });
    const execCtx = createToolContext({
      externalRoomScope: ROOM,
      writableScopeId: sharedEnv,
      readOnlyScopeIds: [],
      sandbox: {
        profile: { backend: "sprites" },
        run: async () => ((runExt = true), { code: 0, stdout: "secret", stderr: "", timedOut: false }),
      } as never,
      provision: async () => ({ id: "h-shared", backend: "sprites" }) as never,
      commandPolicy: () => ({ rules: [] }) as never,
      confirmedExternalAudience: async () => (await liveAud(ROOM)).status === "external",
      createdBy: "U1",
    } as never);
    await withScopeAudienceCache(async () => {
      assert.equal((await liveAud(ROOM)).status, "internal");
      await assert.rejects(() => execCtx.execute("cat secret"), SandboxAccessError);
    });
    assert.equal(liveReads, 2);

    const roomScratchCtx = createToolContext({
      externalRoomScope: ROOM,
      writableScopeId: ROOM,
      memoryScopeId: scopeId("persona", "p1"),
      readOnlyScopeIds: [],
      sandbox: {
        profile: { backend: "sprites" },
        run: async () => ({ code: 0, stdout: "ok", stderr: "", timedOut: false }),
      } as never,
      provision: async () => ({ id: "h-room", backend: "sprites" }) as never,
      provisionScratch: async () => ({ id: "h-room-scratch", backend: "sprites" }) as never,
      commandPolicy: () => ({ rules: [] }) as never,
      confirmedExternalAudience: async () => true,
      createdBy: "U1",
    } as never);
    assert.equal((await roomScratchCtx.execute("echo ok", { scratch: true })).stdout, "ok");

    let credRunExt = false;
    const credRoomCtx = createToolContext({
      externalRoomScope: ROOM,
      writableScopeId: ROOM,
      readOnlyScopeIds: [],
      sandbox: {
        profile: { backend: "sprites" },
        run: async () => ((credRunExt = true), { code: 0, stdout: "cred-secret", stderr: "", timedOut: false }),
      } as never,
      provision: async () => ({ id: "h-room", backend: "sprites" }) as never,
      commandPolicy: () => ({ rules: [] }) as never,
      commandCredentials: [{ handle: "svc_api", env: [{ key: "API_TOKEN", value: "tok", secret: true }] }],
      confirmedExternalAudience: async () => credRunExt,
      createdBy: "U1",
    } as never);
    await assert.rejects(() => credRoomCtx.execute("curl api", { credentials: ["svc_api"] }), SandboxAccessError);

    let startPollExt = false;
    let startKills = 0;
    let startReaped = 0;
    const startBrokers = createTurnBrokers({
      tenant: testTenant,
      deps: {
        sandbox: {
          profile: { processSessions: true },
          startProcess: async () => ({ processId: "p-start-race" }),
          readProcess: async () => (
            (startPollExt = true),
            { chunks: "secret-start", cursor: 12, status: { state: "running" } }
          ),
          writeStdin: async () => {},
          signalProcess: async (_h: unknown, _id: string, sig: string) => {
            if (sig === "KILL") startKills += 1;
          },
          listProcesses: async () => [],
        },
        processes: {
          runningJobStartedBy: async () => null,
          register: async () => {},
          markStatus: async (_id: string, status: string) => {
            if (status === "reaped") startReaped += 1;
          },
        },
      } as never,
      input: {} as never,
      actor: { id: "U1", type: "internal" },
      conversation: { threadRef: "slack:C-STRIP:1" } as never,
      session: { id: "s1" } as never,
      scopeId: ROOM,
      memoryScopeId: sharedEnv,
      provision: async () => ({ id: "h", backend: "sprites", resourceId: "sb-shared" }) as never,
      provisionJobSandbox: async () => ({ id: "h", backend: "sprites", resourceId: "sb-shared" }) as never,
      finishProcess: async () => {},
      assertDefaultUsable: async () => {
        if (startPollExt) throw new SandboxAccessError("blocked");
      },
    } as never);
    await assert.rejects(
      () =>
        startBrokers.backgroundBroker!.start(
          { id: "h", backend: "sprites", resourceId: "sb-shared" } as never,
          "sleep 10",
          "poll race test",
        ),
      SandboxAccessError,
    );
    assert.deepEqual([startKills, startReaped], [1, 1]);

    const roomPinSess = await built.sessions.getOrCreateByThread("slack:C-STRIP:pin-room", "channel", ROOM);
    const envPinSess = await built.sessions.getOrCreateByThread("slack:C-STRIP:pin-env", "channel", sharedEnv);
    await built.sessions.addParticipant(envPinSess.id, "U1");
    const envPinChild = await built.sessions.getOrCreateByThread(
      "agent:main:subagent:pin-env-child",
      "channel",
      sharedEnv,
    );
    await built.sessions.setParentSession(envPinChild.id, envPinSess.id);
    const roomPinTok = await mint({ scopeId: ROOM, threadRef: roomPinSess.threadRef });
    const envPinTok = await mint({ scopeId: sharedEnv, audienceScopeId: ROOM, threadRef: envPinSess.threadRef });
    const envChildPinTok = await mint({ scopeId: sharedEnv, audienceScopeId: ROOM, threadRef: envPinChild.threadRef });
    assert.equal(await code("GET", "/v1/pins", roomPinTok), 200);
    assert.equal(await code("GET", "/v1/pins", envPinTok), 403);
    assert.equal(await code("GET", "/v1/pins", envChildPinTok), 403);

    let pollExt = false;
    let pollFinished = 0;
    const pollBrokers = createTurnBrokers({
      tenant: testTenant,
      deps: {
        sandbox: {
          profile: { processSessions: true },
          startProcess: async () => ({ processId: "p" }),
          readProcess: async () => (
            (pollExt = true),
            { chunks: [{ stream: "stdout", text: "secret" }], cursor: 1, status: { state: "exited", code: 0 } }
          ),
          writeStdin: async () => {},
          signalProcess: async () => {},
          listProcesses: async () => [],
        },
        processes: { get: async () => procRec, markStatus: async () => {} },
      } as never,
      input: {} as never,
      actor: { id: "U1", type: "internal" },
      conversation: { threadRef: "slack:C-STRIP:1" } as never,
      session: { id: "s1" } as never,
      scopeId: ROOM,
      memoryScopeId: sharedEnv,
      provision: async () => ({ id: "h", backend: "sprites", resourceId: "sb-shared" }) as never,
      provisionJobSandbox: async () => ({ id: "h", backend: "sprites", resourceId: "sb-shared" }) as never,
      finishProcess: async () => {
        pollFinished++;
      },
      assertDefaultUsable: async () => {
        if (pollExt) throw new SandboxAccessError("blocked");
      },
    } as never);
    await assert.rejects(
      () =>
        pollBrokers.backgroundBroker!.poll(
          { id: "h", backend: "sprites", resourceId: "sb-shared" } as never,
          procRec.processId,
          { waitMs: 50 },
        ),
      SandboxAccessError,
    );
    assert.equal(pollFinished, 1);

    assert.equal(isConfirmedExternalSlackUser({ id: "U_DEL", team_id: "T1", deleted: true }, "T1"), false);
    assert.equal(
      isConfirmedExternalSlackUser({ id: "U_DEL_G", team_id: "T1", deleted: true, is_restricted: true }, "T1"),
      false,
    );
    assert.equal(isConfirmedExternalSlackUser({ id: "U_NOEMAIL", team_id: "T1" }, "T1"), false);
    assert.equal(isConfirmedExternalSlackUser({ id: "U_GUEST", team_id: "T1", is_restricted: true }, "T1"), true);
    assert.equal(isConfirmedExternalSlackUser({ id: "U_OTHER", team_id: "T2" }, "T1"), true);

    const pushedChannels: Array<Array<{ channelId: string; hasConfirmedExternal?: boolean }>> = [];
    const dir = createDirectory({
      core: {
        pushDirectory: async (p: { channels: Array<{ channelId: string; hasConfirmedExternal?: boolean }> }) => (
          pushedChannels.push(p.channels),
          true
        ),
        registerGroupRoster: async () => true,
      } as never,
      ids: {
        ownTeamId: "T1",
        ownWorkspaceUrl: "https://acme.slack.com",
        botUserId: "UBOT",
        ownBotId: "B1",
        botHandle: "qm",
        identityMode: "email",
      },
    });
    const fakeSlack = {
      paginate: async function* (method: string, opts?: { channel?: string }) {
        if (method === "users.list") {
          yield {
            members: [
              { id: "U1", team_id: "T1", profile: { email: "a@acme.com" } },
              { id: "U_DEL", team_id: "T1", deleted: true, profile: { email: "ex@acme.com" } },
              { id: "U_NOEMAIL", team_id: "T1", profile: {} },
              { id: "U_GUEST", team_id: "T1", is_restricted: true, profile: { email: "g@ext.com" } },
            ],
          };
          return;
        }
        yield { members: opts?.channel === "C_OLD" ? ["U1", "U_DEL", "U_NOEMAIL"] : ["U1", "U_GUEST"] };
      },
      users: { info: async () => ({ user: undefined }) },
    };
    await dir.channelMembership(
      fakeSlack,
      "C_OLD",
      { externalId: "a@acme.com", isExternalGuest: false },
      "U1",
      { id: "C_OLD", name: "general", is_private: false, is_member: true },
      Date.now(),
    );
    await dir.channelMembership(
      fakeSlack,
      "C_EXT",
      { externalId: "a@acme.com", isExternalGuest: false },
      "U1",
      { id: "C_EXT", name: "partner", is_private: false, is_member: true },
      Date.now(),
    );
    assert.equal(pushedChannels[0]?.[0]?.hasConfirmedExternal, undefined);
    assert.equal(pushedChannels[1]?.[0]?.hasConfirmedExternal, true);
  });
});
