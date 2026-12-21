import { Readable } from "node:stream";
import { createDeliveryStore } from "../src/delivery/delivery-store.ts";
import type { CapabilityClaims } from "../src/auth/capability-token.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import type { ServerResponse } from "node:http";
import { composioRoutes, composioUserId } from "../src/api/routes/composio.ts";
import { composioAuthorizeRoutes } from "../src/api/routes/composio-authorize.ts";
import { composioCallbackRoutes } from "../src/api/routes/composio-callback.ts";
import { connectorRoutes } from "../src/api/routes/connectors.ts";
import type { ApiCtx } from "../src/api/routes/route.ts";
import type { ServerDeps } from "../src/api/deps.ts";
import { createKeychain } from "../src/credentials/keychain.ts";
import { withDeploymentCredentials } from "../src/credentials/deployment-credentials.ts";
import { deriveConnectorKey } from "../src/connectors/connector-client-store.ts";
import { createAclStore } from "../src/acl/acl-store.ts";
import { scopeId, personalScope } from "../src/types.ts";
import { orgId } from "../src/config.ts";
import { createPostgresDirectoryStore } from "../src/directory/postgres-directory-store.ts";
import { testAdvisoryLock, testDatabaseUrl, testMap, testUserStore } from "./support/test-database.ts";
import { createPostgresGrantStore } from "../src/acl/postgres-grant-store.ts";
import { testTenant as tenant } from "./support/test-tenant.ts";
import { approvedRequest, signOffs } from "./support/signed-off-action.ts";
import { liveRun } from "./support/live-run.ts";
import type { PendingApprovalRecord } from "../src/types.ts";
import { createSecretClientResolver, sealOAuthState } from "../src/connectors/oauth.ts";
import { createEnvSecretSource } from "../src/credentials/secret-source.ts";
import { testCore } from "./support/build-app.ts";

function fixture() {
  const keychain = createKeychain({
    lock: testAdvisoryLock(),
    creds: testMap(),
    grants: testMap(),
    asks: testMap(),
    key: deriveConnectorKey("composio-test"),
  });
  const acl = createAclStore(createPostgresGrantStore(testDatabaseUrl()));
  const app = { getSessionForViewer: async (_id: string, _viewer: { actorId: string }): Promise<unknown> => null };
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  const replies: unknown[] = [];
  const audits: Array<{ action: string; resource?: string }> = [];
  const signOff = signOffs({ getItems: async () => [] });
  const deps: Partial<ServerDeps> = {
    ...testCore(),
    approvals: testMap<PendingApprovalRecord>(),
    sessions: signOff.sessions as unknown as ServerDeps["sessions"],
    keychain,
    deliveries: createDeliveryStore(),
    serviceCreds: keychain,
    acl,
    config: { resolveSharingPostureDurable: async () => undefined } as unknown as ServerDeps["config"],
    composioReturns: testMap(),
    connectionWake: () => {},
    portalUrl: "https://qm.example",
    auditLog: {
      record: (_t: unknown, e: { action: string; resource?: string }) => audits.push(e),
    } as unknown as ServerDeps["auditLog"],
    runs: {
      get: async () => ({
        status: "running",
        sessionId: "cron:test-cron:fire:test-fire",
        attempts: 1,
        leaseToken: "test-lease",
        leaseExpiresAt: Date.now() + 60_000,
        request: liveRun("alice", "cron:test-cron:fire:test-fire").request,
      }),
    } as unknown as ServerDeps["runs"],
    composioFetch: (async (input, init) => {
      calls.push({ url: String(input), init });
      const result = replies.shift();
      if (result instanceof Error) throw result;
      if (result instanceof Response) return result;
      return Response.json(result);
    }) as typeof fetch,
  };
  async function invoke(
    path: string,
    body?: unknown,
    actor: string | null = "alice",
    capability?: CapabilityClaims,
    impersonating = false,
    approvedId?: string,
  ) {
    let status = 0;
    let text = "";
    let location: string | undefined;
    const headers: Record<string, string> = {};
    const url = new URL(path, "http://localhost");
    const res = {
      setHeader(name: string, value: string) {
        headers[name] = value;
      },
      getHeader() {},
      writeHead(code: number, headers?: { location?: string }) {
        status = code;
        location = headers?.location;
      },
      end(value: string) {
        text = value;
      },
    } as unknown as ServerResponse;
    const ctx = {
      req: approvedRequest(approvedId),
      method: "POST",
      deps,
      signingKeys: deps.signingSecret ? [deps.signingSecret] : undefined,
      app,
      res,
      url,
      body,
      tenant,
      capability,
      actor: actor ? { p: actor, exp: Date.now() + 60_000, ...(impersonating ? { imp: "admin" } : {}) } : null,
    } as ApiCtx;
    const route = [...composioRoutes, ...composioAuthorizeRoutes, ...composioCallbackRoutes].find(
      (r) => "path" in r && r.path === url.pathname,
    )!;
    await route.handle(ctx);
    return { status, data: text ? JSON.parse(text) : null, text, location, headers };
  }
  async function own(ownerId = "alice", service = "composio") {
    await keychain.save({ ownerId, service, envKey: "COMPOSIO_API_KEY", secret: "private-key" });
  }
  async function shared(granted = true, enabled = true) {
    const org = scopeId("org", orgId());
    await keychain.setServiceCredential(org, {
      slug: "composio",
      name: "Composio",
      delivery: "env",
      envKey: "COMPOSIO_API_KEY",
      secret: "company-key",
      host: "",
      enabled,
    });
    if (granted)
      await acl.grant(tenant, {
        ownerScopeId: org,
        ref: "service-cred:composio",
        granteeScopeId: org,
        permission: "read",
        grantedBy: "admin",
      });
  }
  const link = (account = "ca_test", url = "https://connect.composio.dev/link/lk_test") =>
    replies.push({ session_id: "trs_test" }, { redirect_url: url, connected_account_id: account });
  return { invoke, own, shared, link, calls, replies, deps, app, audits, signOff };
}

const SETTINGS = "https://qm.example/?view=settings";
const STATE = "composio-return-state-0001";
const RETURN_URL = `https://qm.example/s/chat?composioReturn=${STATE}`;

test("Composio requires a verified actor and never uses another person's key", async () => {
  const f = fixture();
  await f.own("bob");
  assert.equal((await f.invoke("/v1/composio/toolkits", undefined, null)).status, 401);
  assert.equal((await f.invoke("/v1/composio/toolkits")).status, 403);
  assert.equal(f.calls.length, 0);
});

test("company credentials require an applicable grant and must be enabled", async () => {
  for (const [granted, enabled] of [
    [false, true],
    [true, false],
  ]) {
    const f = fixture();
    await f.shared(granted, enabled);
    assert.equal((await f.invoke("/v1/composio/toolkits")).status, 403);
    assert.equal(f.calls.length, 0);
  }
  const f = fixture();
  await f.shared();
  f.replies.push({ items: [], next_cursor: null });
  assert.equal((await f.invoke("/v1/composio/toolkits")).status, 200);
  assert.equal(new Headers(f.calls[0]!.init?.headers).get("x-api-key"), "company-key");
});

test("the deployment Composio key serves a granted org with no key, and the org's own key comes first", async () => {
  const f = fixture();
  const org = scopeId("org", orgId());
  const stored = f.deps.serviceCreds!;
  const supplied = { slug: "composio", name: "C", host: "", secret: "deployment-key", composio: true as const };
  f.deps.serviceCreds = withDeploymentCredentials(stored, org, [supplied]);
  for (const ref of ["service-cred:composio", "service-cred:other"])
    await f.deps.acl!.grant(tenant, {
      ownerScopeId: org,
      ref,
      granteeScopeId: org,
      permission: "read",
      grantedBy: "a",
    });
  const keyUsed = async () => {
    f.replies.push({ items: [], next_cursor: null });
    assert.equal((await f.invoke(`/v1/composio/toolkits?cursor=${f.calls.length}`)).status, 200);
    return new Headers(f.calls.at(-1)!.init?.headers).get("x-api-key");
  };
  assert.equal(await keyUsed(), "deployment-key");
  const own = { slug: "other", name: "Own", delivery: "env" as const, envKey: "COMPOSIO_API_KEY", host: "" };
  await stored.setServiceCredential(org, { ...own, secret: "own-key" });
  assert.equal(await keyUsed(), "own-key");
  await stored.setServiceCredential(org, { ...own, secret: "own-key", enabled: false });
  assert.equal(await keyUsed(), "deployment-key");
  await stored.setServiceCredential(org, { ...own, slug: "composio", secret: "off", enabled: false });
  assert.equal((await f.invoke("/v1/composio/toolkits")).status, 403);
});

test("catalog preserves provider usage order, pagination, and strips raw fields", async () => {
  const f = fixture();
  await f.own();
  f.replies.push({
    items: [
      { slug: "gmail", name: "Gmail", meta: { description: "Email" }, secret: "do-not-return" },
      { slug: "github", name: "GitHub" },
    ],
    next_cursor: "page+2",
  });
  const r = await f.invoke("/v1/composio/toolkits?cursor=page%2B1");
  assert.equal(r.status, 200);
  assert.deepEqual(
    r.data.items.map((x: { id: string }) => x.id),
    ["gmail", "github"],
  );
  assert.equal(r.data.nextCursor, "page+2");
  assert.doesNotMatch(r.text, /private-key|do-not-return/);
  const url = new URL(f.calls[0]!.url);
  assert.equal(url.searchParams.get("sort_by"), "usage");
  assert.equal(url.searchParams.get("cursor"), "page+1");
  assert.equal((await f.invoke("/v1/composio/toolkits?cursor=page%2B1")).text, r.text);
  assert.equal(f.calls.length, 1, "the same page is served without asking Composio again");
});

