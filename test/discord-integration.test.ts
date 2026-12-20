import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { setTimeout as wait } from "node:timers/promises";
import { it } from "node:test";
import { Collection, Events, REST, Status, type Client } from "discord.js";
import { createNoopLeaderLease } from "../src/persistence/leader-lease.ts";
import { createNoopAdvisoryLock } from "../src/persistence/advisory-lock.ts";
import { createDiscordClient } from "../src/surfaces/discord/client.ts";
import { createDiscordIntegration } from "../src/surfaces/discord/integration.ts";
import { createGenericChatInbound } from "../src/surfaces/generic-chat/inbound.ts";
import { boundTenant, withTenant } from "../src/tenants/context.ts";
import { describeTwoTenants } from "./support/two-tenants.ts";
import type { DiscordLinks } from "../src/surfaces/discord/settings.ts";
import type { UserLink } from "../src/identity/user-store.ts";

function memoryLinks(): DiscordLinks {
  const tenants = new Map<string, Map<string, UserLink>>();
  const of = (tenant: { id: string }) => {
    const rows = tenants.get(tenant.id) ?? new Map<string, UserLink>();
    tenants.set(tenant.id, rows);
    return rows;
  };
  return {
    async linksFor(tenant, principalIds) {
      return principalIds.flatMap((id) => of(tenant).get(id) ?? []);
    },
    async linksWithOrigin(tenant, origin) {
      return [...of(tenant).values()].filter((row) => row.origin === origin);
    },
    async relink(tenant, unlink, links) {
      for (const id of unlink) of(tenant).delete(id);
      return links.map((input) => {
        const row = {
          userId: String(input.canonicalId),
          principalId: String(input.principalId),
          canonicalId: String(input.canonicalId),
          evidence: String(input.evidence),
          linkedBy: input.linkedBy,
          createdAt: Date.now(),
          ...(input.origin ? { origin: input.origin } : {}),
        };
        of(tenant).set(row.principalId, row);
        return row;
      });
    },
  };
}

const guildId = "1580720845825773700";
const botUserId = "1580720916135153600";
const discordUserId = "809575270293700600";
const email = "ada@example.test";
const mapping = { discordUserId, email };

describeTwoTenants("Discord workspace setup and delivery boundaries", (db) => {
  it("uses write-only secrets, reserves a bot to one tenant, and treats even mapped server participants as external", async (t) => {
    t.mock.method(REST.prototype, "get", async (route: string) => {
      if (route === "/users/@me") return { id: botUserId, username: "QM QA", bot: true };
      if (route === `/guilds/${guildId}`) return { id: guildId, name: "QA" };
      throw new Error("unexpected Discord request");
    });
    const secrets = new Map<string, string>();
    const turns: Array<{ audience: unknown; tenant: string | undefined; thread: unknown }> = [];
    const rosters: Array<readonly string[] | undefined> = [];
    let dispatch: ReturnType<typeof createGenericChatInbound>["dispatch"] | undefined;
    const integration = createDiscordIntegration({
      pg: db.app,
      lock: createNoopAdvisoryLock(),
      lease: createNoopLeaderLease(),
      secrets: {
        async put(ref, value) {
          secrets.set(ref, value);
          return ref;
        },
        async get(ref) {
          return secrets.get(ref)!;
        },
        async delete(ref) {
          secrets.delete(ref);
        },
      },
      members: async (addresses) => new Set(addresses.filter((address) => address === email)),
      links: memoryLinks(),
      handler: (getClient, accountTenant) => {
        const inbound = createGenericChatInbound({
          accountTenant,
          client: createDiscordClient(getClient),
          stageBlob: async () => ({ blobId: "" }),
          isInternalEmail: async (address, verified) => address === email && verified,
          app: {
            async turn() {
              throw new Error("expected the shared turn driver");
            },
            ingestSurfaceEvents: async () => ({ upserted: 1 }),
            onContextRequestCreated: () => () => {},
            fulfillContextRequest: async () => false,
          },
          surfaceCache: { readMessages: async () => [] },
          unansweredReply: async () => {},
          guestReply: async () => {},
          onAction: async () => {},
          registerGroup: async (_tenant, _group, roster) => {
            rosters.push(roster);
          },
          turns: {
            start: async ({ body, where }) => {
              turns.push({ audience: body.surfaceOrigin?.audience, tenant: boundTenant(), thread: where.thread });
            },
          },
        });
        dispatch = inbound.dispatch;
        return { inbound, relay: { start() {}, async stop() {} } };
      },
    });
    const [owner, other] = db.tenants;
    const { admin } = integration;
    const original = "qa-original-token";
    const replacement = "qa-replacement-token";
    const input = { guildId, userMappings: [mapping], updatedBy: email, botToken: original };
    const status = await withTenant(owner, (tenant) => admin.connect(tenant, input));
    assert.equal(status.configured, true);
    assert.deepEqual(status.userMappings, [mapping]);
    assert.ok(!JSON.stringify(status).includes(original));
    const [row] = await db.owner.q("SELECT settings FROM tenants WHERE id = $1", [owner]);
    assert.ok(!JSON.stringify(row).includes(original));
    assert.equal((await withTenant(other, admin.status)).configured, false);
    await assert.rejects(
      withTenant(other, (tenant) => admin.connect(tenant, input)),
      /already connected/,
    );
    assert.deepEqual([...secrets.values()], [original]);
    await withTenant(owner, (tenant) => admin.connect(tenant, { ...input, botToken: replacement }));
    assert.deepEqual([...secrets.values()], [replacement]);

    const user = { id: discordUserId, email, member: true };
    const bot = { id: botUserId, bot: true };
    const event = (kind: "group" | "dm", id: string, thread?: string) => ({
      protocol: 2,
      type: "message.created",
      event_id: id,
      account: guildId,
      chat: { id, kind, members: [user, bot] },
      message: { id, user, body: "hello", created_at: "2026-12-10T00:00:00Z", mentions_agent: true },
      ...(thread ? { thread_id: thread } : {}),
    });
    assert.ok(dispatch);
    assert.equal((await dispatch(event("group", "1580720845825773710", "1580720845825773711"))).status, 200);
    assert.equal((await dispatch(event("dm", "1580720845825773712"))).status, 200);
    assert.deepEqual(turns, [
      { audience: "external", tenant: owner, thread: "1580720845825773711" },
      { audience: "internal", tenant: owner, thread: undefined },
    ]);
    assert.deepEqual(rosters, [undefined]);
    const unlinked: unknown[] = [];
    const disconnected = await withTenant(owner, (tenant) =>
      admin.disconnect(tenant, email, (action, link) => unlinked.push([action, link])),
    );
    assert.deepEqual(disconnected.userMappings, []);
    assert.deepEqual(unlinked, [["principal_link.delete", mapping]]);
    assert.equal((await dispatch(event("dm", "1580720845825773713"))).status, 404);
    assert.equal(secrets.size, 0);
  });
});

