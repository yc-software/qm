import "./support/auto-fake-sprites.ts";

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentTurnInput } from "../src/agent/agent.ts";
import { GUEST_CHAT_DENIAL } from "../src/core/orchestrator/external-tools.ts";
import { createDiscordClient } from "../src/surfaces/discord/client.ts";
import {
  normalizeDiscordMessageEvent,
  normalizeDiscordReactionEvent,
  type DiscordNormalizationDeps,
} from "../src/surfaces/discord/events.ts";
import { createGenericChatInbound } from "../src/surfaces/generic-chat/inbound.ts";
import type { SurfaceTurnBody } from "../src/surfaces/turn-driver.ts";
import { scopeId } from "../src/types.ts";
import { configurePublicFetch } from "../src/util/network.ts";
import { buildApp } from "./support/build-app.ts";
import { startMcpTestServer } from "./support/mcp-test-server.ts";
import { mockHeldTurns } from "./support/mock-agent.ts";
import { settle } from "./support/settle.ts";
import { testConfig } from "./support/test-config.ts";
import { TEST_TENANT } from "./support/test-tenant.ts";

const GUILD = "1580720845825773700";
const BOT = "1580720916135153600";
const ADA_DISCORD = "809575270293700600";
const GUEST_DISCORD = "809575270293700699";
const CHANNEL = "1580720845825773710";
const OTHER_CHANNEL = "1580720845825773799";
const DM_CHANNEL = "1580720845825773800";
const ADA = "ada@example.com";
const GUEST_SCOPE = scopeId("group", `guests:discord:${GUILD}:group:${CHANNEL}`);
const SENTINEL = {
  memory: "PERSONAL-MEMORY-SENTINEL-7f3a",
  keychain: "keychain-sentinel-service",
  keychainSecret: "KEYCHAIN-SECRET-SENTINEL-55de",
  mirror: "UNRELATED-MIRROR-SENTINEL-c0de",
};

type Probe = (...args: unknown[]) => Promise<unknown>;
const probe = (turn: AgentTurnInput, name: string) => (turn.tools as unknown as Record<string, Probe>)[name];

function discordPrivacyApp() {
  const built = buildApp(
    testConfig({ dataDir: mkdtempSync(join(tmpdir(), "discord-privacy-")), emailAuthDomain: "example.com" }),
  );
  built.runtime.start();
  const bodies: SurfaceTurnBody[] = [];
  const guestNotices: string[] = [];
  const inbound = createGenericChatInbound({
    accountTenant: async (account) => (account === GUILD ? TEST_TENANT : undefined),
    client: createDiscordClient(() => undefined),
    stageBlob: async () => ({ blobId: "" }),
    app: {
      turn: (req) => built.app.turn(req),
      ingestSurfaceEvents: (events, source) => built.app.ingestSurfaceEvents(events, source),
      onContextRequestCreated: () => () => {},
      fulfillContextRequest: async () => false,
    },
    surfaceCache: built.surfaceCache,
    isInternalEmail: async (email) => email === ADA,
    unansweredReply: async () => {},
    guestReply: async (_destination, key) => {
      guestNotices.push(key);
    },
    onAction: async () => {},
    registerGroup: async () => {},
    turns: {
      start: async ({ body, trigger, unprompted, synthetic }) => {
        bodies.push(body);
        await built.app.turn({
          ...body,
          surface: "discord",
          origin: unprompted && synthetic ? { kind: "ambient" } : { kind: "human", messageTs: trigger },
          async: true,
        });
      },
    },
  });
  const norm: DiscordNormalizationDeps = {
    account: GUILD,
    boundGuildId: GUILD,
    bot: { id: BOT, bot: true, name: "QM" },
    async resolveIdentity({ userId, dm }) {
      const email = userId === ADA_DISCORD ? ADA : undefined;
      if (!dm) return { email, linked: Boolean(email), currentMember: true };
      return email ? { email, linked: true, currentMember: true } : undefined;
    },
  };
  const channel = (dm: boolean) =>
    dm ? { id: DM_CHANNEL, dm: true } : { id: CHANNEL, guildId: GUILD, name: "general" };
  const say = async (id: string, body: string, opts: { dm?: boolean; author?: string } = {}) => {
    const event = await normalizeDiscordMessageEvent(
      {
        type: "message.created",
        eventId: `discord:message:created:${id}`,
        message: {
          id,
          channel: channel(opts.dm === true),
          author: { id: opts.author ?? ADA_DISCORD, name: opts.author ? "Guest" : "Ada" },
          body,
          createdAt: new Date("2026-12-10T00:00:00Z"),
          mentionsBot: opts.dm !== true,
        },
      },
      norm,
    );
    assert.ok(event);
    return inbound.dispatch(event);
  };
  const react = async (id: string, messageId: string) => {
    const event = await normalizeDiscordReactionEvent(
      {
        type: "reaction.added",
        eventId: `discord:reaction:added:${id}`,
        message: {
          id: messageId,
          channel: channel(false),
          author: { id: BOT, name: "QM", bot: true },
          body: "an earlier reply",
          createdAt: new Date("2026-12-10T00:00:00Z"),
          appPost: true,
        },
        user: { id: ADA_DISCORD, name: "Ada" },
        name: "eyes",
      },
      norm,
    );
    assert.ok(event);
    return inbound.dispatch(event);
  };
  const held = async (name: string) => {
    await settle(async () => mockHeldTurns.get(name) !== undefined);
    return mockHeldTurns.get(name)!;
  };
  return { built, bodies, guestNotices, say, react, held };
}