test("the catalog can be asked for one app, which costs one small request", async () => {
  const f = fixture();
  await f.own();
  f.deps.mcpServers = {
    list: async () => [
      {
        id: "host",
        enabled: true,
        apps: [{ toolkit: "granola", name: "Granola", connectUrl: "https://host.example/x" }],
      },
    ],
  } as unknown as ServerDeps["mcpServers"];
  const app = (slug: string, name: string, scheme: string) => ({
    items: [{ slug, name, meta: { description: "Files" }, auth_schemes: [scheme], no_auth: scheme === "NO_AUTH" }],
    next_cursor: "more",
  });
  f.replies.push(app("dropbox", "Dropbox", "OAUTH2"));
  const one = await f.invoke("/v1/composio/toolkits?toolkit=dropbox");
  assert.deepEqual(one.data, {
    items: [
      { id: "dropbox", logoUrl: "https://logos.composio.dev/api/dropbox", name: "Dropbox", description: "Files" },
    ],
    nextCursor: null,
  });
  assert.equal(new URL(f.calls[0]!.url).pathname, "/api/v3.1/toolkits/multi");
  assert.deepEqual(JSON.parse(String(f.calls[0]!.init?.body)), { toolkits: ["dropbox"] });
  f.replies.push(app("hackernews", "Hacker News", "NO_AUTH"));
  assert.deepEqual((await f.invoke("/v1/composio/toolkits?toolkit=hackernews")).data.items, []);
  f.replies.push({ items: [] });
  assert.deepEqual(
    (await f.invoke("/v1/composio/toolkits?toolkit=granola")).data.items.map((x: { id: string }) => x.id),
    ["granola"],
  );
  f.replies.push({ items: [] }, app("linear_mcp", "Linear MCP", "OAUTH2"));
  assert.equal((await f.invoke("/v1/composio/toolkits?toolkit=linear")).data.items[0]?.id, "linear_mcp");
  f.replies.push(new Response("down", { status: 500 }));
  assert.equal((await f.invoke("/v1/composio/toolkits?toolkit=dropbox")).status, 502);
  assert.equal((await f.invoke("/v1/composio/toolkits?toolkit=../auth_configs")).status, 400);
  assert.equal(f.calls.length, 6);
});

test("ambiguous personal keys fail closed rather than switching to the company key", async () => {
  const f = fixture();
  await f.own();
  await f.own("alice", "another-project");
  await f.shared();
  assert.equal((await f.invoke("/v1/composio/toolkits")).status, 409);
  assert.equal(f.calls.length, 0);
});

test("authorization binds the session to the authenticated actor, ignoring supplied identity", async () => {
  for (const link of ["https://connect.composio.dev/link/lk_test", "https://app.composio.dev/link/lt_test"]) {
    const f = fixture();
    await f.own();
    f.replies.push(
      { session_id: "trs_test" },
      { redirect_url: link, connected_account_id: "ca_test", secret: "hidden" },
    );
    const r = await f.invoke("/v1/composio/authorize", { toolkit: "gmail", user_id: "bob", principalId: "bob" });
    assert.equal(r.status, 200);
    assert.deepEqual(r.data, { url: link, accountId: "ca_test" });
    const payload = JSON.parse(String(f.calls[0]!.init?.body));
    assert.equal(payload.user_id, composioUserId(orgId(), "alice"));
    assert.deepEqual(payload.toolkits, { enable: ["gmail"] });
    assert.deepEqual(payload.manage_connections, { enable: false });
    assert.equal(f.calls[1]!.url.endsWith("/tool_router/session/trs_test/link"), true);
  }
});

test("invalid toolkits and unsafe authorization destinations are rejected", async () => {
  const f = fixture();
  await f.own();
  assert.equal((await f.invoke("/v1/composio/authorize", { toolkit: "../../anything" })).status, 400);
  assert.equal(f.calls.length, 0);
  for (const redirect_url of [
    "https://evil.example/link/lk_test",
    "https://connect.composio.dev.evil.example/link/lk_test",
    "https://user:pass@connect.composio.dev/link/lk_test",
    "http://connect.composio.dev/link/lk_test",
    "https://connect.composio.dev/other",
  ]) {
    f.replies.push({ session_id: "trs_test" }, { redirect_url, connected_account_id: "ca_test" });
    assert.equal((await f.invoke("/v1/composio/authorize", { toolkit: "gmail" })).status, 502);
  }
});

test("upstream errors are redacted and identity is stable per organization and person", async () => {
  const f = fixture();
  await f.own();
  f.replies.push(new Error("private-key"));
  const r = await f.invoke("/v1/composio/toolkits");
  assert.equal(r.status, 502);
  assert.doesNotMatch(r.text, /private-key/);
  assert.notEqual(composioUserId("a", "alice"), composioUserId("b", "alice"));
  assert.notEqual(composioUserId("a", "alice"), composioUserId("a", "bob"));
  assert.deepEqual((await f.invoke("/v1/composio/identity")).data, {
    userId: composioUserId(orgId(), "alice"),
    userIds: [composioUserId(orgId(), "alice")],
  });
});

test("authorization supplies the callback and account binding without accepting unsafe callback schemes", async () => {
  const f = fixture();
  await f.own();
  for (const callbackUrl of ["javascript:alert(1)", "http://evil.example/", "https://user:password@example.com/"]) {
    const r = await f.invoke("/v1/composio/authorize", { toolkit: "gmail", callbackUrl }, null, privateCap);
    assert.equal(r.status, 400);
  }
  assert.equal(f.calls.length, 0);
  const callbackUrl = "https://qm.example/s/chat?composioReturn=nonce";
  f.link();
  const r = await f.invoke("/v1/composio/authorize", { toolkit: "gmail", callbackUrl }, null, privateCap);
  assert.equal(r.data.accountId, "ca_test");
  assert.equal(JSON.parse(String(f.calls[1]!.init?.body)).callback_url, callbackUrl);
});

test("connections return only this actor's active accounts and strip credentials", async () => {
  const f = fixture();
  await f.own();
  const owned = {
    id: "ca_gmail",
    user_id: composioUserId(orgId(), "alice"),
    status: "ACTIVE",
    toolkit: { slug: "gmail" },
    data: { token: "secret-token" },
    state: { val: { displayName: "alice@example.test", access_token: "secret-token" } },
  };
  f.replies.push({
    items: [
      owned,
      { ...owned, id: "ca_other", user_id: composioUserId(orgId(), "bob") },
      { ...owned, status: "INITIATED" },
      { ...owned, is_disabled: true },
    ],
    next_cursor: "next-page",
  });
  const r = await f.invoke("/v1/composio/connections?user_ids=bob&cursor=page-1");
  assert.equal(r.status, 200);
  assert.deepEqual(r.data, {
    items: [
      {
        id: "ca_gmail",
        toolkit: "gmail",
        userId: composioUserId(orgId(), "alice"),
        displayName: "alice@example.test",
        missingScopes: [],
      },
    ],
    nextCursor: "next-page",
  });
  const q = new URL(f.calls[0]!.url).searchParams;
  assert.equal(q.get("user_ids"), composioUserId(orgId(), "alice"));
  assert.equal(q.get("statuses"), "ACTIVE");
  assert.equal(q.get("cursor"), "page-1");
  assert.doesNotMatch(r.text, /secret-token|private-key|user_id/);
});

test("connections report the scopes an app's configuration asks for that the connection was never asked for", async () => {
  const f = fixture();
  await f.own();
  const account = (id: string, created: string, config = "ac_x") => ({
    id,
    user_id: composioUserId(orgId(), "alice"),
    status: "ACTIVE",
    toolkit: { slug: "twitter" },
    auth_config: { id: config },
    created_at: created,
    state: { authScheme: "OAUTH2", val: { scope: "tweet.read", access_token: "secret-token" } },
  });
  const bodies: Record<string, unknown> = {
    connected_accounts: {
      items: [
        account("ca_old", "2026-01-01T00:00:00Z"),
        account("ca_new", "2026-03-01T00:00:00Z"),
        account("ca_unrecorded", "2026-01-01T00:00:00Z"),
        account("ca_unreadable", "2026-01-01T00:00:00Z", "ac_gone"),
      ],
    },
    ac_x: {
      last_updated_at: "2026-02-01T00:00:00Z",
      credentials: { scopes: ["tweet.read", "users.read", "offline.access", "dm.read"], client_secret: "s3" },
    },
    ca_old: {
      requested_scopes: ["tweet.read", "users.read", "https://graph.microsoft.com/offline.access"],
      state: { val: { access_token: "secret-token" } },
    },
    ca_unrecorded: {},
  };
  const reads = (id: string) => f.calls.filter((call) => new URL(call.url).pathname.endsWith(`/${id}`)).length;
  f.deps.composioFetch = (async (input) => {
    f.calls.push({ url: String(input) });
    const body = bodies[new URL(String(input)).pathname.split("/").at(-1)!];
    return body ? Response.json(body) : new Response("missing", { status: 404 });
  }) as typeof fetch;
  const [r, same] = await Promise.all([f.invoke("/v1/composio/connections"), f.invoke("/v1/composio/connections")]);
  assert.equal(r.status, 200);
  assert.deepEqual(
    r.data.items.map((item: { id: string; missingScopes: string[] }) => [item.id, item.missingScopes]),
    [
      ["ca_old", ["dm.read"]],
      ["ca_new", []],
      ["ca_unrecorded", []],
      ["ca_unreadable", []],
    ],
  );
  assert.deepEqual(same.data, r.data);
  assert.doesNotMatch(r.text, /secret-token|s3|private-key/);
  const failed = reads("ac_gone");
  const again = await f.invoke("/v1/composio/connections");
  assert.deepEqual(again.data, r.data);
  assert.deepEqual(["ac_x", "ca_old", "ca_unrecorded", "ca_new", "ca_unreadable"].map(reads), [1, 1, 1, 0, 0]);
  assert.equal(reads("ac_gone"), failed + 1);
});

