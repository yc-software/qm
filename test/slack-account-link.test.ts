import { mock, test } from "node:test";
import assert from "node:assert/strict";
import type { ServerResponse } from "node:http";
import { slackAccountLinkRoutes } from "../src/api/routes/slack-account-link.ts";
import type { ApiCtx } from "../src/api/routes/route.ts";
import type { ServerDeps } from "../src/api/deps.ts";
import { createPostgresReplayDedupe } from "../src/auth/replay-dedupe.ts";
import { createPostgresDeliveryStore } from "../src/delivery/postgres-delivery-store.ts";
import { canonicalPerson, installPrincipalLinks } from "../src/directory/person.ts";
import { createPostgresDirectoryStore } from "../src/directory/postgres-directory-store.ts";
import { createPrincipalLinkService } from "../src/identity/principal-links.ts";
import {
  AccountLinkRefusal,
  accountLinkMessage,
  createSlackAccountLinks,
  registerAccountLinkActions,
} from "../src/slack/account-link.ts";
import { withTenant } from "../src/tenants/context.ts";
import { testCore } from "./support/build-app.ts";
import { testAdvisoryLock, testDatabaseUrl, testUserStore } from "./support/test-database.ts";
import { testTenant as tenant } from "./support/test-tenant.ts";

const FOUNDER = "oidc:idp:founder";
const SLACK = { id: "work@acme.test", type: "internal" } as const;
const SECRET = "account-link-test-secret";

async function fixture(opts: { bound?: boolean; admins?: string[] } = {}) {
  const deliveries = createPostgresDeliveryStore(testDatabaseUrl());
  const directory = createPostgresDirectoryStore(testDatabaseUrl());
  await directory.replace([
    { principalId: SLACK.id, slackId: "U1", displayName: "Ada at Acme", type: "internal" },
    { principalId: "matched@acme.test", slackId: "U2", displayName: "Matched", type: "internal" },
  ]);
  const principalLinks = createPrincipalLinkService(testUserStore(), testAdvisoryLock());
  installPrincipalLinks(principalLinks);
  const audits: string[] = [];
  const admins = new Set(opts.admins);
  const identity = {
    refresh: async () => {},
    classify: (id: string) => ({ id, type: "internal" as const }),
    resolve: (actor: { externalId: string }) => ({ id: canonicalPerson(actor.externalId), type: "internal" as const }),
  };
  type Enqueue = Parameters<typeof createSlackAccountLinks>[0]["enqueue"];
  const links = (enqueue: Enqueue = (input) => deliveries.enqueue(input)) =>
    createSlackAccountLinks({
      signingSecret: SECRET,
      verificationKeys: [SECRET],
      portalUrl: "https://qm.example/",
      trustedIssuer: "https://idp.example",
      boundExternalOrg: async () => (opts.bound === false ? undefined : "acme"),
      brand: async () => "QM",
      label: async (id) => `Maya (${id})`,
      enqueue,
      identity,
      directory,
      adminRank: async (id) => (admins.has(id) ? 2 : 0),
      principalLinks,
      replayDedupe: createPostgresReplayDedupe(testDatabaseUrl()),
      auditLog: { record: (_t, event) => void audits.push(`${event.action} ${event.resource}`) },
    });
  const deps = {
    ...testCore(),
    identity,
    directory,
    principalLinks,
    slackAccountLinks: links(),
    auditLog: {
      record: (_t: unknown, event: { action: string; resource: string }) =>
        audits.push(`${event.action} ${event.resource}`),
    },
  } as unknown as ServerDeps;
  async function call(method: "GET" | "POST", ticket: string, as: { actor?: string; imp?: true; renew?: true } = {}) {
    let status = 0;
    let text = "";
    const res = {
      setHeader() {},
      getHeader() {},
      writeHead: (code: number) => void (status = code),
      end: (value: string) => void (text = value),
    } as unknown as ServerResponse;
    const path = `/v1/slack/account-link/:ticket${as.renew ? "/renew" : ""}`;
    const route = slackAccountLinkRoutes.find((r) => "path" in r && r.method === method && r.path === path)!;
    await route.handle({
      deps,
      res,
      tenant,
      params: { ticket },
      signingKeys: [SECRET],
      actor: { p: as.actor ?? FOUNDER, exp: Date.now() + 60_000, ...(as.imp ? { imp: "admin" } : {}) },
    } as unknown as ApiCtx);
    return { status, data: JSON.parse(text) as { state?: string; error?: string; slack?: string } };
  }
  const sent = async () => deliveries.pending("principal");
  const ticketIn = (message: string) => /slack-account\/([\w.-]+)\)/.exec(message)![1]!;
  const offered = async () => {
    await deps.slackAccountLinks!.offer(tenant, SLACK);
    return ticketIn((await sent()).at(-1)!.text);
  };
  const asked = async (ticket: string) => {
    assert.deepEqual((await call("POST", ticket)).data, { state: "asked", slack: "Ada at Acme" });
    return (await sent()).at(-1)!.destination.accountLink!;
  };
  const decide = (card: string, approve: boolean, clicker: string = SLACK.id) =>
    deps.slackAccountLinks!.decide(card, { externalId: clicker }, approve);
  return { links, call, sent, ticketIn, offered, asked, decide, principalLinks, audits, admins };
}

