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
  createSlackAccountLinks,
  registerAccountLinkActions,
  withAccountLinkOffer,
} from "../src/slack/account-link.ts";
import type { CoreTurnBody } from "../src/surfaces/turn-flow.ts";
import { testCore } from "./support/build-app.ts";
import { testAdvisoryLock, testDatabaseUrl, testMap, testUserStore } from "./support/test-database.ts";
import { testTenant as tenant } from "./support/test-tenant.ts";

const FOUNDER = "oidc:idp:member";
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
  async function call(
    method: "GET" | "POST",
    ticket: string,
    as: { actor?: string; imp?: true } = {},
    path: "" | "undo" = "",
  ) {
    let status = 0;
    let text = "";
    const res = {
      setHeader() {},
      getHeader() {},
      writeHead: (code: number) => void (status = code),
      end: (value: string) => void (text = value),
    } as unknown as ServerResponse;
    await slackAccountLinkRoutes
      .find((r) => "path" in r && r.method === method && r.path.endsWith("/undo") === path.endsWith("undo"))!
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
  const offered = async (linksFor = deps.slackAccountLinks!) => (await linksFor.offer(spoke(SLACK.id)))!.ticket;
  const click = (ticket: string, open: boolean, clicker: string = SLACK.id) =>
    deps.slackAccountLinks!.answer(ticket, { externalId: clicker }, open);
  return { links, deps, call, sent, offered, click, principalLinks, audits, admins, inactive };
}

test("an internal Slack member with no trusted web sign-in is welcomed once a day, and nobody else is", async () => {
  const f = await fixture();
  await f.principalLinks.link({
    principalId: "oidc:idp:matched",
    canonicalId: "matched@acme.test",
    evidence: "same email",
    linkedBy: "admin",
  });
  const links = f.links();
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
    assert.equal(await links.offer(turn), undefined);
  const offer = await links.offer(spoke(SLACK.id));
  assert.equal(
    offer?.text,
    "Welcome to QM! Sign in on the web to manage your connected apps, scheduled tasks and memory.",
  );
  assert.equal(offer?.button, "Sign in to QM");
  assert.equal(offer?.url, `https://qm.example/connect/slack-account/${offer?.ticket}`);
  assert.equal(await f.links().offer(spoke(SLACK.id)), undefined);
  mock.timers.enable({ apis: ["Date"], now: Date.now() + 25 * 60 * 60_000 });
  try {
    const tomorrow = await f.links().offer(spoke(SLACK.id));
    assert.ok(tomorrow);
    await f.click(tomorrow.ticket, false, "matched@acme.test");
    await f.click(tomorrow.ticket, false);
    mock.timers.setTime(Date.now() + 25 * 60 * 60_000);
    assert.equal(await f.links().offer(spoke(SLACK.id)), undefined);
  } finally {
    mock.timers.reset();
  }
  assert.equal(await (await fixture({ bound: false })).links().offer(spoke(SLACK.id)), undefined);
});

test("signing in from the Slack button and confirming joins the accounts once, and Undo separates them", async () => {
  const f = await fixture();
  const ticket = await f.offered();
  assert.deepEqual((await f.call("GET", ticket)).data, { state: "ready", slack: "Ada at Acme" });
  assert.deepEqual((await f.call("POST", ticket)).data.error, "not_opened");
  await f.click(ticket, true, "matched@acme.test");
  assert.deepEqual((await f.call("POST", ticket)).data.error, "not_opened");
  await f.click(ticket, true);

  assert.deepEqual((await f.call("POST", ticket)).data, { state: "connected", slack: "Ada at Acme" });
  assert.equal(canonicalPerson(SLACK.id), FOUNDER);
  assert.equal(
    (await f.sent()).at(-1)!.text,
    "Your Slack account is now connected to QM on the web as Maya (oidc:idp:member). If that wasn't you, ask your administrator to disconnect it.",
  );
  assert.equal((await f.call("GET", ticket)).data.state, "connected");
  assert.equal((await f.call("POST", ticket)).data.state, "connected");
  assert.equal((await f.sent()).length, 1);

  assert.deepEqual((await f.call("POST", ticket, {}, "undo")).data, { state: "disconnected", slack: "Ada at Acme" });
  assert.equal(canonicalPerson(SLACK.id), SLACK.id);
  assert.equal((await f.call("POST", ticket, {}, "undo")).data.state, "not_connected");
  assert.deepEqual((await f.call("POST", ticket)).data.error, "used");
  assert.deepEqual(f.audits, [
    `principal_link.create ${SLACK.id} -> ${FOUNDER}`,
    `principal_link.delete ${SLACK.id} -> ${FOUNDER}`,
  ]);
});