test("people can disconnect only their own connections, and an agent's disconnect waits on a sign-off card", async () => {
  const f = fixture();
  await f.own();
  const mine = {
    id: "ca_mine",
    user_id: composioUserId(orgId(), "alice"),
    status: "EXPIRED",
    toolkit: { slug: "twitter" },
  };
  f.deps.slackAccounts = testMap();
  const link = { principalId: "alice", memberId: "alice", userId: "U1", teamId: "T1", user: "A", workspace: "W" };
  await f.deps.slackAccounts.put("alice", { ...link, accountId: "ca_mine" });
  f.replies.push(mine, {});
  const r = await f.invoke("/v1/composio/disconnect", { accountId: "ca_mine" });
  assert.deepEqual([r.status, r.data], [200, { disconnected: "ca_mine", toolkit: "twitter" }]);
  assert.equal(await f.deps.slackAccounts.get("alice"), null);
  assert.deepEqual(
    f.calls.map((call) => [call.init?.method, new URL(call.url).pathname]),
    [
      ["GET", "/api/v3.1/connected_accounts/ca_mine"],
      ["DELETE", "/api/v3.1/connected_accounts/ca_mine"],
    ],
  );
  assert.deepEqual(
    f.audits.filter((e) => e.action === "composio.disconnected").map((e) => e.resource),
    ["twitter/ca_mine"],
  );

  f.replies.push(mine);
  const card = await f.invoke("/v1/composio/disconnect", { accountId: "ca_mine" }, null, privateCap);
  assert.deepEqual([card.status, card.data.error], [202, "approval_required"]);
  assert.equal(f.calls.at(-1)?.init?.method, "GET");
  f.replies.push(mine, {});
  const approved = f.signOff.approve(
    { actorId: "alice", sessionId: privateCap.sessionId!, runId: privateCap.runId! },
    { method: "POST", path: "/v1/composio/disconnect", body: { accountId: "ca_mine" } },
  );
  assert.equal(
    (await f.invoke("/v1/composio/disconnect", { accountId: "ca_mine" }, null, privateCap, false, approved)).status,
    200,
  );

  for (const account of [
    { ...mine, user_id: composioUserId(orgId(), "bob") },
    { ...mine, id: "ca_other" },
    { ...mine, toolkit: { slug: "composio" } },
  ]) {
    const g = fixture();
    await g.own();
    g.replies.push(account);
    assert.equal((await g.invoke("/v1/composio/disconnect", { accountId: "ca_mine" })).status, 403);
    assert.ok(g.calls.every((call) => call.init?.method === "GET"));
  }

  const g = fixture();
  await g.own();
  g.replies.push(new Response("gone", { status: 404 }));
  assert.equal((await g.invoke("/v1/composio/disconnect", { accountId: "ca_mine" })).status, 404);
});

test("disconnecting refuses tokens without a person's authority, impersonation and malformed accounts before provider calls", async () => {
  for (const [body, actor, capability, impersonating, status] of [
    [{ accountId: "ca_mine" }, null, { ...privateCap, personAuthority: false }, false, 403],
    [{ accountId: "ca_mine" }, "alice", undefined, true, 403],
    [{ accountId: "../ca_mine" }, "alice", undefined, false, 400],
    [{ accountId: "ca_mine" }, null, undefined, false, 401],
  ] as const) {
    const f = fixture();
    await f.own();
    assert.equal((await f.invoke("/v1/composio/disconnect", body, actor, capability, impersonating)).status, status);
    assert.equal(f.calls.length, 0);
  }
});

test("connections require credential access and fail visibly on upstream errors", async () => {
  const f = fixture();
  assert.equal((await f.invoke("/v1/composio/connections", undefined, null)).status, 401);
  assert.equal((await f.invoke("/v1/composio/connections")).status, 403);
  await f.own();
  f.replies.push(new Error("private-key"));
  const r = await f.invoke("/v1/composio/connections");
  assert.equal(r.status, 502);
  assert.doesNotMatch(r.text, /private-key/);
});

test("Slack connection links verified workspace identity to the web owner and persists status", async () => {
  const f = fixture();
  await f.own();
  const { createPrincipalLinkService } = await import("../src/identity/principal-links.ts");
  const { installPrincipalLinks, canonicalPerson } = await import("../src/directory/person.ts");
  f.deps.principalLinks = createPrincipalLinkService(testUserStore(), testAdvisoryLock());
  installPrincipalLinks(f.deps.principalLinks);
  f.deps.slackAccounts = testMap();
  f.deps.signingSecret = "qa-slack-link-secret";
  f.deps.directory = createPostgresDirectoryStore(testDatabaseUrl());
  await f.deps.directory.replace([
    { principalId: "work@example.test", slackId: "U123", displayName: "Alice", type: "internal" },
  ]);
  f.deps.slackEnvBotToken = "bot-test";
  f.deps.slackEnvTenant = tenant.id;
  f.deps.slackWebClient = () => ({ apiCall: async () => ({ ok: true, team_id: "T123" }) });
  const wakes: unknown[] = [];
  f.deps.connectionWake = (connection) => wakes.push(connection);
  try {
    f.link();
    const started = await f.invoke("/v1/composio/slack/authorize", { returnTo: "/settings", state: STATE });
    assert.equal(started.status, 200);
    const callback = JSON.parse(String(f.calls[1]!.init?.body)).callback_url;
    assert.equal(callback, `https://qm.example/settings?slackReturn=${STATE}`);
    const account = {
      id: "ca_test",
      user_id: composioUserId(orgId(), "alice"),
      toolkit: { slug: "slack" },
      status: "ACTIVE",
    };
    f.replies.push(account, { data: { ok: true, user_id: "U123", team_id: "T123", user: "alice", team: "Acme" } });
    f.replies.push({ items: [] });
    const linked = await f.invoke("/v1/composio/slack/complete", { ticket: started.data.ticket });
    assert.equal(linked.status, 200);
    assert.equal(canonicalPerson("work@example.test"), "alice");
    assert.equal((await f.deps.slackAccounts.get("alice"))?.accountId, "ca_test");
    assert.deepEqual(wakes, [{ principal: "alice", connector: "slack", linkId: "composio:ca_test", sessionId: null }]);
    f.replies.push(account);
    assert.equal((await f.invoke("/v1/composio/slack")).data.connected, true);
    f.replies.push({ ...account, status: "REVOKED" });
    assert.equal((await f.invoke("/v1/composio/slack")).data.connected, false);
    f.replies.push(account, { data: { ok: true, user_id: "U123", team_id: "T123", user: "alice", team: "Acme" } });
    assert.equal((await f.invoke("/v1/composio/slack/complete", { ticket: started.data.ticket })).status, 200);
    assert.equal(wakes.length, 1);
  } finally {
    installPrincipalLinks(null);
  }
});

test("Slack status tells an agent caller the workspace install is missing", async () => {
  const f = fixture();
  const agent = { actorId: "alice", scopeId: personalScope("alice"), ownerConnections: true } as CapabilityClaims;
  const status = await f.invoke("/v1/composio/slack", undefined, null, agent);
  assert.deepEqual(
    [status.status, status.data],
    [200, { connected: false, workspaceInstalled: false, nativeOAuth: false, linkAvailable: false }],
  );
  assert.equal(f.calls.length, 0);
});

test("Slack status reports linking unavailable instead of failing when no app-connection key exists", async () => {
  const f = fixture();
  f.deps.slackEnvBotToken = "xoxb-installed";
  f.deps.slackEnvTenant = tenant.id;
  for (const capability of [undefined, { actorId: "alice", scopeId: personalScope("alice"), ownerConnections: true }]) {
    const status = await f.invoke("/v1/composio/slack", undefined, "alice", capability as CapabilityClaims | undefined);
    assert.deepEqual(
      [status.status, status.data],
      [200, { connected: false, workspaceInstalled: true, nativeOAuth: false, linkAvailable: false }],
    );
  }
});

test("Slack link rejects changed browser accounts, wrong owner, bots, other workspaces and inactive connections", async () => {
  const { createPrincipalLinkService } = await import("../src/identity/principal-links.ts");
  const { mintSignedPayload } = await import("../src/auth/signed-token.ts");
  for (const scenario of [
    "expired",
    "other-browser",
    "wrong-owner",
    "bot",
    "wrong-workspace",
    "pending",
    "existing-connectors",
    "existing-key",
    "different-project",
  ]) {
    const f = fixture();
    await f.own();
    await f.own("bob");
    f.deps.signingSecret = "slack-test";
    f.deps.principalLinks = createPrincipalLinkService(testUserStore(), testAdvisoryLock());
    f.deps.slackAccounts = testMap();
    f.deps.directory = createPostgresDirectoryStore(testDatabaseUrl());
    await f.deps.directory.replace([
      { principalId: "work@example.test", slackId: "U123", displayName: "Alice", type: "internal" },
    ]);
    f.deps.slackEnvBotToken = "bot-test";
    f.deps.slackEnvTenant = tenant.id;
    f.deps.slackWebClient = () => ({ apiCall: async () => ({ ok: true, team_id: "T123" }) });
    const ticket = await mintSignedPayload(
      {
        purpose: "slack-account-link",
        principal: "alice",
        org: orgId(),
        accountId: "ca_test",
        exp: Date.now() + (scenario === "expired" ? -1000 : 60000),
      },
      "slack-test",
    );
    f.replies.push(
      {
        id: "ca_test",
        user_id: composioUserId(orgId(), scenario === "wrong-owner" ? "bob" : "alice"),
        toolkit: { slug: "slack" },
        status: scenario === "pending" ? "INITIATED" : "ACTIVE",
      },
      {
        data: {
          ok: true,
          user_id: "U123",
          team_id: scenario === "wrong-workspace" ? "T999" : "T123",
          ...(scenario === "bot" ? { bot_id: "B123" } : {}),
        },
      },
    );
    if (scenario === "existing-key") await f.own("work@example.test");
    if (scenario === "different-project") await f.shared();
    f.replies.push({ items: scenario === "existing-connectors" ? [{ id: "ca_existing" }] : [] });
    if (scenario === "different-project") f.replies.push({ items: [{ id: "ca_company_existing" }] });
    const result = await f.invoke(
      "/v1/composio/slack/complete",
      { ticket },
      scenario === "other-browser" ? "bob" : "alice",
    );
    assert.ok(result.status >= 400, `${scenario}: ${result.status}`);
    assert.equal((await f.deps.principalLinks.list()).length, 0);
    assert.equal((await f.deps.slackAccounts.all()).length, 0);
  }
});

const privateCap: CapabilityClaims = {
  runId: "test-run",
  sessionId: "test-session",
  threadRef: "cron:test-cron:fire:test-fire",
  runAttempt: 1,
  runLeaseToken: "test-lease",
  actorId: "alice",
  scopeId: personalScope("alice"),
  ownerConnections: true,
  internalAudience: true,
  personAuthority: true,
  exp: Date.now() + 60_000,
};
const execution = {
  tool: "GMAIL_FETCH_EMAILS",
  accountId: "ca_alice",
  version: "20260901_00",
  arguments: { max_results: 1 },
};
const aliceAccount = {
  id: "ca_alice",
  user_id: composioUserId(orgId(), "alice"),
  status: "ACTIVE",
  toolkit: { slug: "gmail" },
};
const gmailTool = { slug: execution.tool, version: execution.version, toolkit: { slug: "gmail" } };

