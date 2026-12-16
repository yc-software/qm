import { mock, test } from "node:test";
import assert from "node:assert/strict";
import type { ServerResponse } from "node:http";
import { slackAccountLinkRoutes } from "../src/api/routes/slack-account-link.ts";
import type { ApiCtx } from "../src/api/routes/route.ts";
import type { ServerDeps } from "../src/api/deps.ts";
import { mintSignedPayload } from "../src/auth/signed-token.ts";
import { createPostgresDeliveryStore } from "../src/delivery/postgres-delivery-store.ts";
import { canonicalPerson, installPrincipalLinks } from "../src/directory/person.ts";
import { createPostgresDirectoryStore } from "../src/directory/postgres-directory-store.ts";
import { createIdempotencyStore, type IdempotencyRecord } from "../src/idempotency/idempotency-store.ts";
import { createPrincipalLinkService } from "../src/identity/principal-links.ts";
import {
  AccountLinkRefusal,
  accountLinkMessage,
  createSlackAccountLinks,
  registerAccountLinkActions,
} from "../src/slack/account-link.ts";
import type { CoreTurnBody } from "../src/surfaces/turn-flow.ts";
import { testCore } from "./support/build-app.ts";
import { testAdvisoryLock, testDatabaseUrl, testMap, testUserStore } from "./support/test-database.ts";
import { testTenant as tenant } from "./support/test-tenant.ts";

const FOUNDER = "oidc:idp:founder";
const SLACK = { id: "work@acme.test", type: "internal" } as const;
const spoke = (externalId: string, turn: Partial<CoreTurnBody> = {}) =>
  ({ actor: { externalId }, origin: { kind: "human" }, ...turn }) as CoreTurnBody;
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
  const inactive = new Set<string>();
  const record = (_t: unknown, event: { action: string; resource: string }) =>
    void audits.push(`${event.action} ${event.resource}`);
  const identity = {
    refresh: async () => {},
    classify: (id: string) => ({ id, type: inactive.has(id) ? ("guest" as const) : ("internal" as const) }),
    isInternal: (p: { type: string }) => p.type === "internal",
    externalMember: (id: string) => (id === "invited@acme.test" ? ({ email: id } as never) : undefined),
    resolve: (actor: { externalId: string; isExternalGuest?: boolean }) => ({
      id: canonicalPerson(actor.externalId),
      type: actor.isExternalGuest ? ("guest" as const) : ("internal" as const),
    }),
  };
  const idempotency = createIdempotencyStore(testMap<IdempotencyRecord>());
  const links = () =>
    createSlackAccountLinks({
      signingSecret: SECRET,
      verificationKeys: [SECRET],
      portalUrl: "https://qm.example/",
      trustedIssuer: "https://idp.example",
      boundExternalOrg: async () => (opts.bound === false ? undefined : "acme"),
      brand: async () => "QM",
      label: async (id) => `Maya (${id})`,
      enqueue: (input) => deliveries.enqueue(input),
      identity,
      directory,
      adminGrants: async () => [...admins].map((principalId) => ({ principalId, role: "org_admin" }) as never),
      principalLinks,
      idempotency,
      auditLog: { record },
    });
  const deps = { ...testCore(), directory, slackAccountLinks: links(), auditLog: { record } } as unknown as ServerDeps;
  async function call(method: "GET" | "POST", ticket: string, as: { actor?: string; imp?: true } = {}) {
    let status = 0;
    let text = "";
    const res = {
      setHeader() {},
      getHeader() {},
      writeHead: (code: number) => void (status = code),
      end: (value: string) => void (text = value),
    } as unknown as ServerResponse;
    await slackAccountLinkRoutes
      .find((r) => "path" in r && r.method === method)!
      .handle({
        deps,
        res,
        tenant,
        params: { ticket },
        actor: { p: as.actor ?? FOUNDER, exp: Date.now() + 60_000, ...(as.imp ? { imp: "admin" } : {}) },
      } as unknown as ApiCtx);
    return { status, data: JSON.parse(text) as { state?: string; error?: string; slack?: string } };
  }
  const sent = async () => deliveries.pending("principal");
  const cards = async () => (await sent()).flatMap((delivery) => delivery.destination.accountLink ?? []);
  const offered = async () => {
    await deps.slackAccountLinks!.offer(spoke(SLACK.id));
    return /slack-account\/([\w.-]+)\)/.exec((await sent()).at(-1)!.text)![1]!;
  };
  const asked = async (ticket: string) => {
    assert.deepEqual((await call("POST", ticket)).data, { state: "asked", slack: "Ada at Acme" });
    return (await cards()).at(-1)!;
  };
  const decide = (card: string, approve: boolean, clicker: string = SLACK.id) =>
    deps.slackAccountLinks!.decide(card, { externalId: clicker }, approve);
  return { links, call, sent, cards, offered, asked, decide, principalLinks, audits, admins, inactive };
}