async function until(check: () => boolean | Promise<boolean>) {
  for (let i = 0; i < 150; i++) {
    if (await check()) return;
    await wait(15);
  }
  assert.fail("Discord Gateway state did not settle");
}

describeTwoTenants("Discord Gateway lifecycle", (db) => {
  it("isolates slow logins and stops on terminal failures without restarting on roster edits", async (t) => {
    const otherGuild = "1580720845825773720";
    const otherBot = "1580720916135153620";
    let validationBot = botUserId;
    t.mock.method(REST.prototype, "get", async (route: string) => {
      if (route === "/users/@me") return { id: validationBot, username: "QM QA", bot: true };
      return { id: route.split("/").at(-1), name: "QA" };
    });
    const secrets = new Map<string, string>();
    const clients: Array<{ events: EventEmitter; closed: boolean; token?: string }> = [];
    let available: (account: string) => Client | undefined = () => undefined;
    let privateAllowed: (account: string, userId: string) => Promise<boolean> = async () => false;
    const readyLease = createNoopLeaderLease();
    const dependencies: Parameters<typeof createDiscordIntegration>[0] = {
      pg: db.app,
      lock: createNoopAdvisoryLock(),
      lease: readyLease,
      reconcileMs: 15,
      loginTimeoutMs: 100,
      secrets: {
        async put(ref, value) {
          secrets.set(ref, value);
          return ref;
        },
        async get(ref) {
          return secrets.get(ref)!;
        },
        async delete(ref) {
          secrets.delete(ref);
        },
      },
      members: async (addresses) => new Set(addresses),
      links: memoryLinks(),
      handler(getClient, _accountTenant, canDm) {
        available = getClient;
        privateAllowed = canDm;
        return {
          inbound: {
            dispatch: async () => ({ status: 200, body: {} }),
            dispatchDeletions: async () => ({ status: 200, body: {} }),
          },
          relay: { start() {}, async stop() {} },
        };
      },
      createClient() {
        const events = new EventEmitter();
        const state: (typeof clients)[number] = { events, closed: false };
        clients.push(state);
        const client = Object.assign(events, {
          ws: { shards: new Collection([[0, { status: Status.Ready }]]) },
          user: { id: botUserId, username: "QM QA" },
          guilds: { cache: new Collection([[guildId, {}]]) },
          isReady: () => !state.closed && state.token === "qa-live",
          async login(token: string) {
            state.token = token;
            if (token === "qa-stall") return new Promise<string>(() => {});
            events.emit(Events.ClientReady, client);
            return token;
          },
          async destroy() {
            state.closed = true;
          },
        });
        return client as unknown as Client;
      },
    };
    const owner = createDiscordIntegration(dependencies);
    const [good, slow] = db.tenants;

    const reader = createDiscordIntegration({
      ...dependencies,
      handler: () => ({
        inbound: { dispatch: async () => ({ status: 200, body: {} }) },
        relay: { start() {}, async stop() {} },
      }),
    });
    try {
      await withTenant(good, (tenant) =>
        owner.admin.connect(tenant, { guildId, botToken: "qa-live", userMappings: [mapping], updatedBy: email }),
      );
      validationBot = otherBot;
      await withTenant(slow, (tenant) =>
        owner.admin.connect(tenant, { guildId: otherGuild, botToken: "qa-stall", userMappings: [], updatedBy: email }),
      );
      owner.start();
      await until(() => Boolean(available(guildId)));
      assert.equal(await privateAllowed(guildId, discordUserId), true);
      validationBot = botUserId;
      const updated = await withTenant(good, (tenant) =>
        owner.admin.connect(tenant, { guildId, userMappings: [], updatedBy: email }),
      );
      assert.equal(updated.userMappings.length, 0);
      assert.equal(await privateAllowed(guildId, discordUserId), false);
      const healthy = clients.find((client) => client.token === "qa-live")!;
      healthy.events.emit(Events.ShardDisconnect, { code: 4014 });
      await until(async () => {
        const status = await withTenant(good, reader.admin.status);
        return "lastError" in status && status.lastError?.includes("Message Content Intent") === true;
      });
      assert.equal(available(guildId), undefined);
      await until(() => clients.some((client) => client.token === "qa-stall" && client.closed));
      await wait(65);
      assert.equal(clients.filter((client) => client.token === "qa-live").length, 1);
      assert.equal(clients.filter((client) => client.token === "qa-stall").length, 1);
    } finally {
      await owner.stop();
    }
  });
});