test("backend execution binds user and account, pins tool version, and withholds raw response metadata", async () => {
  const f = fixture();
  await f.shared();
  f.replies.push(aliceAccount, gmailTool, {
    data: { emails: [] },
    successful: true,
    session_info: { secret: "hidden" },
  });
  const result = await f.invoke("/v1/composio/execute", execution, null, privateCap);
  assert.equal(result.status, 200);
  assert.deepEqual(result.data, { data: { emails: [] }, successful: true, error: null });
  assert.deepEqual(JSON.parse(f.calls[2]!.init!.body as string), {
    user_id: composioUserId(orgId(), "alice"),
    connected_account_id: "ca_alice",
    version: execution.version,
    arguments: execution.arguments,
  });
  assert.doesNotMatch(result.text, /company-key|hidden/);
});

test("execution rejects other owners, inactive accounts, disabled accounts, and mismatched toolkits", async () => {
  for (const account of [
    { ...aliceAccount, user_id: composioUserId(orgId(), "bob") },
    { ...aliceAccount, id: "ca_bob" },
    { ...aliceAccount, status: "EXPIRED" },
    { ...aliceAccount, is_disabled: true },
    { ...aliceAccount, toolkit: { slug: "github" } },
  ]) {
    const f = fixture();
    await f.own();
    f.replies.push(account, gmailTool);
    assert.equal((await f.invoke("/v1/composio/execute", execution, null, privateCap)).status, 403);
    assert.ok(f.calls.every((call) => call.init?.method !== "POST"));
  }
});

test("agent cannot override identity, credentials, proxy parameters or use meta tools", async () => {
  for (const patch of [
    { user_id: "bob" },
    { custom_auth_params: {} },
    { tool: "COMPOSIO_MULTI_EXECUTE_TOOL" },
    { tool: "../proxy" },
    { version: "latest" },
  ]) {
    const f = fixture();
    await f.own();
    assert.equal((await f.invoke("/v1/composio/execute", { ...execution, ...patch }, null, privateCap)).status, 400);
    assert.equal(f.calls.length, 0);
  }
});

test("capabilities without owner authorization, deployments and closed shared scopes fail before provider calls", async () => {
  for (const cap of [
    { ...privateCap, ownerConnections: undefined },
    { ...privateCap, deployment: "app" },
    { ...privateCap, botActor: true },
    { ...privateCap, scopeId: "channel:general" },
  ]) {
    const f = fixture();
    await f.own();
    assert.equal((await f.invoke("/v1/composio/connections", undefined, null, cap)).status, 403);
    assert.equal(f.calls.length, 0);
  }
});

test("a personal token without a person's authority may execute but cannot initiate consent", async () => {
  const f = fixture();
  await f.own();
  const cap = { ...privateCap, personAuthority: false };
  assert.equal((await f.invoke("/v1/composio/authorize", { toolkit: "gmail" }, null, cap)).status, 403);
  f.replies.push(aliceAccount, gmailTool, { successful: true, data: {} });
  assert.equal((await f.invoke("/v1/composio/execute", execution, null, cap)).status, 200);
});

test("cron discovery accepts a current capability with distinct thread and session identifiers", async () => {
  const f = fixture();
  await f.own();
  f.replies.push({ items: [{ slug: "googlecalendar", name: "Google Calendar" }] });
  const cap = { ...privateCap, personAuthority: false };
  const result = await f.invoke("/v1/composio/toolkits", undefined, null, cap);
  assert.equal(result.status, 200);
  assert.equal(result.data.items[0].id, "googlecalendar");
  assert.equal(f.calls.length, 1);
});

test("unknown tools and connections are caller errors answered without reporting a failure", async (t) => {
  const logged: string[] = [];
  t.mock.method(console, "error", (...args: unknown[]) => logged.push(args.join(" ")));
  const notFound = () => new Response("{}", { status: 404 });
  const f = fixture();
  await f.own();
  f.replies.push(aliceAccount, notFound(), notFound(), gmailTool);
  const tool = await f.invoke("/v1/composio/execute", { ...execution, tool: "GMAIL_AUTH_TEST" }, null, privateCap);
  const account = await f.invoke("/v1/composio/execute", execution, null, privateCap);
  assert.deepEqual(
    [tool.status, tool.data.error, account.status, account.data.error],
    [404, "tool_not_found", 403, "connection_not_authorized"],
  );
  assert.equal(logged.length, 0, logged.join("\n"));
});

test("execution never retries a provider failure", async () => {
  const f = fixture();
  await f.own();
  f.replies.push(aliceAccount, gmailTool, new Error("uncertain write"));
  assert.equal((await f.invoke("/v1/composio/execute", execution, null, privateCap)).status, 502);
  assert.equal(f.calls.length, 3);
});

test("execution failures tell the agent whether the tool timed out", async () => {
  const f = fixture();
  await f.own();
  const timeout = new Error("The operation was aborted due to timeout");
  timeout.name = "TimeoutError";
  f.replies.push(aliceAccount, gmailTool, timeout);
  const result = await f.invoke("/v1/composio/execute", execution, null, privateCap);
  assert.equal(result.status, 502);
  assert.equal(result.data.cause, "timeout");
  assert.match(result.data.message, /smaller pages/);
});

test("oversized provider responses are reported with their status", async () => {
  const f = fixture();
  await f.own();
  f.replies.push(aliceAccount, gmailTool, new Response("payload too large", { status: 413 }));
  const result = await f.invoke("/v1/composio/execute", execution, null, privateCap);
  assert.equal(result.status, 502);
  assert.equal(result.data.cause, "provider_error");
  assert.equal(result.data.providerStatus, 413);
  assert.match(result.data.message, /smaller pages/);
});

test("callback completion is browser-only and preserves the durable return URL", async () => {
  const f = fixture();
  await f.own();
  assert.equal((await f.invoke("/v1/composio/callback?session_uri=opaque", undefined, null, privateCap)).status, 403);
  const url = RETURN_URL;
  f.link();
  const body = { toolkit: "gmail", returnTo: "/s/chat", state: STATE, callbackUrl: "https://evil.example/" };
  const started = await f.invoke("/v1/composio/authorize", body);
  assert.deepEqual([started.status, started.headers["Cache-Control"]], [200, "no-store"]);
  f.replies.push({ connected_account_id: "ca_test", toolkit_slug: "gmail" });
  const verified = await f.invoke("/v1/composio/callback?session_uri=opaque&user_id=bob");
  assert.deepEqual([verified.status, verified.location], [303, url]);
  assert.deepEqual(JSON.parse(f.calls[2]!.init!.body as string), {
    session_uri: "opaque",
    user_id: composioUserId(orgId(), "alice"),
  });
  assert.equal((await f.deps.composioReturns!.entries()).length, 0);
  assert.deepEqual(
    f.audits.filter((e) => e.action.startsWith("composio.conn")).map((e) => [e.action, e.resource]),
    [["composio.connected", "gmail"]],
  );
});

test("connects without a return page are still audited on completion, and failed completions too", async () => {
  const f = fixture();
  await f.own();
  f.link();
  assert.equal((await f.invoke("/v1/composio/authorize", { toolkit: "outlook" })).status, 200);
  f.replies.push({ connected_account_id: "ca_test" });
  assert.equal((await f.invoke("/v1/composio/callback?session_uri=opaque")).location, SETTINGS);
  f.replies.push(new Response("bad", { status: 400 }));
  assert.equal((await f.invoke("/v1/composio/callback?session_uri=opaque")).status, 400);
  assert.equal((await f.invoke("/v1/composio/callback")).status, 400);
  assert.deepEqual(
    f.audits.filter((e) => e.action.startsWith("composio.conn")).map((e) => [e.action, e.resource]),
    [
      ["composio.connected", "outlook"],
      ["composio.connect_failed", "unknown"],
      ["composio.connect_failed", "unknown"],
    ],
  );
});

test("a token whose run has ended keeps its connection access", async () => {
  const f = fixture();
  await f.own();
  f.deps.runs = { get: async () => ({ status: "done" }) } as unknown as ServerDeps["runs"];
  f.replies.push({ items: [] });
  assert.equal((await f.invoke("/v1/composio/connections", undefined, null, privateCap)).status, 200);
});

test("shared org connections recheck grants for every audience member", async () => {
  const f = fixture();
  await f.shared(false);
  const org = scopeId("org", orgId());
  await f.deps.acl!.grant(tenant, {
    ownerScopeId: org,
    ref: "service-cred:composio",
    granteeScopeId: personalScope("alice"),
    permission: "read",
    grantedBy: "admin",
  });
  const cap = {
    ...privateCap,
    scopeId: "channel:C1",
    personAuthority: false,
    keychainMembers: [
      { id: "alice", type: "internal" as const },
      { id: "bob", type: "internal" as const },
    ],
  };
  assert.equal((await f.invoke("/v1/composio/connections", undefined, null, cap)).status, 403);
  assert.equal(f.calls.length, 0);
  await f.shared();
  f.replies.push({ items: [] });
  assert.equal((await f.invoke("/v1/composio/connections", undefined, null, cap)).status, 200);
});

test("the callback redirects only within the web origin and never caches", async () => {
  const f = fixture();
  await f.own();
  const key = `${composioUserId(orgId(), "alice")}:ca_test`;
  for (const [url, status, location] of [
    ["https://qm.example//evil.example/path", 303, "https://qm.example//evil.example/path"],
    ["https://evil.example/path", 400, undefined],
  ] as const) {
    await f.deps.composioReturns!.put(key, { url, toolkit: "gmail", expiresAt: Date.now() + 60_000 });
    f.replies.push({ connected_account_id: "ca_test" });
    const result = await f.invoke("/v1/composio/callback?session_uri=opaque");
    assert.deepEqual([result.status, result.location], [status, location]);
    assert.deepEqual(result.headers, { "cache-control": "no-store", "referrer-policy": "no-referrer" });
  }
  assert.equal(
    (await f.invoke("/v1/composio/callback?session_uri=opaque", undefined, "alice", undefined, true)).status,
    403,
  );
});