test("a Slack member with no web sign-in is offered a private link once, and nobody else is", async () => {
  const f = await fixture();
  await f.principalLinks.link({
    principalId: "oidc:idp:matched",
    canonicalId: "matched@acme.test",
    evidence: "same email",
    linkedBy: "admin",
  });
  for (const turn of [
    spoke("matched@acme.test"),
    spoke("invited@acme.test"),
    spoke("guest@other.test", { actor: { externalId: "guest@other.test", isExternalGuest: true } }),
    spoke(SLACK.id, { origin: { kind: "automation" } as never }),
    spoke(SLACK.id, { surface: "web" }),
    spoke(SLACK.id, { botActor: true }),
    spoke(SLACK.id, { approval: { requestId: "r1", approved: true } }),
    spoke(SLACK.id, { sessionSenderId: "another-session" }),
    spoke(SLACK.id, { surfaceOrigin: { audience: "external" } as never }),
  ])
    await f.links().offer(turn);
  assert.deepEqual(await f.sent(), []);
  await f.links().offer(spoke(SLACK.id));
  await f.links().offer(spoke(SLACK.id));
  const sent = await f.sent();
  assert.equal(sent.length, 1);
  assert.match(sent[0]!.text, /\[Connect your account\]\(https:\/\/qm\.example\/connect\/slack-account\//);

  const unbound = await fixture({ bound: false });
  await unbound.links().offer(spoke(SLACK.id));
  assert.deepEqual(await unbound.sent(), []);
});

test("the accounts join only after the web account asks and the Slack owner approves in Slack", async () => {
  const f = await fixture();
  const ticket = await f.offered();
  assert.deepEqual((await f.call("GET", ticket)).data, { state: "ready", slack: "Ada at Acme" });
  const card = await f.asked(ticket);
  assert.match((await f.sent()).at(-1)!.text, /^Maya \(oidc:idp:founder\) asked to connect this Slack account/);
  assert.equal((await f.call("POST", ticket)).data.state, "waiting");
  assert.equal((await f.cards()).length, 1);

  await assert.rejects(f.decide(card, true, "matched@acme.test"), /Only the owner of this Slack account/);
  f.admins.add(SLACK.id);
  await assert.rejects(f.decide(card, true), /administrator's help/);
  f.admins.clear();
  f.inactive.add(FOUNDER);
  await assert.rejects(f.decide(card, true), /inactive/);
  f.inactive.clear();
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
  assert.notEqual(await f.asked(ticket), card);
});

test("a declined, stale or forged request connects nothing, and a decline stops that person asking again", async () => {
  const f = await fixture();
  const ticket = await f.offered();
  const stale = await f.asked(ticket);
  await assert.rejects(f.decide(`${stale.slice(0, -4)}AAAA`, true), /isn't valid/);
  const start = Date.now();
  mock.timers.enable({ apis: ["Date"], now: start + 11 * 60_000 });
  try {
    assert.match(await f.decide(stale, true), /expired before it was answered/);
    const fresh = await f.asked(ticket);
    assert.notEqual(fresh, stale);
    assert.match(await f.decide(fresh, false), /^Not connected\. Nothing was changed/);
    await assert.rejects(f.decide(fresh, true), /already answered/);
  } finally {
    mock.timers.reset();
  }
  const again = await f.call("POST", ticket);
  assert.deepEqual([again.status, again.data.error], [409, "declined"]);
  assert.equal((await f.cards()).length, 2);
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
  f.inactive.add(FOUNDER);
  assert.deepEqual(await refused({}), [403, "inactive_account"]);
  f.inactive.clear();
  assert.deepEqual(await refused({}, "not-a-ticket"), [404, "invalid_link"]);

  await f.principalLinks.link({
    principalId: "oidc:idp:matched",
    canonicalId: "matched@acme.test",
    evidence: "same email",
    linkedBy: "admin",
  });
  assert.deepEqual(await refused({ actor: "matched@acme.test" }), [409, "already_connected"]);

  const foreign = await mintSignedPayload(
    { purpose: "slack-account-connect", org: "elsewhere", member: SLACK.id },
    SECRET,
  );
  assert.deepEqual(await refused({}, foreign), [403, "other_workspace"]);
  assert.deepEqual(await f.cards(), []);
});

test("the Slack card's buttons carry the request to core and settle the card with its answer", async () => {
  const handlers = new Map<string, (args: unknown) => Promise<void>>();
  const decisions: unknown[] = [];
  const shown: Array<{ text: string; user?: string }> = [];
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
