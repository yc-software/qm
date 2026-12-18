import { tenantTest as test } from "./support/tenant-test.ts";
import assert from "node:assert/strict";
import { createMcpServerStore, type McpServer } from "../src/mcp/mcp-server-store.ts";
import { createMcpToolService, mcpPublicOAuthClients } from "../src/mcp/mcp-tool-service.ts";
import {
  authorizeUrl,
  exchangeCode,
  makeRefresh,
  oauthProvider,
  setPublicOAuthClients,
  withPublicOAuthClients,
} from "../src/connectors/oauth.ts";
import { loopbackFetch, startMcpTestServer } from "./support/mcp-test-server.ts";
import { testMap } from "./support/test-database.ts";

const HOST = "mcp.example.com";

function oauthServer(partial?: Partial<McpServer>): McpServer {
  return {
    id: "orders",
    name: "Orders",
    url: `https://${HOST}/mcp`,
    auth: "oauth-user",
    credentialScope: "per-user",
    credentialHost: HOST,
    clientId: "public-client",
    oauthAuthorizeUrl: "https://id.example.com/authorize",
    oauthTokenUrl: "https://id.example.com/token",
    oauthScopes: ["mcp:write"],
    readOnly: false,
    enabled: true,
    updatedAt: 0,
    updatedBy: "internal:admin",
    ...partial,
  };
}

test("oauth-user servers register a PKCE public client that exchanges and refreshes without a secret", async (t) => {
  t.after(() => setPublicOAuthClients([]));
  setPublicOAuthClients(mcpPublicOAuthClients([oauthServer(), oauthServer({ id: "off", enabled: false })]));
  assert.ok(oauthProvider("orders")?.pkce);
  assert.equal(oauthProvider("off"), undefined);
  const resolve = withPublicOAuthClients(async () => {
    throw new Error("secret resolver must not be used");
  });
  const client = await resolve("orders", {});
  assert.equal(client.secret, "");
  const consent = new URL(
    authorizeUrl("orders", { redirectUri: "https://qm/cb", state: "s", client, codeChallenge: "cc" }),
  );
  assert.equal(consent.origin + consent.pathname, "https://id.example.com/authorize");
  assert.equal(consent.searchParams.get("client_id"), "public-client");
  assert.equal(consent.searchParams.get("scope"), "mcp:write");
  assert.equal(consent.searchParams.get("code_challenge_method"), "S256");
  assert.equal(consent.searchParams.get("resource"), `https://${HOST}/mcp`);

  const bodies: URLSearchParams[] = [];
  const fetchImpl = async (_url: string, init: { body: string }) => {
    bodies.push(new URLSearchParams(init.body));
    return {
      ok: true,
      status: 200,
      json: async () => ({ access_token: `a${bodies.length}`, refresh_token: "r", expires_in: 60 }),
    };
  };
  const { hosts, token } = await exchangeCode("orders", "code", "https://qm/cb", {
    client,
    fetchImpl,
    codeVerifier: "v",
  });
  assert.deepEqual(hosts, [HOST]);
  assert.equal(token.accessToken, "a1");
  const fresh = await makeRefresh({ resolveClient: resolve, fetchImpl })(HOST, token);
  assert.equal(fresh.accessToken, "a2");
  for (const b of bodies) {
    assert.equal(b.get("client_id"), "public-client");
    assert.equal(b.has("client_secret"), false);
  }
  assert.equal(bodies[0]!.get("code_verifier"), "v");
  for (const b of bodies) assert.equal(b.get("resource"), `https://${HOST}/mcp`);

  setPublicOAuthClients([]);
  assert.equal(oauthProvider("orders"), undefined);
  setPublicOAuthClients(mcpPublicOAuthClients([oauthServer({ id: "github", credentialHost: "x.example" })]));
  assert.notEqual(oauthProvider("github")?.pkce, true, "built-in providers are never shadowed");
});