test("expired callback returns are discarded after successful browser verification", async () => {
  const f = fixture();
  await f.own();
  const key = `${composioUserId(orgId(), "alice")}:ca_test`;
  await f.deps.composioReturns!.put(key, {
    url: "https://qm.example/old",
    toolkit: "gmail",
    expiresAt: Date.now() - 1,
  });
  f.replies.push({ connected_account_id: "ca_test" });
  assert.equal((await f.invoke("/v1/composio/callback?session_uri=opaque")).location, SETTINGS);
  assert.equal(await f.deps.composioReturns!.get(key), null);
});

test("linked aliases can execute their existing accounts until the identity link is removed", async () => {
  const { createPrincipalLinkService } = await import("../src/identity/principal-links.ts");
  const { installPrincipalLinks } = await import("../src/directory/person.ts");
  const f = fixture();
  await f.shared();
  const links = createPrincipalLinkService(testUserStore(), testAdvisoryLock());
  installPrincipalLinks(links);
  const aliasId = "oidc:alice";
  const aliasUserId = composioUserId(orgId(), aliasId);
  const account = { ...aliceAccount, user_id: aliasUserId };
  try {
    await links.link({ principalId: aliasId, canonicalId: "alice", evidence: "test", linkedBy: "admin" });
    for (const actorId of ["alice", aliasId]) {
      f.replies.push(account, gmailTool, { successful: true, data: { emails: [] } });
      const cap = { ...privateCap, actorId, scopeId: scopeId("personal", actorId) };
      assert.equal((await f.invoke("/v1/composio/execute", execution, null, cap)).status, 200);
      assert.deepEqual(JSON.parse(String(f.calls.at(-1)!.init?.body)), {
        user_id: aliasUserId,
        connected_account_id: account.id,
        version: execution.version,
        arguments: execution.arguments,
      });
    }
    await links.unlink(aliasId);
    const before = f.calls.length;
    f.replies.push(account, gmailTool);
    const revoked = await f.invoke("/v1/composio/execute", execution, null, privateCap);
    assert.equal(revoked.status, 403);
    assert.equal(revoked.data.error, "connection_not_authorized");
    assert.equal(f.calls.length, before + 2);
    assert.ok(f.calls.slice(before).every((call) => call.init?.method === "GET"));
  } finally {
    installPrincipalLinks(null);
  }
});

test("linked account discovery and Slack status preserve historical aliases without exposing other owners", async () => {
  const { createPrincipalLinkService } = await import("../src/identity/principal-links.ts");
  const { installPrincipalLinks } = await import("../src/directory/person.ts");
  const f = fixture();
  await f.shared();
  const links = createPrincipalLinkService(testUserStore(), testAdvisoryLock());
  f.deps.principalLinks = links;
  f.deps.slackAccounts = testMap();
  installPrincipalLinks(links);
  const aliasId = "oidc:alice";
  const canonicalUserId = composioUserId(orgId(), "alice");
  const aliasUserId = composioUserId(orgId(), aliasId);
  const account = { id: "ca_legacy", user_id: aliasUserId, status: "ACTIVE", toolkit: { slug: "slack" } };
  await f.deps.slackAccounts.put(aliasId, {
    principalId: aliasId,
    memberId: "alice",
    accountId: account.id,
    userId: "U123",
    teamId: "T123",
    user: "Alice",
    workspace: "Example",
  });
  try {
    await links.link({ principalId: aliasId, canonicalId: "alice", evidence: "test", linkedBy: "admin" });
    f.replies.push({
      items: [
        account,
        { ...account, id: "ca_current", user_id: canonicalUserId },
        { ...account, id: "ca_other", user_id: composioUserId(orgId(), "bob") },
        { ...account, id: "ca_other_org", user_id: composioUserId("other-org", aliasId) },
      ],
      next_cursor: "next",
    });
    const listed = await f.invoke("/v1/composio/connections?cursor=page");
    assert.equal(listed.status, 200);
    assert.deepEqual(listed.data.items, [
      { id: "ca_legacy", toolkit: "slack", userId: composioUserId(orgId(), aliasId), missingScopes: [] },
      { id: "ca_current", toolkit: "slack", userId: composioUserId(orgId(), "alice"), missingScopes: [] },
    ]);
    assert.equal(listed.data.nextCursor, "next");
    const query = new URL(f.calls.at(-1)!.url).searchParams;
    assert.equal(query.get("user_ids"), [canonicalUserId, aliasUserId].join(","));
    assert.equal(query.get("cursor"), "page");
    f.replies.push(account);
    assert.equal((await f.invoke("/v1/composio/slack")).data.connected, true);
    await links.unlink(aliasId);
    f.replies.push({ items: [account] });
    assert.deepEqual((await f.invoke("/v1/composio/connections")).data.items, []);
    const before = f.calls.length;
    assert.equal((await f.invoke("/v1/composio/slack")).data.connected, false);
    assert.equal(f.calls.length, before);
  } finally {
    installPrincipalLinks(null);
  }
});

test("unlinking an account owner during tool lookup prevents provider execution", async () => {
  const { createPrincipalLinkService } = await import("../src/identity/principal-links.ts");
  const { installPrincipalLinks } = await import("../src/directory/person.ts");
  const f = fixture();
  await f.shared();
  const links = createPrincipalLinkService(testUserStore(), testAdvisoryLock());
  installPrincipalLinks(links);
  const aliasId = "oidc:alice";
  try {
    await links.link({ principalId: aliasId, canonicalId: "alice", evidence: "test", linkedBy: "admin" });
    const original = f.deps.composioFetch!;
    f.deps.composioFetch = async (...args) => {
      const response = await original(...args);
      if (String(args[0]).includes(`/tools/${execution.tool}?`)) await links.unlink(aliasId);
      return response;
    };
    f.replies.push({ ...aliceAccount, user_id: composioUserId(orgId(), aliasId) }, gmailTool);
    const result = await f.invoke("/v1/composio/execute", execution, null, privateCap);
    assert.equal(result.status, 403);
    assert.equal(result.data.error, "connection_not_authorized");
    assert.equal(f.calls.length, 2);
    assert.ok(f.calls.every((call) => call.init?.method === "GET"));
  } finally {
    installPrincipalLinks(null);
  }
});

test("consent and browser verification use the canonical identity when signed in through an alias", async () => {
  const { createPrincipalLinkService } = await import("../src/identity/principal-links.ts");
  const { installPrincipalLinks } = await import("../src/directory/person.ts");
  const f = fixture();
  await f.shared();
  const links = createPrincipalLinkService(testUserStore(), testAdvisoryLock());
  installPrincipalLinks(links);
  const aliasId = "oidc:alice";
  const userId = composioUserId(orgId(), "alice");
  const callbackUrl = RETURN_URL;
  try {
    await links.link({ principalId: aliasId, canonicalId: "alice", evidence: "test", linkedBy: "admin" });
    f.link("ca_linked", "https://connect.composio.dev/link/lk_linked");
    const started = await f.invoke(
      "/v1/composio/authorize",
      { toolkit: "gmail", returnTo: "/s/chat", state: STATE },
      aliasId,
    );
    assert.equal(started.status, 200);
    assert.equal(JSON.parse(String(f.calls[0]!.init?.body)).user_id, userId);
    assert.equal((await f.deps.composioReturns!.get(`${userId}:ca_linked`))?.url, callbackUrl);
    f.replies.push({ connected_account_id: "ca_linked", toolkit_slug: "gmail" });
    const result = await f.invoke("/v1/composio/callback?session_uri=opaque", undefined, aliasId);
    assert.deepEqual([result.status, result.location], [303, callbackUrl]);
    assert.deepEqual(JSON.parse(String(f.calls.at(-1)!.init?.body)), { session_uri: "opaque", user_id: userId });
    assert.equal((await f.deps.composioReturns!.entries()).length, 0);
  } finally {
    installPrincipalLinks(null);
  }
});

test("linked identities retain provider accounts and Slack status until unlinked", async () => {
  const { createPrincipalLinkService } = await import("../src/identity/principal-links.ts");
  const { installPrincipalLinks } = await import("../src/directory/person.ts");
  const f = fixture();
  await f.shared();
  f.deps.principalLinks = createPrincipalLinkService(testUserStore(), testAdvisoryLock());
  f.deps.slackAccounts = testMap();
  installPrincipalLinks(f.deps.principalLinks);
  const canonical = composioUserId(orgId(), "alice");
  const alias = composioUserId(orgId(), "oidc:alice");
  const account = { id: "ca_old", user_id: alias, status: "ACTIVE", toolkit: { slug: "slack" } };
  await f.deps.slackAccounts.put("oidc:alice", {
    principalId: "oidc:alice",
    memberId: "alice",
    accountId: "ca_old",
    userId: "U123",
    teamId: "T123",
    user: "Alice",
    workspace: "Example",
  });
  try {
    await f.deps.principalLinks.link({
      principalId: "oidc:alice",
      canonicalId: "alice",
      evidence: "test",
      linkedBy: "admin",
    });
    const identity = { userId: canonical, userIds: [canonical, alias] };
    assert.deepEqual((await f.invoke("/v1/composio/identity")).data, identity);
    assert.deepEqual(
      (await f.invoke("/v1/composio/identity", undefined, null, { ...privateCap, actorId: "oidc:alice" })).data,
      identity,
    );
    f.replies.push({
      items: [
        account,
        { ...account, id: "ca_new", user_id: canonical },
        { ...account, user_id: composioUserId(orgId(), "bob") },
        { ...account, user_id: composioUserId("other-org", "oidc:alice") },
      ],
      next_cursor: "next",
    });
    const listed = await f.invoke("/v1/composio/connections?cursor=page");
    assert.deepEqual(listed.data, {
      items: [
        { id: "ca_old", toolkit: "slack", userId: alias, missingScopes: [] },
        { id: "ca_new", toolkit: "slack", userId: canonical, missingScopes: [] },
      ],
      nextCursor: "next",
    });
    assert.equal(new URL(f.calls[0]!.url).searchParams.get("user_ids"), [canonical, alias].join(","));
    assert.equal(new URL(f.calls[0]!.url).searchParams.get("cursor"), "page");
    await f.deps.slackAccounts.put("alice", {
      ...(await f.deps.slackAccounts.get("oidc:alice"))!,
      principalId: "alice",
      accountId: "ca_expired",
    });
    f.replies.push({ ...account, id: "ca_expired", user_id: canonical, status: "EXPIRED" }, account);
    assert.equal((await f.invoke("/v1/composio/slack")).data.connected, true);
    await f.deps.slackAccounts.delete("alice");
    f.link();
    assert.equal((await f.invoke("/v1/composio/authorize", { toolkit: "gmail" }, "oidc:alice")).status, 200);
    assert.equal(JSON.parse(String(f.calls[3]!.init?.body)).user_id, canonical);
    await f.deps.principalLinks.unlink("oidc:alice");
    f.replies.push({ items: [account], next_cursor: null });
    assert.deepEqual((await f.invoke("/v1/composio/connections")).data.items, []);
    assert.equal((await f.invoke("/v1/composio/slack")).data.connected, false);
  } finally {
    installPrincipalLinks(null);
  }
});