test("a Slack member with no web sign-in is offered a private link once, and nobody else is", async () => {
  const f = await fixture();
  await f.principalLinks.link({
    principalId: "oidc:idp:matched",
    canonicalId: "matched@acme.test",
    evidence: "same email",
    linkedBy: "admin",
  });
  await f.links().offer(tenant, { id: "matched@acme.test", type: "internal" });
  await f.links().offer(tenant, { id: "guest@other.test", type: "guest" });
  assert.deepEqual(await f.sent(), []);
  await f.links().offer(tenant, SLACK);
  await f.links().offer(tenant, SLACK);
  const sent = await f.sent();
  assert.equal(sent.length, 1);
  assert.match(sent[0]!.text, /\[connect your account\]\(https:\/\/qm\.example\/connect\/slack-account\//);

  const unbound = await fixture({ bound: false });
  await unbound.links().offer(tenant, SLACK);
  assert.deepEqual(await unbound.sent(), []);
});

test("the accounts join only after the web account asks and the Slack owner approves in Slack", async () => {
  const f = await fixture();
  const ticket = await f.offered();
  assert.deepEqual((await f.call("GET", ticket)).data, { state: "ready", slack: "Ada at Acme" });
  const card = await f.asked(ticket);
  assert.match((await f.sent()).at(-1)!.text, /^Maya \(oidc:idp:founder\) asked to connect this Slack account/);
  assert.equal(canonicalPerson(SLACK.id), SLACK.id);

  await assert.rejects(f.decide(card, true, "matched@acme.test"), /Only the owner of this Slack account/);
  f.admins.add(SLACK.id);
  await assert.rejects(f.decide(card, true), /administrator's help/);
  f.admins.clear();
  assert.equal(canonicalPerson(SLACK.id), SLACK.id);
  assert.match(await f.decide(card, true), /^Connected\./);
  assert.equal(canonicalPerson(SLACK.id), FOUNDER);
  assert.deepEqual(f.audits, [
    `principal_link.request ${SLACK.id} -> ${FOUNDER}`,
    `principal_link.create ${SLACK.id} -> ${FOUNDER}`,
  ]);
  assert.equal((await f.call("GET", ticket)).data.state, "connected");

  await f.principalLinks.unlink(SLACK.id);
  await assert.rejects(f.decide(card, true), /already answered/);
  assert.equal(canonicalPerson(SLACK.id), SLACK.id);
});

test("declining, waiting too long or a forged card connects nothing", async () => {
  const f = await fixture();
  const ticket = await f.offered();
  const first = await f.asked(ticket);
  assert.equal(await f.asked(ticket), first);
  await assert.rejects(f.decide(`${first.slice(0, -4)}AAAA`, true), /expired/);
  assert.equal(await f.decide(first, false), "Not connected. Nothing was changed.");
  await assert.rejects(f.decide(first, true), /already answered/);

  const start = Date.now();
  mock.timers.enable({ apis: ["Date"], now: start + 11 * 60_000 });
  try {
    const late = await f.asked(ticket);
    assert.notEqual(late, first);
    mock.timers.setTime(start + 22 * 60_000);
    await assert.rejects(f.decide(late, true), /expired/);
  } finally {
    mock.timers.reset();
  }
  assert.equal(canonicalPerson(SLACK.id), SLACK.id);
});

test("a request is refused for anyone who may not connect that Slack account", async () => {
  const f = await fixture({ admins: [SLACK.id] });
  const ticket = await f.offered();
  const refused = async (as: Parameters<typeof f.call>[2], token = ticket) => {
    const answer = await f.call("POST", token, as);
    return [answer.status, answer.data.error];
  };
  assert.deepEqual(await refused({ actor: "invited@elsewhere.test" }), [403, "sign_in_required"]);
  assert.deepEqual(await refused({ imp: true }), [403, "forbidden"]);
  assert.deepEqual(await refused({}), [409, "needs_admin"]);
  assert.deepEqual(await refused({}, "not-a-ticket"), [404, "invalid_link"]);

  await f.principalLinks.link({
    principalId: "oidc:idp:matched",
    canonicalId: "matched@acme.test",
    evidence: "same email",
    linkedBy: "admin",
  });
  assert.deepEqual(await refused({ actor: "matched@acme.test" }), [409, "already_connected"]);

  let foreign = "";
  await f
    .links(async (input) => void (foreign = f.ticketIn(input.text)))
    .offer(
      withTenant("00000000-0000-4000-8000-00000000beef", (other) => other),
      SLACK,
    );
  assert.deepEqual(await refused({}, foreign), [403, "other_workspace"]);
  assert.equal((await f.sent()).filter((delivery) => delivery.destination.accountLink).length, 0);
});

test("an expired link can be exchanged for a new one in Slack", async () => {
  const f = await fixture();
  const ticket = await f.offered();
  mock.timers.enable({ apis: ["Date"], now: Date.now() + 25 * 60 * 60_000 });
  try {
    assert.equal((await f.call("POST", ticket)).status, 410);
    assert.equal((await f.call("POST", ticket, { renew: true })).data.state, "sent");
    const fresh = f.ticketIn((await f.sent()).at(-1)!.text);
    assert.notEqual(fresh, ticket);
    assert.match(await f.decide(await f.asked(fresh), true), /^Connected\./);
    assert.equal(canonicalPerson(SLACK.id), FOUNDER);
  } finally {
    mock.timers.reset();
  }
});

test("the Slack card's buttons carry the request to core and settle the card with its answer", async () => {
  const handlers = new Map<string, (args: unknown) => Promise<void>>();
  const decisions: unknown[] = [];
  const shown: Array<{ text: string; blocks?: unknown[]; user?: string }> = [];
  registerAccountLinkActions(
    { action: (id, handler) => void handlers.set(id, handler) },
    {
      directory: { classifyActor: async (_client: unknown, id: string) => ({ externalId: id }) } as never,
      core: {
        decideAccountLink: async (value: string, actor: { externalId: string }, approve: boolean) => {
          decisions.push([value, actor.externalId, approve]);
          if (!approve) throw new AccountLinkRefusal("This request was already answered.");
          return "Connected.";
        },
      } as never,
    },
  );
  const card = accountLinkMessage("signed-request", "Maya asked to connect this Slack account.");
  const buttons = (card.blocks[1] as { elements: Array<{ action_id: string; value: string }> }).elements;
  for (const button of buttons)
    await handlers.get(button.action_id)!({
      ack: async () => {},
      body: { user: { id: "U1" }, channel: { id: "D1" }, message: { ts: "1.1" } },
      action: button,
      client: {
        chat: { update: async (m: never) => void shown.push(m), postEphemeral: async (m: never) => void shown.push(m) },
      },
    });
  assert.deepEqual(decisions, [
    ["signed-request", "U1", true],
    ["signed-request", "U1", false],
  ]);
  assert.equal(shown[0]!.text, "Connected.");
  assert.deepEqual([shown[1]!.user, shown[1]!.text], ["U1", "This request was already answered."]);
});
