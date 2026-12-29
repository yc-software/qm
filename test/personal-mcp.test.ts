import "./support/auto-fake-sprites.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { freePort } from "../scripts/dev/lib/proc.ts";
import { createServer } from "../src/api/server.ts";
import { composioUserIds } from "../src/api/routes/composio.ts";
import { createMcpClient } from "../src/mcp/mcp-client.ts";
import { createMcpToolService } from "../src/mcp/mcp-tool-service.ts";
import { createMcpServerStore, type McpServer } from "../src/mcp/mcp-server-store.ts";
import { personalScope } from "../src/types.ts";
import { browserSessionCookie, browserSessionDeps } from "./support/browser-session.ts";
import { buildApp } from "./support/build-app.ts";
import { testConfig } from "./support/test-config.ts";
import { testMap } from "./support/test-database.ts";
import { loopbackFetch, startMcpTestServer } from "./support/mcp-test-server.ts";

test("a personal MCP client lists the person's crons and apps and runs their connected tools", async (t) => {
  const core = buildApp(testConfig());
  const alice = "alice";
  const upstream = await startMcpTestServer(t, {
    tools: [
      { name: "lookup", inputSchema: { type: "object" } },
      { name: "remove", inputSchema: { type: "object" }, annotations: { destructiveHint: true } },
    ],
    call: async (name, input) => ({ content: [{ type: "text", text: JSON.stringify({ name, input }) }] }),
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
  await core.keychain!.save({ ownerId: alice, service: "composio", envKey: "COMPOSIO_API_KEY", secret: "test-key" });
  const account = (user: string) => ({
    id: "ca_" + user,
    user_id: composioUserIds(user)[0],
    toolkit: { slug: "crm" },
    status: "ACTIVE",
  });
  const tool = { slug: "CRM_GET", toolkit: { slug: "crm" }, version: "v1", tags: ["readOnlyHint"] };
  const executions: unknown[] = [];
  const port = await freePort();
  const base = "http://127.0.0.1:" + port;
  const server = createServer(core.app, {
    ...core,
    ...browserSessionDeps,
    apiBaseUrl: base,
    signingSecret: "test-signing-secret-for-mcp-123456789",
    mcpToolService,
    composioFetch: (async (input, init) => {
      const path = new URL(String(input)).pathname;
      if (path.endsWith("/connected_accounts")) return Response.json({ items: [account(alice), account("bob")] });
      if (path.endsWith("/tools")) return Response.json({ items: [tool] });
      if (path.includes("/connected_accounts/")) return Response.json(account(path.endsWith("bob") ? "bob" : alice));
      if (path.endsWith("CRM_SEND")) return Response.json({ ...tool, slug: "CRM_SEND", tags: ["createHint"] });
      if (!init?.body) return Response.json(tool);
      executions.push(JSON.parse(String(init.body)));
      return Response.json({ successful: true, data: { rows: 3 } });
    }) as typeof fetch,
  });
  server.listen(port, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const manage = (method: string, cookie = browserSessionCookie(alice)) =>
    fetch(base + "/api/mcp-token", { method, headers: { cookie, origin: browserSessionDeps.portalUrl } });
  const issue = async () => ((await (await manage("POST")).json()) as { token: string }).token;
  for (const owner of [alice, "bob"])
    await core.crons.create({
      owner,
      createdBy: owner,
      ownerScopeId: personalScope(owner),
      title: owner,
      action: "Daily update",
      schedule: { cron: "0 9 * * *", timezone: "UTC" },
    });

  assert.equal((await manage("POST", browserSessionCookie(alice, { appOnly: true }))).status, 403);
  const old = await issue();
  const token = await issue();
  const probe = async (value: string) =>
    (await fetch(base + "/mcp", { headers: { authorization: "Bearer " + value } })).status;
  assert.equal(await probe(old), 401);
  assert.equal(await probe(token), 405);
  const client = createMcpClient({ url: base, auth: { mode: "bearer", token }, fetch: loopbackFetch });
  const call = async (name: string, input = {}) => {
    const { content } = await client.callTool(name, input);
    return JSON.parse((content[0] as { text: string }).text);
  };
  assert.equal((await client.listTools()).tools.length, 7);
  assert.deepEqual(
    (await call("list_crons")).crons.map((cron: { title: string }) => cron.title),
    [alice],
  );
  assert.deepEqual(await call("list_web_apps"), { apps: [] });

  assert.match(JSON.stringify(await call("list_connectors")), /crm_lookup/);
  const input = { id: 42, scope: "personal:external" };
  assert.deepEqual(await call("call_connector", { name: "crm_lookup", arguments: input }), { name: "lookup", input });
  await assert.rejects(call("call_connector", { name: "crm_remove", arguments: {} }), /needs approval/);
  assert.equal(upstream.requests.filter((request) => request.rpc === "tools/call").length, 1);

  assert.deepEqual(
    (await call("list_composio_connections")).items.map((item: { id: string }) => item.id),
    ["ca_" + alice],
  );
  assert.match(JSON.stringify(await call("list_composio_tools", { toolkit: "crm" })), /CRM_GET/);
  const run = (accountId: string, slug = tool.slug) =>
    call("call_composio_tool", { accountId, tool: slug, version: tool.version, arguments: { scope: "all" } });
  await assert.rejects(run("ca_bob"), /connection_not_authorized/);
  await assert.rejects(run("ca_" + alice, "CRM_SEND"), /approval_required/);
  assert.deepEqual((await run("ca_" + alice)).data, { rows: 3 });
  assert.equal(executions.length, 1);
  assert.deepEqual((executions[0] as { arguments: unknown }).arguments, { scope: "all" });

  await core.config.setSecurityPosture(personalScope(alice), "strict");
  assert.equal(
    (await fetch(base + "/mcp", { method: "POST", headers: { authorization: "Bearer " + token } })).status,
    403,
  );
  assert.equal((await manage("DELETE")).status, 200);
  assert.equal(await probe(token), 401);
});