test("authorization failures keep a redacted upstream cause for operators", async (t) => {
  const f = fixture();
  await f.own();
  const logged: string[] = [];
  t.mock.method(console, "error", (...args: unknown[]) => logged.push(args.map(String).join(" ")));
  f.replies.push(
    new Response(JSON.stringify({ error: "toolkit not enabled", echoed: "private-key", api_key: "sk-other" }), {
      status: 400,
      headers: { "x-request-id": "req_123" },
    }),
  );
  const r = await f.invoke("/v1/composio/authorize", { toolkit: "gmail" });
  assert.equal(r.status, 502);
  assert.equal(r.data.error, "composio_authorization_failed");
  assert.doesNotMatch(r.text, /toolkit not enabled|private-key|req_123/);
  const report = logged.find((line) => line.includes("composio: authorize"));
  assert.ok(report, "authorization failure is reported");
  assert.match(report, /toolkit=gmail/);
  assert.match(report, /http 400/);
  assert.match(report, /toolkit not enabled/);
  assert.match(report, /req_123/);
  assert.doesNotMatch(report, /private-key|sk-other/);
});

async function slackReplyFixture() {
  const f = fixture();
  await f.own();
  f.app.getSessionForViewer = async (id, viewer) =>
    id === "session" && viewer.actorId === "alice" ? { session: { threadRef: "ch:C123:123.456" } } : null;
  f.deps.slackAccounts = testMap();
  await f.deps.slackAccounts.put("alice", {
    principalId: "alice",
    memberId: "alice",
    accountId: "ca_alice",
    userId: "U123",
    teamId: "T123",
    user: "Alice",
    workspace: "Test",
  });
  const account = {
    id: "ca_alice",
    user_id: composioUserId(orgId(), "alice"),
    toolkit: { slug: "slack" },
    status: "ACTIVE",
  };
  const identity = { data: { ok: true, user_id: "U123", team_id: "T123" } };
  const message = { sessionId: "session", text: "Hello", clientMessageId: "01234567-0123-4123-8123-012345678901" };
  return { ...f, account, identity, message };
}

test("Slack replies use only the viewer's verified user connection and server-side thread destination", async () => {
  const f = await slackReplyFixture();
  f.replies.push(f.account, f.identity, { data: { ok: true } }, { data: { ok: true, ts: "123.789" } });
  const result = await f.invoke("/v1/composio/slack/reply", {
    ...f.message,
    channel: "CATTACK",
    accountId: "ca_other",
  });
  assert.equal(result.status, 200);
  assert.equal(result.data.sent, true);
  const receipts = await f.deps.deliveries!.pending("web");
  assert.equal(receipts.length, 1);
  assert.equal(receipts[0]!.text, "Hello");
  assert.deepEqual(receipts[0]!.destination.webTranscript, {
    kind: "slack_reply",
    sessionId: "session",
    ts: "123.789",
    name: "Alice",
    speakerId: "alice",
  });
  const request = JSON.parse(String(f.calls.at(-1)!.init!.body));
  assert.equal(request.connected_account_id, "ca_alice");
  assert.equal(request.endpoint, "https://slack.com/api/chat.postMessage");
  assert.deepEqual(request.body, {
    channel: "C123",
    thread_ts: "123.456",
    text: "Hello",
    client_msg_id: f.message.clientMessageId,
    as_user: true,
    unfurl_links: false,
    unfurl_media: false,
  });
});

test("Slack reply status verifies personal access without posting or checking the conversation", async () => {
  const f = await slackReplyFixture();
  f.replies.push(f.account, f.identity);
  assert.equal((await f.invoke("/v1/composio/slack/reply-status", f.message)).data.connected, true);
  assert.equal(f.calls.length, 2);
  assert.doesNotMatch(f.calls.map((c) => String(c.init?.body)).join("\n"), /conversations\.info|chat\.postMessage/);
});

test("Slack replies cannot target hidden sessions or accept blank messages", async () => {
  const f = await slackReplyFixture();
  assert.equal((await f.invoke("/v1/composio/slack/reply", { ...f.message, sessionId: "hidden" })).status, 404);
  assert.equal((await f.invoke("/v1/composio/slack/reply", { ...f.message, text: " " })).status, 400);
  assert.equal((await f.invoke("/v1/composio/slack/reply", f.message, null)).status, 403);
  assert.equal(f.calls.length, 0);
});

test("Slack replies require a linked user account and never fall back to the bot token", async () => {
  const f = await slackReplyFixture();
  await f.deps.slackAccounts!.delete("alice");
  f.deps.slackEnvBotToken = "must-not-use";
  f.deps.slackEnvTenant = tenant.id;
  assert.equal((await f.invoke("/v1/composio/slack/reply-status", f.message)).data.connected, false);
  assert.equal((await f.invoke("/v1/composio/slack/reply", f.message)).status, 409);
  assert.equal(f.calls.length, 0);
});

test("Slack replies treat a link whose Composio account is gone as unlinked", async () => {
  const f = await slackReplyFixture();
  const gone = () => new Response(JSON.stringify({ error: "not found" }), { status: 404 });
  f.replies.push(gone(), gone());
  const status = await f.invoke("/v1/composio/slack/reply-status", f.message);
  assert.equal(status.status, 200);
  assert.equal(status.data.error, "slack_link_required");
  const reply = await f.invoke("/v1/composio/slack/reply", f.message);
  assert.equal(reply.status, 409);
  assert.equal(reply.data.error, "slack_link_required");
});

for (const [label, accountPatch, identityPatch] of [
  ["another owner", { user_id: "other" }, {}],
  ["revoked connection", { status: "REVOKED" }, {}],
  ["bot token", {}, { bot_id: "B123" }],
  ["another user", {}, { user_id: "UOTHER" }],
  ["another workspace", {}, { team_id: "TOTHER" }],
] as const)
  test(`Slack replies reject ${label}`, async () => {
    const f = await slackReplyFixture();
    f.replies.push({ ...f.account, ...accountPatch }, { data: { ...f.identity.data, ...identityPatch } });
    assert.equal((await f.invoke("/v1/composio/slack/reply", f.message)).status, 409);
    assert.ok(f.calls.length <= 2);
  });

test("Slack replies preserve an uncertain send result without retrying", async () => {
  const f = await slackReplyFixture();
  f.replies.push(f.account, f.identity, { data: { ok: true } }, new Error("timeout"));
  const result = await f.invoke("/v1/composio/slack/reply", f.message);
  assert.equal(result.status, 502);
  assert.match(result.data.message, /outcome is unknown/);
  assert.equal(f.calls.length, 4);
});

test("Slack replies stop when the personal account cannot access the conversation", async () => {
  const f = await slackReplyFixture();
  f.replies.push(f.account, f.identity, { data: { ok: false, error: "channel_not_found" } });
  assert.equal((await f.invoke("/v1/composio/slack/reply", f.message)).status, 403);
  assert.equal(f.calls.length, 3);
});

test("Slack replies reject impersonation and agent capabilities", async () => {
  const f = await slackReplyFixture();
  assert.equal((await f.invoke("/v1/composio/slack/reply", f.message, "alice", undefined, true)).status, 403);
  assert.equal((await f.invoke("/v1/composio/slack/reply", f.message, "alice", {} as CapabilityClaims)).status, 403);
  assert.equal(f.calls.length, 0);
});

test("Slack replies preserve unthreaded DMs and report Slack permission failures", async () => {
  const f = await slackReplyFixture();
  f.app.getSessionForViewer = async () => ({ session: { threadRef: "dm:D123" } });
  f.replies.push(f.account, f.identity, { data: { ok: true } }, { data: { ok: false, error: "missing_scope" } });
  assert.equal((await f.invoke("/v1/composio/slack/reply", f.message)).status, 403);
  const request = JSON.parse(String(f.calls.at(-1)!.init!.body));
  assert.equal(request.body.channel, "D123");
  assert.equal("thread_ts" in request.body, false);
});

async function nativeSlackFixture(linked = true) {
  const f = await slackReplyFixture();
  f.deps.slackAccounts = testMap();
  f.deps.connectorTokens = f.deps.keychain;
  f.deps.resolveClient = createSecretClientResolver(
    createEnvSecretSource({ SLACK_OAUTH_CLIENT_ID: "native-client", SLACK_OAUTH_CLIENT_SECRET: "native-secret" }),
  );
  f.deps.directory = createPostgresDirectoryStore(testDatabaseUrl());
  await f.deps.directory.replace([{ principalId: "alice", slackId: "U123", displayName: "Alice", type: "internal" }]);
  f.deps.slackEnvBotToken = "workspace-bot";
  f.deps.slackEnvTenant = tenant.id;
  if (linked) await f.deps.connectorTokens!.setConnectorToken("slack.com", "alice", { accessToken: "alice-user" });
  const nativeCalls: Array<{ method: string; token: string; payload?: object }> = [];
  const nativeReplies: unknown[] = [];
  f.deps.slackWebClient = (token, options) => {
    assert.equal(options.retryConfig?.retries, 0);
    assert.equal(options.rejectRateLimitedCalls, true);
    return {
      async apiCall(method, payload) {
        nativeCalls.push({ method, token, payload });
        if (token === "workspace-bot") return { ok: true, team_id: "T123" };
        const value = nativeReplies.shift();
        if (value instanceof Error) throw value;
        if ((value as { ok?: boolean })?.ok === false)
          throw Object.assign(new Error("Slack API error"), { code: "slack_webapi_platform_error", data: value });
        return value as { ok: boolean };
      },
    };
  };
  const nativeIdentity = { ok: true, user_id: "U123", team_id: "T123", user: "Alice", team: "Test" };
  return { ...f, nativeCalls, nativeReplies, nativeIdentity };
}