test("a mapped internal person in a Discord server channel runs as external guests: no private memory, keychain, connectors, mirror, or session tools", async (t) => {
  const { built, bodies, guestNotices, say, react, held } = discordPrivacyApp();
  const remote = await startMcpTestServer(t, { stateless: true, json: true });
  configurePublicFetch(new Set([new URL(remote.url).origin]), () => false);
  try {
    await built.memory.capture(scopeId("personal", ADA), [SENTINEL.memory], Date.now());
    await built.keychain?.save({ ownerId: ADA, service: SENTINEL.keychain, secret: SENTINEL.keychainSecret });
    const flags = { catalog: true, attestActor: true, readOnly: true, enabled: true, updatedAt: Date.now() };
    await built.mcpServers.put({
      id: "records",
      name: "records",
      url: remote.url,
      auth: "none",
      attestAudience: "guests",
      updatedBy: "admin",
      ...flags,
    });
    await built.app.ingestSurfaceEvents(
      [
        {
          surface: "discord",
          container: `discord:${GUILD}:group:${OTHER_CHANNEL}`,
          ts: "1793649600.00000000000000000001",
          sub: null,
          authorId: ADA,
          text: SENTINEL.mirror,
          createdAt: Date.now(),
          members: [ADA],
          kind: "group",
        },
      ],
      "discord",
    );

    assert.deepEqual(await say("1580720845825773901", "!hold group"), { status: 200, body: { ok: true } });
    const group = await held("group");
    const frame = bodies[0]!;
    assert.equal(frame.actor.isExternalGuest, undefined, "the mapped person is internal");
    assert.deepEqual(frame.surfaceOrigin, {
      author: { surface: "discord", account: GUILD, id: ADA_DISCORD },
      workspace: GUILD,
      replyThread: "1580720845825773901",
      audience: "external",
      access: { companyDomains: [], companyTeamIds: [], serviceCredentials: [] },
      guests: true,
      unlistedReaders: true,
    });
    assert.ok(frame.conversation.threadRef.startsWith(`guests:discord:${GUILD}:`));
    assert.ok(frame.conversation.channelRef?.startsWith(`guests:discord:${GUILD}:`));
    assert.equal(group.scopeLabel, GUEST_SCOPE, "a guest-namespaced scope, not the person's or a shared one");

    const seen = JSON.stringify([group.systemPrompt, group.input, group.history, group.priorTurns, group.overheard]);
    for (const sentinel of Object.values(SENTINEL)) assert.ok(!seen.includes(sentinel), `${sentinel} leaked`);
    assert.match(group.systemPrompt, /includes guests from outside your organization/);
    assert.equal(group.turnLocalMemory, undefined);
    assert.equal(group.mcpTools, undefined);
    assert.equal(group.tools.sessionSyscalls, undefined);
    for (const name of [
      "memorySearch",
      "memoryRead",
      "memoryAdd",
      "lookupBrain",
      "mcpTools",
      "callMcpTool",
      "search",
      "readThread",
      "whatsNew",
      "post",
      "reach",
      "read",
      "write",
      "cronCreate",
      "webhookCreate",
      "publish",
      "shareArtifact",
    ])
      await assert.rejects(
        async () => probe(group, name)!.call(group.tools, "records"),
        { message: GUEST_CHAT_DENIAL },
        name,
      );
    assert.deepEqual(await group.tools.history(SENTINEL.mirror), []);
    assert.deepEqual(
      remote.requests.map((r) => r.rpc),
      [],
      "no connector is listed or called",
    );
    const runtimeSet = await group.tools.runtime?.({ action: "set", model: "x", lifetime: "scope" } as never);
    assert.notEqual(runtimeSet?.ok, true, "the guest turn cannot change the scope runtime");
    mockHeldTurns.release("group");

    assert.deepEqual(await react("1580720845825773903", "1580720845825773902"), { status: 200, body: { ok: true } });
    await settle(async () => bodies.length === 2);
    assert.equal(bodies[1]!.surfaceOrigin?.audience, "external");
    assert.ok(bodies[1]!.conversation.threadRef.startsWith(`guests:discord:${GUILD}:`));

    assert.deepEqual(await say("1580720845825773904", "!hold leak", { author: GUEST_DISCORD }), {
      status: 200,
      body: { ok: true, ignored: "guest_author" },
    });
    assert.deepEqual(guestNotices, [`notice:discord:${GUILD}:${CHANNEL}:1580720845825773904`]);
    assert.equal(mockHeldTurns.get("leak"), undefined);

    assert.deepEqual(await say("1580720845825773905", "!hold dm", { dm: true }), { status: 200, body: { ok: true } });
    const dm = await held("dm");
    assert.equal(dm.scopeLabel, scopeId("personal", ADA), "control: the same person's DM is private");
    assert.match((await dm.tools.memoryRead(scopeId("personal", ADA))) ?? "", new RegExp(SENTINEL.memory));
    assert.ok(dm.systemPrompt.includes(SENTINEL.keychain), "control: the DM sees the person's keychain");
    assert.ok(!dm.systemPrompt.includes(SENTINEL.keychainSecret));
    assert.ok((await dm.tools.mcpTools())?.length, "control: the DM can list the same connector");
    assert.ok(remote.requests.length > 0);
    mockHeldTurns.release("dm");
  } finally {
    configurePublicFetch(new Set());
    for (const name of ["group", "leak", "dm"]) mockHeldTurns.release(name);
  }
});