test("a link is refused for anyone who may not connect that Slack account, and a refusal does not use it up", async () => {
  const f = await fixture({ admins: [SLACK.id] });
  const ticket = await f.offered();
  await f.click(ticket, true);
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
  const mint = (claims: Record<string, unknown>) =>
    mintSignedPayload({ purpose: "slack-account-connect", member: SLACK.id, jti: "j", ...claims }, SECRET);
  assert.deepEqual(await refused({}, await mint({ org: "elsewhere", exp: Date.now() + 60_000 })), [
    403,
    "other_workspace",
  ]);
  mock.timers.enable({ apis: ["Date"], now: Date.now() - 2 * 24 * 60 * 60_000 });
  let stale: string;
  try {
    stale = await f.offered(f.links());
  } finally {
    mock.timers.reset();
  }
  assert.deepEqual(await refused({}, stale), [410, "expired"]);
  assert.equal(canonicalPerson(SLACK.id), SLACK.id);

  f.admins.clear();
  f.admins.add(FOUNDER);
  assert.deepEqual(await refused({}), [409, "needs_admin"]);
  f.admins.clear();
  assert.deepEqual((await f.call("POST", ticket)).data.state, "connected");
});

test("the welcome is posted privately to the person in Slack, and its buttons reach core", async () => {
  const posted: Array<Record<string, unknown>> = [];
  const answers: unknown[] = [];
  const core = {
    offerAccountLink: async () => ({
      text: "Welcome",
      button: "Sign in",
      ticket: "t1",
      url: "https://qm.example/c/t1",
    }),
    answerAccountLinkOffer: async (ticket: string, actor: { externalId: string }, open: boolean) =>
      void answers.push([ticket, actor.externalId, open]),
    submitTurn: async () => ({ status: "ok" }),
  };
  const flow = withAccountLinkOffer(core as never, () => ({
    chat: { postEphemeral: async (m: Record<string, unknown>) => void posted.push(m) },
  }));
  await flow.submitTurn(
    spoke(SLACK.id, {
      deliveryTarget: "C1:1.5",
      surfaceOrigin: { author: { surface: "slack", account: "default", id: "U1" } } as never,
    }),
  );
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(
    [posted[0]!.channel, posted[0]!.user, posted[0]!.thread_ts, posted[0]!.text],
    ["C1", "U1", "1.5", "Welcome"],
  );
  const buttons = (posted[0]!.blocks as Array<{ elements?: Array<Record<string, string>> }>)[1]!.elements!;
  assert.deepEqual(
    buttons.map((b) => [b.url, b.value]),
    [
      ["https://qm.example/c/t1", "t1"],
      [undefined, "t1"],
    ],
  );

  const handlers = new Map<string, (args: unknown) => Promise<void>>();
  const responses: unknown[] = [];
  registerAccountLinkActions(
    { action: (id, handler) => void handlers.set(id, handler) },
    {
      directory: { classifyActor: async (_client: unknown, id: string) => ({ externalId: id }) } as never,
      core: core as never,
    },
  );
  for (const button of buttons)
    await handlers.get(button.action_id!)!({
      ack: async () => {},
      body: { user: { id: "U1" } },
      action: button,
      client: {},
      respond: async (m: unknown) => void responses.push(m),
    });
  assert.deepEqual(answers, [
    ["t1", "U1", true],
    ["t1", "U1", false],
  ]);
  assert.deepEqual(responses, [{ delete_original: true }]);
});