test("native Slack replies use the authenticated user's token and server destination without Composio", async () => {
  const f = await nativeSlackFixture();
  f.nativeReplies.push(f.nativeIdentity, { ok: true }, { ok: true, ts: "123.789" });
  const result = await f.invoke("/v1/composio/slack/reply", { ...f.message, channel: "COTHER" });
  assert.equal(result.data.sent, true);
  const receipts = await f.deps.deliveries!.pending("web");
  assert.equal(receipts.length, 1);
  assert.equal(receipts[0]!.text, "Hello");
  assert.deepEqual(receipts[0]!.destination.webTranscript, {
    kind: "slack_reply",
    sessionId: "session",
    ts: "123.789",
    name: "Alice",
    speakerId: "alice",
  });
  assert.equal(f.calls.length, 0);
  const sent = f.nativeCalls.at(-1)!;
  assert.equal(sent.method, "chat.postMessage");
  assert.equal(sent.token, "alice-user");
  assert.deepEqual(sent.payload, {
    channel: "C123",
    thread_ts: "123.456",
    text: "Hello",
    client_msg_id: f.message.clientMessageId,
    as_user: true,
    unfurl_links: false,
    unfurl_media: false,
  });
});

test("native Slack rejects bot, wrong person, and wrong workspace tokens", async () => {
  for (const invalid of [{ bot_id: "B123" }, { user_id: "UOTHER" }, { team_id: "TOTHER" }]) {
    const f = await nativeSlackFixture();
    f.nativeReplies.push({ ...f.nativeIdentity, ...invalid });
    const result = await f.invoke("/v1/composio/slack/reply", f.message);
    assert.equal(result.status, 409);
    assert.equal(
      f.nativeCalls.some((c) => c.method === "chat.postMessage"),
      false,
    );
  }
});

test("native Slack connection status and linking work without a Composio credential", async () => {
  const f = await nativeSlackFixture(false);
  f.deps.keychain = undefined;
  f.deps.serviceCreds = undefined;
  assert.deepEqual((await f.invoke("/v1/composio/slack")).data, {
    connected: false,
    nativeOAuth: true,
    workspaceInstalled: true,
  });
  assert.equal((await f.invoke("/v1/composio/slack/reply-status", { sessionId: "session" })).data.connected, false);
  await f.deps.connectorTokens!.setConnectorToken("slack.com", "alice", { accessToken: "alice-user" });
  f.nativeReplies.push(f.nativeIdentity);
  assert.equal((await f.invoke("/v1/composio/slack")).data.connected, true);
});

test("native Slack OAuth links a Slack identity with a different email, and reports why it could not", async () => {
  const { createPrincipalLinkService } = await import("../src/identity/principal-links.ts");
  const { installPrincipalLinks, canonicalPerson } = await import("../src/directory/person.ts");
  const callback = connectorRoutes.find((r) => "path" in r && r.path === "/v1/connectors/oauth/:provider/callback")!;
  for (const [scenario, expected] of [
    ["linked", "connected"],
    ["wrong-workspace", "connected&slackLink=wrong_workspace"],
    ["bot", "connected&slackLink=not_user"],
    ["existing-key", "connected&slackLink=established_account"],
    ["slack-down", "connected&slackLink=link_unavailable"],
  ] as const) {
    const f = await nativeSlackFixture(false);
    f.deps.signingSecret = "native-slack-test";
    f.deps.replayDedupe = { claim: async () => true } as unknown as ServerDeps["replayDedupe"];
    f.deps.oauthFetch = async () =>
      ({
        ok: true,
        status: 200,
        json: async () => ({ ok: true, authed_user: { access_token: "alice-user" } }),
      }) as never;
    f.deps.principalLinks = createPrincipalLinkService(testUserStore(), testAdvisoryLock());
    installPrincipalLinks(f.deps.principalLinks);
    await f.deps.directory!.replace([
      { principalId: "work@example.test", slackId: "U123", displayName: "Alice", type: "internal" },
    ]);
    if (scenario === "existing-key") await f.own("work@example.test");
    const state = await sealOAuthState(
      {
        provider: "slack",
        principalId: "alice",
        redirectUri: "https://qm.example/cb",
        returnTo: "/settings/connections",
      },
      { secret: "native-slack-test" },
    );
    if (scenario === "slack-down") f.nativeReplies.push(new Error("slack unavailable"));
    f.nativeReplies.push({
      ...f.nativeIdentity,
      ...(scenario === "wrong-workspace" ? { team_id: "T999" } : {}),
      ...(scenario === "bot" ? { bot_id: "B1" } : {}),
    });
    let location: string | undefined;
    const res = {
      setHeader() {},
      getHeader() {},
      writeHead: (_: number, h?: { location?: string }) => (location = h?.location),
      end() {},
    };
    try {
      await callback.handle({
        ...({
          deps: f.deps,
          signingKeys: ["native-slack-test"],
          tenant,
          res,
          params: { provider: "slack" },
        } as unknown as ApiCtx),
        url: new URL(`http://localhost/cb?code=c&state=${encodeURIComponent(state)}`),
        actor: { p: "alice", exp: Date.now() + 60_000 },
      });
      assert.equal(location, `/settings/connections?connector=slack&status=${expected}`, scenario);
      assert.equal(canonicalPerson("work@example.test"), scenario === "linked" ? "alice" : "work@example.test");
      if (scenario === "linked") {
        f.nativeReplies.push(f.nativeIdentity);
        assert.equal((await f.invoke("/v1/composio/slack")).data.connected, true);
      }
    } finally {
      installPrincipalLinks(null);
    }
  }
});

test("native Slack status answers only capabilities that may use the person's own connections", async () => {
  const f = await nativeSlackFixture();
  for (const capability of [
    { actorId: "alice", scopeId: personalScope("alice"), ownerConnections: false },
    { actorId: "alice", scopeId: personalScope("alice"), ownerConnections: true, botActor: true },
    { actorId: "alice", scopeId: "channel:C1", ownerConnections: true, personAuthority: true },
  ]) {
    f.nativeReplies.push(f.nativeIdentity);
    const status = await f.invoke("/v1/composio/slack", undefined, null, capability as CapabilityClaims);
    assert.deepEqual([status.status, status.data?.error], [403, "private_connections"]);
  }
  f.nativeReplies.push(f.nativeIdentity);
  const own = { actorId: "alice", scopeId: personalScope("alice"), ownerConnections: true } as CapabilityClaims;
  assert.equal((await f.invoke("/v1/composio/slack", undefined, null, own)).data.connected, true);
});

test("configured native OAuth preserves an existing Composio connection", async () => {
  const f = await nativeSlackFixture(false);
  await f.deps.slackAccounts!.put("alice", {
    principalId: "alice",
    memberId: "alice",
    accountId: "ca_alice",
    userId: "U123",
    teamId: "T123",
    user: "Alice",
    workspace: "Test",
  });
  f.replies.push(f.account);
  assert.equal((await f.invoke("/v1/composio/slack")).data.connected, true);
  f.replies.push(f.account, f.identity, { data: { ok: true } }, { data: { ok: true, ts: "123.789" } });
  assert.equal((await f.invoke("/v1/composio/slack/reply", f.message)).data.sent, true);
  assert.equal(f.nativeCalls.length, 0);
});

test("native Slack access denial and uncertain sends never fall through to another transport", async () => {
  for (const sending of [false, true]) {
    const f = await nativeSlackFixture();
    f.nativeReplies.push(f.nativeIdentity, { ok: sending });
    if (sending) f.nativeReplies.push(new Error("timeout"));
    const result = await f.invoke("/v1/composio/slack/reply", f.message);
    assert.equal(result.status, sending ? 502 : 403);
    if (sending) assert.match(result.data.message, /outcome is unknown/);
    assert.equal(f.calls.length, 0);
  }
});

test("a confirmed Slack send is distinguished from a failed transcript write", async () => {
  const f = await slackReplyFixture();
  f.deps.deliveries!.enqueue = async () => {
    throw new Error("database unavailable");
  };
  f.replies.push(f.account, f.identity, { data: { ok: true } }, { data: { ok: true, ts: "123.789" } });
  const result = await f.invoke("/v1/composio/slack/reply", f.message);
  assert.equal(result.status, 502);
  assert.equal(result.data.error, "transcript_unavailable");
  assert.deepEqual([result.data.sent, result.data.ts], [undefined, "123.789"]);
  assert.match(result.data.message, /Slack sent your message.*Do not resend/);
});

test("Slack reply failures redact both provider credentials from diagnostics", async (t) => {
  const logged: string[] = [];
  t.mock.method(console, "error", (...args: unknown[]) => logged.push(args.map(String).join(" ")));
  const composio = await slackReplyFixture();
  composio.replies.push(new Response("provider rejected private-key", { status: 502 }));
  assert.equal((await composio.invoke("/v1/composio/slack/reply", composio.message)).status, 502);
  const native = await nativeSlackFixture();
  native.nativeReplies.push(new Error("provider rejected alice-user"));
  assert.equal((await native.invoke("/v1/composio/slack/reply", native.message)).status, 502);
  assert.match(logged.join("\n"), /provider rejected/);
  assert.doesNotMatch(logged.join("\n"), /private-key|alice-user/);
});