test("a Discord server channel turn can attach only files its own guest scope owns, never the person's or the org's", async () => {
  const { built, say, held } = discordPrivacyApp();
  try {
    const file = (id: string, ownerScopeId: string) =>
      built.files.put({
        id,
        ownerScopeId: ownerScopeId as ReturnType<typeof scopeId>,
        createdBy: ADA,
        name: `${id}.txt`,
        path: `${id}.txt`,
        mimetype: "text/plain",
        data: Buffer.from(`${id} contents`),
        direction: "out",
      });
    await file("ada-private", scopeId("personal", ADA));
    await file("org-wide", scopeId("org", "default-org"));
    await file("grace-private", scopeId("personal", "grace@example.com"));
    await file("guest-scope", GUEST_SCOPE);

    assert.deepEqual(await say("1580720845825773911", "!hold files"), { status: 200, body: { ok: true } });
    const group = await held("files");
    assert.equal(group.orgScopeId, scopeId("org", "default-org"));
    for (const id of ["ada-private", "org-wide", "grace-private"]) {
      const result = await group.tools.attach([{ file_id: id }]);
      assert.equal(result.ok, false, `${id} must not be attachable in a guest chat`);
    }
    const own = await group.tools.attach([{ file_id: "guest-scope" }]);
    assert.equal(own.ok, true, "a file this guest conversation produced can still be re-attached");
  } finally {
    mockHeldTurns.release("files");
  }
});