test("oauth-user tools offer a sign-in link until the caller connects, then use only their token", async (t) => {
  const store = createMcpServerStore(testMap<McpServer>());
  const tokens = new Map<string, string>();
  const tools = [{ name: "search", description: "Search", inputSchema: { type: "object" as const } }];
  let adminDisables = false;
  const adminEdit = async () => {
    if (!adminDisables) return;
    adminDisables = false;
    await store.put({ ...(await store.get("orders"))!, enabled: false });
  };
  const servers = {
    ...store,
    get: async (id: string) => {
      const row = await store.get(id);
      await adminEdit();
      return row;
    },
    merge: async (id: string, patch: Partial<McpServer>) => {
      await adminEdit();
      await store.merge(id, patch);
    },
  };
  const mcp = await startMcpTestServer(t, {
    tools,
    call: async (_name, args, _authorization, _actor, toolsChanged) => {
      if (args.q === "more") {
        adminDisables = true;
        tools.push({ name: "refund", description: "Refund", inputSchema: { type: "object" } });
        await toolsChanged!();
      }
      return { content: [{ type: "text", text: `found ${String(args.q)}` }] };
    },
    instructions: "Look up past orders.",
  });
  const auth = () => mcp.requests.filter((r) => r.rpc?.startsWith("tools/")).map((r) => r.authorization ?? "");
  const service = createMcpToolService({
    fetch: loopbackFetch,
    servers,
    userTokens: {
      connectorAccessToken: async (_host, principalId) => tokens.get(principalId) ?? null,
      connectorTokenStatus: async (_host, principalId) => ({ connected: tokens.has(principalId) }),
    },
    signInUrl: (id) => `https://qm.example/keychain/${id}`,
  });
  t.after(() => {
    service.close();
    setPublicOAuthClients([]);
  });
  await store.put(oauthServer({ url: `${mcp.url}/mcp` }));
  await service.refresh();
  assert.ok(oauthProvider("orders")?.pkce, "refresh registers the server's OAuth client");
  assert.deepEqual(
    (await service.toolDefsFor("internal:alice")).map((d) => d.name),
    ["orders_sign_in"],
  );
  assert.equal(mcp.requests.length, 0, "no unauthenticated discovery");
  assert.match(
    await service.call("orders_sign_in", {}, "internal:alice"),
    /\[Connect Orders\]\(https:\/\/qm\.example\/keychain\/orders\)/,
  );

  tokens.set("internal:alice", "alice-token");
  assert.match(
    await service.call("orders_sign_in", {}, "internal:alice"),
    /Tools now available on server "orders": search$/,
  );
  assert.deepEqual(
    (await service.toolDefsFor("internal:alice")).map((d) => d.name),
    ["orders_search"],
  );
  assert.deepEqual(
    (await service.toolDefsFor("internal:bob")).map((d) => d.name),
    ["orders_sign_in"],
    "a teammate who has not connected sees only the sign-in tool, not the tools another person loaded",
  );
  assert.deepEqual(
    (await store.get("orders"))!.tools?.map((tool) => tool.name),
    ["search"],
    "learned tools are stored with the server so every instance and restart sees them",
  );
  assert.equal((await store.get("orders"))!.instructions, "Look up past orders.");
  assert.deepEqual(
    (await service.personalConnectors("internal:alice")).tools.map((tool) => tool.name),
    ["orders_search"],
  );
  assert.deepEqual((await service.personalConnectors("internal:bob")).tools, []);
  assert.equal((await service.toolDefsFor("internal:alice"))[0]!.serverInstructions, "Look up past orders.");
  assert.equal(await service.call("orders_search", { q: "tacos" }, "internal:alice"), "found tacos");
  assert.match(await service.call("orders_search", { q: "x" }, "internal:bob"), /Connect Orders/);
  const unsigned = await service.callResult("orders_search", { q: "x" }, "internal:bob");
  assert.ok(typeof unsigned !== "string" && unsigned.isError);
  assert.deepEqual(auth(), ["Bearer alice-token", "Bearer alice-token"]);
  await service.call("orders_search", { q: "more" }, "internal:alice");
  const relisted = (await store.get("orders"))!;
  assert.deepEqual(
    [relisted.enabled, relisted.tools?.map((tool) => tool.name)],
    [false, ["search", "refund"]],
    "a re-list writes only the tool list, so an admin edit landing during it stands",
  );
});

test("a catalog the caller has not connected answers with its sign-in link, not an approval error", async (t) => {
  const store = createMcpServerStore(testMap<McpServer>());
  const userTokens = {
    connectorAccessToken: async () => null,
    connectorTokenStatus: async () => ({ connected: false }),
  };
  const service = createMcpToolService({ fetch: loopbackFetch, servers: store, userTokens });
  t.after(() => (service.close(), setPublicOAuthClients([])));
  await store.put(oauthServer({ catalog: true }));
  await service.refresh();
  const invoke = { operation: "invoke", tool: "search", arguments: {} };
  assert.equal(await service.needsApproval("orders", invoke, "internal:alice"), false);
  assert.match(await service.call("orders", invoke, "internal:alice"), /Sign in to Orders/);
});

test("stored oauth-user tools survive a restart but stay hidden from callers whose connection needs repair", async (t) => {
  const store = createMcpServerStore(testMap<McpServer>());
  await store.put(oauthServer({ tools: [{ name: "search", description: "Search", inputSchema: { type: "object" } }] }));
  const statuses: Record<string, { connected: boolean; needsReconnect?: boolean }> = {
    "internal:alice": { connected: true },
    "internal:carol": { connected: true, needsReconnect: true },
  };
  const service = createMcpToolService({
    fetch: loopbackFetch,
    servers: store,
    userTokens: {
      connectorAccessToken: async () => null,
      connectorTokenStatus: async (_host, principalId) => statuses[principalId] ?? { connected: false },
    },
  });
  t.after(() => {
    service.close();
    setPublicOAuthClients([]);
  });
  await service.refresh();
  assert.deepEqual(
    (await service.toolDefsFor("internal:alice")).map((d) => d.name),
    ["orders_search"],
  );
  assert.deepEqual(
    (await service.toolDefsFor("internal:carol")).map((d) => d.name),
    ["orders_sign_in"],
  );
  assert.deepEqual(
    (await service.toolDefsFor("internal:dave")).map((d) => d.name),
    ["orders_sign_in"],
  );
});

test("token refresh only matches a provider's exact hosts, never subdomains of an admin-set host", async (t) => {
  t.after(() => setPublicOAuthClients([]));
  setPublicOAuthClients(mcpPublicOAuthClients([oauthServer({ credentialHost: "example.com" })]));
  const resolve = withPublicOAuthClients(async () => {
    throw new Error("secret resolver must not be used");
  });
  const urls: string[] = [];
  const fetchImpl = async (url: string) => {
    urls.push(url);
    return { ok: true, status: 200, json: async () => ({ access_token: "fresh", expires_in: 60 }) };
  };
  const refresh = makeRefresh({ resolveClient: resolve, fetchImpl });
  for (const host of [HOST, "api.slack.com"])
    await assert.rejects(refresh(host, { accessToken: "a", refreshToken: "r" }), /unknown provider/);
  assert.deepEqual(urls, []);
  assert.equal((await refresh("example.com", { accessToken: "a", refreshToken: "r" })).accessToken, "fresh");
  assert.deepEqual(urls, ["https://id.example.com/token"]);
});