test("apps a connector serves elsewhere link to their own connect page and report that connector's status", async () => {
  const f = fixture();
  await f.own();
  const apps = [
    { toolkit: "gmail", name: "Gmail", connectUrl: "https://host.example/google" },
    { toolkit: "granola", name: "Granola", connectUrl: "https://host.example/integrations" },
  ];
  f.deps.mcpServers = {
    list: async () => [{ id: "host", enabled: true, apps }],
  } as unknown as ServerDeps["mcpServers"];
  f.deps.mcpToolService = {
    appConnections: async (principal: string) =>
      apps.map((app) => ({ ...app, connector: "host", connected: principal === "alice" && app.toolkit === "gmail" })),
  } as unknown as ServerDeps["mcpToolService"];
  f.replies.push({
    items: [
      { slug: "gmail", name: "Gmail" },
      { slug: "github", name: "GitHub" },
    ],
    next_cursor: null,
  });
  const catalog = (await f.invoke("/v1/composio/toolkits")).data.items;
  assert.deepEqual(
    catalog.map((x: { id: string; connectUrl?: string }) => [x.id, x.connectUrl]),
    [
      ["granola", "https://host.example/integrations"],
      ["gmail", "https://host.example/google"],
      ["github", undefined],
    ],
  );
  f.replies.push({ items: [], next_cursor: null });
  assert.deepEqual((await f.invoke("/v1/composio/connections")).data.items, [
    { id: "", toolkit: "gmail", connector: "host", missingScopes: [] },
  ]);
  const refused = await f.invoke("/v1/composio/authorize", { toolkit: "gmail" });
  assert.equal(refused.status, 409);
  assert.equal(refused.data.connectUrl, "https://host.example/google");
  assert.equal(f.calls.length, 2);

  const bare = fixture();
  bare.deps.mcpServers = f.deps.mcpServers;
  bare.deps.mcpToolService = f.deps.mcpToolService;
  assert.deepEqual((await bare.invoke("/v1/composio/connections")).data.items, [
    { id: "", toolkit: "gmail", connector: "host", missingScopes: [] },
  ]);
  assert.equal((await bare.invoke("/v1/composio/toolkits")).data.items.length, 2);
  assert.equal((await bare.invoke("/v1/composio/authorize", { toolkit: "gmail" })).status, 409);
  assert.equal(bare.calls.length, 0);
});

test("native Slack replies upload attachments into the thread as the user", async (t) => {
  const logged: string[] = [];
  t.mock.method(console, "error", (...args: unknown[]) => logged.push(args.map(String).join(" ")));
  const f = await nativeSlackFixture();
  const blobId = "a".repeat(32);
  f.deps.blobTransfer = {
    open: async (id: string) =>
      id === blobId ? { blobId, sizeBytes: 3, stream: Readable.from([Buffer.from("png")]) } : null,
  } as never;
  const uploaded: string[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (url: string) => {
    uploaded.push(String(url));
    return new Response("OK");
  }) as typeof fetch;
  const slotUrl = "https://files.slack.com/upload/1";
  try {
    const slot = { ok: true, upload_url: slotUrl, file_id: "F1" };
    const earlier = { ok: true, messages: [{ ts: "123.456" }], response_metadata: { next_cursor: "more" } };
    const shared = { ok: true, messages: [{ ts: "123.999", files: [{ id: "F1" }] }] };
    const reply = { ...f.message, attachments: [{ name: "shot.png", blobId }] };
    f.nativeReplies.push(f.nativeIdentity, { ok: true }, slot, { ok: true }, earlier, shared);
    assert.equal((await f.invoke("/v1/composio/slack/reply", reply)).data.ts, "123.999");
    f.nativeReplies.push(f.nativeIdentity, { ok: true }, slot, { ok: true }, { ok: false, error: "missing_scope" });
    const unseen = await f.invoke("/v1/composio/slack/reply", reply);
    assert.deepEqual([unseen.status, unseen.data.error], [502, "slack_unavailable"]);
    assert.match(logged.join("\n"), /file share lookup: missing_scope/);
  } finally {
    globalThis.fetch = realFetch;
  }
  assert.deepEqual(uploaded, [slotUrl, slotUrl]);
  const [lookup, nextPage] = f.nativeCalls.filter((c) => c.method === "conversations.replies");
  assert.partialDeepStrictEqual(lookup!.payload, { channel: "C123", ts: "123.456" });
  assert.equal((nextPage!.payload as { cursor?: string }).cursor, "more");
  const complete = f.nativeCalls.find((c) => c.method === "files.completeUploadExternal")!;
  assert.equal(complete.token, "alice-user");
  assert.deepEqual(complete.payload, {
    files: JSON.stringify([{ id: "F1", title: "shot.png" }]),
    channel_id: "C123",
    thread_ts: "123.456",
    initial_comment: "Hello",
  });
});

test("native Slack links without files:write are asked to reconnect", async () => {
  const f = await nativeSlackFixture();
  const blobId = "b".repeat(32);
  f.deps.blobTransfer = {
    open: async () => ({ blobId, sizeBytes: 1, stream: Readable.from([Buffer.from("x")]) }),
  } as never;
  f.nativeReplies.push(f.nativeIdentity, { ok: true }, { ok: false, error: "missing_scope" });
  const result = await f.invoke("/v1/composio/slack/reply", { ...f.message, attachments: [{ name: "a.txt", blobId }] });
  assert.equal(result.status, 409);
  assert.equal(result.data.error, "slack_files_scope");
  assert.equal(
    f.nativeCalls.some((c) => c.method === "chat.postMessage" || c.method === "files.completeUploadExternal"),
    false,
  );
});

test("each added account wakes the conversation it started from once; reconnects and repeat checks do not", async () => {
  const f = fixture();
  await f.own();
  const wakes: unknown[] = [];
  f.deps.connectionWake = (connection) => wakes.push(connection);
  const user = composioUserId(orgId(), "alice");
  const active = (id: string) => ({ items: [{ id, user_id: user, status: "ACTIVE", toolkit: { slug: "gmail" } }] });
  const connect = async (account: string, replaces?: string) => {
    if (replaces) f.replies.push(active(replaces).items[0]);
    f.link(account);
    const body = { toolkit: "gmail", returnTo: "/s/chat", state: STATE, ...(replaces ? { replaces } : {}) };
    assert.equal((await f.invoke("/v1/composio/authorize", body)).status, 200);
    f.replies.push(active(account), active(account));
    await f.invoke("/v1/composio/connections");
    await f.invoke("/v1/composio/connections");
  };
  await connect("ca_first");
  await connect("ca_second");
  await connect("ca_again", "ca_first");
  assert.deepEqual(
    wakes,
    ["ca_first", "ca_second"].map((id) => ({
      principal: "alice",
      connector: "gmail",
      linkId: `composio:${id}`,
      sessionId: "chat",
    })),
  );
});

test("Gmail reconnects verify identity and inbox access before approval and removal", async () => {
  const f = fixture();
  await f.own();
  const user_id = composioUserId(orgId(), "alice");
  const current = { id: "ca_new", user_id, status: "ACTIVE", toolkit: { slug: "gmail" } };
  const old = { ...current, id: "ca_old" };
  f.replies.push(old);
  f.link("ca_new");
  const body = { toolkit: "gmail", replaces: "ca_old", callbackUrl: RETURN_URL };
  const started = await f.invoke("/v1/composio/authorize", body, null, privateCap);
  assert.equal(started.data.accountId, "ca_new");
  assert.equal(started.data.replaces, old.id);
  await f.deps.composioReturns!.deleteBefore("expiresAt", Date.now() + 3600000);
  const path = "/v1/composio/disconnect";
  const retire = { accountId: old.id, replacementId: current.id };
  const disconnect = (body: object, approved?: string) => f.invoke(path, body, null, privateCap, false, approved);
  const identity = { status: 200, data: { id: "same" } };
  const read = { status: 200, data: { resultSizeEstimate: 0 } };
  f.replies.push(old, old, old, current, identity, { status: 200, data: { id: "other" } });
  assert.equal((await disconnect({ accountId: old.id })).status, 409);
  assert.equal((await disconnect({ ...retire, replacementId: "ca_unrelated" })).data.recovery, "reconnect");
  assert.equal((await disconnect(retire)).status, 409);
  f.replies.push(old, current, identity, { status: 200, data: {} });
  const unavailable = await disconnect(retire);
  assert.equal(unavailable.data.reason, "identity_unavailable");
  assert.equal(unavailable.data.recovery, "retry");
  const insufficientScope = {
    status: 403,
    data: { error: { details: [{ reason: "ACCESS_TOKEN_SCOPE_INSUFFICIENT" }] } },
  };
  f.replies.push(old, current, identity, { status: 403 });
  assert.equal((await disconnect(retire)).data.recovery, "retry");
  f.replies.push(old, current, insufficientScope, identity);
  assert.equal((await disconnect(retire)).data.recovery, "manual");
  f.replies.push(old, current, identity, insufficientScope);
  assert.equal((await disconnect(retire)).data.recovery, "reconnect");
  f.replies.push(old, current, identity, identity, { status: 403 });
  assert.equal((await disconnect(retire)).status, 409);
  f.replies.push(old, current, identity, identity, read);
  assert.equal((await disconnect(retire)).status, 202);
  const probe = JSON.parse(String(f.calls.at(-1)!.init!.body));
  assert.equal(probe.connected_account_id, current.id);
  assert.equal(probe.user_id, user_id);
  assert.equal(new URL(probe.endpoint).searchParams.get("fields"), "resultSizeEstimate");
  const approved = f.signOff.approve(
    { actorId: "alice", sessionId: privateCap.sessionId!, runId: privateCap.runId! },
    { method: "POST", path, body: retire },
  );
  f.replies.push(old, current, identity, identity, { status: 200, data: {} });
  assert.equal((await disconnect(retire, approved)).status, 409);
  assert.equal(
    f.calls.some((call) => call.init?.method === "DELETE"),
    false,
  );
  f.replies.push(old, current, identity, identity, { status: 403 });
  const denied = await f.invoke(path, retire);
  assert.equal(denied.data.reason, "inbox_unavailable");
  assert.equal(denied.data.status, 403);
  assert.equal(denied.data.recovery, "retry");
  f.replies.push(old, current, identity, identity, { status: 401 });
  assert.equal((await f.invoke(path, retire)).data.recovery, "reconnect");
  assert.ok(denied.data.message.includes("Try again"));
  f.replies.push(old, current, identity, identity, insufficientScope);
  const insufficient = await f.invoke(path, retire);
  assert.equal(insufficient.data.recovery, "reconnect");
  assert.ok(insufficient.data.message.includes("allow Gmail inbox access"));
  f.replies.push(old);
  assert.equal((await disconnect({ accountId: old.id, replacementId: null })).status, 202);
  f.replies.push(old, current, identity, identity, read, {});
  await f.deps.composioReturns!.deleteBefore("expiresAt", Date.now() + 7200000);
  assert.equal((await disconnect(retire, approved)).status, 200);
  assert.equal(f.calls.at(-1)?.init?.method, "DELETE");
  assert.equal((await f.deps.composioReturns!.entries()).length, 0);
});
