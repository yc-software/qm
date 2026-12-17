import "./support/auto-fake-sprites.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { personalScope } from "../src/types.ts";
import { createServer } from "../src/api/server.ts";
import { composioUserIds } from "../src/api/routes/composio.ts";
import { createMcpClient } from "../src/mcp/mcp-client.ts";
import { createMcpToolService } from "../src/mcp/mcp-tool-service.ts";
import { createMcpServerStore, type McpServer } from "../src/mcp/mcp-server-store.ts";
import { browserSessionCookie, browserSessionDeps } from "./support/browser-session.ts";
import { buildApp } from "./support/build-app.ts";
import { testConfig } from "./support/test-config.ts";
import { testMap } from "./support/test-database.ts";
import { loopbackFetch, startMcpTestServer } from "./support/mcp-test-server.ts";

test("a personal MCP client reads the viewer's resources and calls connected tools without a turn", async (t) => {
  const core = buildApp(testConfig());
  const alice = "admin-alice";
  const upstream = await startMcpTestServer(t, {
    tools: [
      { name: "lookup", inputSchema: { type: "object" } },
      { name: "remove", inputSchema: { type: "object" }, annotations: { destructiveHint: true } },
    ],
    call: async (name, input) => ({ content: [], structuredContent: { name, input } }),
  });
  const servers = createMcpServerStore(testMap<McpServer>());
  const mcpToolService = createMcpToolService({ servers, userTokens: core.keychain, fetch: loopbackFetch });
  t.after(() => mcpToolService.close());
  await servers.put({
    id: "crm",
    name: "CRM",
    auth: "none",
    url: upstream.url + "/mcp",
    readOnly: false,
    enabled: true,
    updatedAt: Date.now(),
    updatedBy: alice,
  });
  await mcpToolService.refresh();
  await core.keychain!.setConnectorToken("api.github.com", alice, { accessToken: "test-token" }, "company");
  await core.keychain!.save({ ownerId: alice, service: "composio", envKey: "COMPOSIO_API_KEY", secret: "test-key" });
  const account = (user: string) => ({
    id: "ca_" + user,
    user_id: composioUserIds(user)[0],
    toolkit: { slug: "crm" },
    status: "ACTIVE",
  });
  const tool = { slug: "CRM_GET", toolkit: { slug: "crm" }, version: "v1" };
  const executions: unknown[] = [];
  const server = createServer(core.app, {
    ...core,
    ...browserSessionDeps,
    signingSecret: "test-signing-secret-for-mcp-123456789",
    mcpToolService,
    composioFetch: (async (input, init) => {
      const path = new URL(String(input)).pathname;
      if (path.endsWith("/connected_accounts")) return Response.json({ items: [account(alice), account("bob")] });
      if (path.endsWith("/tools")) return Response.json({ items: [tool] });
      if (path.includes("/connected_accounts/")) return Response.json(account(path.endsWith("bob") ? "bob" : alice));
      if (!init?.body) return Response.json(tool);
      executions.push(JSON.parse(String(init.body)));
      return Response.json({ successful: true, data: { rows: 3 } });
    }) as typeof fetch,
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const base = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
  const manage = (method: string, cookie = browserSessionCookie(alice)) =>
    fetch(base + "/api/mcp-token", { method, headers: { cookie, origin: browserSessionDeps.portalUrl } });
  assert.equal((await manage("POST", browserSessionCookie(alice, { appOnly: true }))).status, 403);
  const issue = async () => {
    const response = await manage("POST");
    assert.equal(response.status, 200, response.status === 200 ? "" : await response.text());
    return ((await response.json()) as { token: string }).token;
  };
  for (const owner of [alice, "admin-bob"]) {
    await core.crons.create({
      owner,
      createdBy: owner,
      ownerScopeId: personalScope(owner),
      title: owner,
      action: "Daily update",
      schedule: { cron: "0 9 * * *", timezone: "UTC" },
    });
  }
  const old = await issue();
  const token = await issue();
  const probe = (value: string) => fetch(base + "/mcp", { headers: { authorization: "Bearer " + value } });
  assert.equal((await probe(old)).status, 401);
  assert.equal((await probe(token)).status, 405);
  const client = createMcpClient({ url: base, auth: { mode: "bearer", token }, fetch: loopbackFetch });
  assert.equal((await client.listTools()).tools.length, 7);
  const read = async (name: string, input = {}) => (await client.callTool(name, input)).structuredContent;
  const crons = (await read("list_crons"))?.crons as { title: string }[];
  assert.deepEqual(
    crons.map((c) => c.title),
    [alice],
  );
  assert.deepEqual(await read("list_web_apps"), { apps: [] });
  const connectors = await read("list_connectors");
  assert.deepEqual(connectors?.providers, ["github"]);
  assert.match(JSON.stringify(connectors?.tools), /crm_lookup/);
  assert.deepEqual(
    await read("call_connector", { name: "crm_lookup", arguments: { id: 42, scope: "personal:external" } }),
    {
      name: "lookup",
      input: { id: 42, scope: "personal:external" },
    },
  );
  await assert.rejects(read("call_connector", { name: "crm_remove", arguments: {} }), /Approval required/);
  assert.equal(upstream.requests.filter((r) => r.rpc === "tools/call").length, 1);
  assert.deepEqual(await read("list_composio_connections"), {
    items: [{ id: "ca_" + alice, toolkit: "crm" }],
    nextCursor: null,
  });
  assert.match(JSON.stringify(await read("list_composio_tools", { toolkit: "crm" })), /CRM_GET/);
  const call = (accountId: string) =>
    read("call_composio_tool", { accountId, tool: tool.slug, version: tool.version, arguments: {} });
  await assert.rejects(call("ca_bob"), /connection_not_authorized/);
  assert.deepEqual((await call("ca_" + alice))?.data, { rows: 3 });
  assert.equal(executions.length, 1);
  assert.equal(core.modelCalls.length, 0);
  assert.equal((await manage("DELETE")).status, 200);
  assert.equal((await probe(token)).status, 401);
});
