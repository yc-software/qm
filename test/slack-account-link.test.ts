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
import { createSlackAccountLinks } from "../src/slack/account-link.ts";
import { withTenant } from "../src/tenants/context.ts";
import { testCore } from "./support/build-app.ts";
import { testAdvisoryLock, testDatabaseUrl, testUserStore } from "./support/test-database.ts";
import { testTenant as tenant } from "./support/test-tenant.ts";

const FOUNDER = "oidc:idp:founder";
const SLACK = { id: "work@acme.test", type: "internal" } as const;

async function fixture(opts: { bound?: boolean; admins?: string[] } = {}) {
  const deliveries = createPostgresDeliveryStore(testDatabaseUrl());
  const directory = createPostgresDirectoryStore(testDatabaseUrl());
  await directory.replace([
    { principalId: SLACK.id, slackId: "U1", displayName: "Ada at Acme", type: "internal" },
    { principalId: "matched@acme.test", slackId: "U2", displayName: "Matched", type: "internal" },
  ]);
  const principalLinks = createPrincipalLinkService(testUserStore(), testAdvisoryLock());
  installPrincipalLinks(principalLinks);
  const links = () =>
    createSlackAccountLinks({
      signingSecret: "account-link-test-secret",
      portalUrl: "https://qm.example/",
      trustedIssuer: "https://idp.example",
      boundExternalOrg: async () => (opts.bound === false ? undefined : "acme"),
      brand: async () => "QM",
      enqueue: (input) => deliveries.enqueue(input),
    });
  const audits: Array<{ action: string; resource?: string }> = [];
  const deps = {
    ...testCore(),
    directory,
    principalLinks,
    replayDedupe: createPostgresReplayDedupe(testDatabaseUrl()),
    slackAccountLinks: links(),
    admin: { listGrants: async () => (opts.admins ?? []).map((principalId) => ({ principalId, role: "org_admin" })) },
    auditLog: { record: (_t: unknown, e: { action: string; resource?: string }) => audits.push(e) },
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
      signingKeys: ["account-link-test-secret"],
      actor: { p: as.actor ?? FOUNDER, exp: Date.now() + 60_000, ...(as.imp ? { imp: "admin" } : {}) },
    } as unknown as ApiCtx);
    return { status, data: JSON.parse(text) as { state?: string; error?: string; slack?: string } };
  }
  const messages = async () => (await deliveries.pending("principal")).map((d) => d.text);
  const ticketIn = (message: string) => /slack-account\/([\w.-]+)\)/.exec(message)![1]!;
  const offered = async () => {
    await deps.slackAccountLinks!.offer(tenant, SLACK);
    return ticketIn((await messages()).at(-1)!);
  };
  return { deps, links, call, messages, ticketIn, offered, principalLinks, audits };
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
  assert.deepEqual(await f.messages(), []);
  await f.links().offer(tenant, SLACK);
  await f.links().offer(tenant, SLACK);
  const sent = await f.messages();
  assert.equal(sent.length, 1);
  assert.match(sent[0]!, /\[connect your account\]\(https:\/\/qm\.example\/connect\/slack-account\//);

  const unbound = await fixture({ bound: false });
  await unbound.links().offer(tenant, SLACK);
  assert.deepEqual(await unbound.messages(), []);
});

test("opening the link while signed in joins the Slack account to the web account, once", async () => {
  const f = await fixture();
  const ticket = await f.offered();
  assert.deepEqual((await f.call("GET", ticket)).data, { state: "ready", slack: "Ada at Acme" });
  assert.equal(canonicalPerson(SLACK.id), SLACK.id);

  assert.deepEqual((await f.call("POST", ticket)).data, { state: "connected", slack: "Ada at Acme" });
  assert.equal(canonicalPerson(SLACK.id), FOUNDER);
  assert.deepEqual(
    f.audits.map((event) => [event.action, event.resource]),
    [["principal_link.create", `${SLACK.id} -> ${FOUNDER}`]],
  );
  assert.match((await f.messages()).at(-1)!, /^Connected\./);
  assert.equal((await f.call("GET", ticket)).data.state, "connected");

  await f.principalLinks.unlink(SLACK.id);
  const replay = await f.call("POST", ticket);
  assert.equal(replay.status, 410);
  assert.equal(canonicalPerson(SLACK.id), SLACK.id);
});

test("the link is refused for anyone who has not proved both accounts are theirs", async () => {
  const f = await fixture({ admins: [SLACK.id] });
  const ticket = await f.offered();
  const refused = async (as: Parameters<typeof f.call>[2], token = ticket) => {
    const answer = await f.call("POST", token, as);
    assert.equal(canonicalPerson(SLACK.id), SLACK.id);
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
  const elsewhere = createSlackAccountLinks({
    signingSecret: "account-link-test-secret",
    portalUrl: "https://qm.example",
    trustedIssuer: "https://idp.example",
    boundExternalOrg: async () => "other",
    brand: async () => "QM",
    enqueue: async (input) => void (foreign = f.ticketIn(input.text)),
  });
  await elsewhere.offer(
    withTenant("00000000-0000-4000-8000-00000000beef", (other) => other),
    SLACK,
  );
  assert.deepEqual(await refused({}, foreign), [403, "other_workspace"]);
});

test("an expired link can be exchanged for a new one in Slack", async () => {
  const f = await fixture();
  const ticket = await f.offered();
  mock.timers.enable({ apis: ["Date"], now: Date.now() + 25 * 60 * 60_000 });
  try {
    assert.equal((await f.call("POST", ticket)).status, 410);
    assert.equal(canonicalPerson(SLACK.id), SLACK.id);
    assert.equal((await f.call("POST", ticket, { renew: true })).data.state, "sent");
    const fresh = f.ticketIn((await f.messages()).at(-1)!);
    assert.notEqual(fresh, ticket);
    assert.equal((await f.call("POST", fresh)).data.state, "connected");
    assert.equal(canonicalPerson(SLACK.id), FOUNDER);
  } finally {
    mock.timers.reset();
  }
});
