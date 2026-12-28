import "./support/auto-fake-sprites.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { Readable } from "node:stream";
import { createPostgresMapFactory } from "../src/persistence/durable-map.ts";
import { createDeployStore } from "../src/deploy/deploy-store.ts";
import { MCP_READS } from "../plugins/chassis/src/mcp-reads.ts";
import { orgScope } from "../src/config.ts";
import { personalScope } from "../src/types.ts";
import { createServer } from "../src/api/server.ts";
import { TAIL_WINDOW_ENTRY_CAP } from "../src/api/app-types.ts";
import { composioUserIds } from "../src/api/routes/composio.ts";
import { createMcpClient } from "../src/mcp/mcp-client.ts";
import { createMcpToolService } from "../src/mcp/mcp-tool-service.ts";
import { createMcpServerStore, type McpServer } from "../src/mcp/mcp-server-store.ts";
import { browserSessionCookie, browserSessionDeps } from "./support/browser-session.ts";
import { buildApp } from "./support/build-app.ts";
import { testConfig } from "./support/test-config.ts";
import { testMap } from "./support/test-database.ts";
import { testTenant } from "./support/test-tenant.ts";
import { loopbackFetch, startMcpTestServer } from "./support/mcp-test-server.ts";

test("a personal MCP client reads the viewer's resources and calls connected tools without a turn", async (t) => {
  const config = testConfig();
  config.deployGitDir = config.dataDir + "/git";
  const core = buildApp(config);
  const alice = "alice";
  const upstream = await startMcpTestServer(t, {
    tools: [
      { name: "lookup", inputSchema: { type: "object" } },
      { name: "remove", inputSchema: { type: "object" }, annotations: { destructiveHint: true } },
    ],
    call: async (name, input) =>
      input.invalid
        ? {
            isError: true,
            content: [{ type: "text", text: "Invalid field" }],
            structuredContent: { code: "invalid_field", field: "email" },
          }
        : { content: [], structuredContent: { name, input } },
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
  const manage = (method: string, cookie = browserSessionCookie(alice), permissions?: object) =>
    fetch(base + "/api/mcp-token", {
      method,
      body: permissions && JSON.stringify(permissions),
      headers: { cookie, "content-type": "application/json", origin: browserSessionDeps.portalUrl },
    });
  assert.equal((await manage("POST", browserSessionCookie(alice, { appOnly: true }))).status, 403);
  const issue = async (permissions?: object, principal = alice) => {
    const response = await manage("POST", browserSessionCookie(principal), permissions);
    assert.equal(response.status, 200, response.status === 200 ? "" : await response.text());
    return ((await response.json()) as { token: string }).token;
  };
  const maps = createPostgresMapFactory(config.databaseUrl!);
  const deployments = createDeployStore({
    deployments: maps.map("deployments"),
    drafts: maps.map("deployment_drafts"),
    thumbnails: maps.map("deployment_thumbnails"),
    pg: maps.pool,
    git: { repoRoot: config.deployGitDir },
  });
  const binaryData = Buffer.from("abc\0d".repeat(4000));
  const seed = async (owner: string) => {
    const scope = personalScope(owner);
    const file = await core.app.uploadFileForViewer(testTenant, owner, {
      name: owner + ".txt",
      data: Readable.from([Buffer.from(owner.repeat(4000))]),
    });
    const skill = await core.app.createOwnedSkill({
      principalId: owner,
      name: "brief-" + owner,
      description: "Prepare a brief",
      body: "Check the " + owner + " report",
    });
    await core.memory.capture(scope, ["Prefers " + owner + " reports"], Date.now(), undefined, {
      mode: "automatic",
      sensitivities: ["ordinary"],
    });
    const session = await core.sessions.getOrCreateByThread("web:" + owner + ":report", "dm", scope);
    await core.sessions.addParticipant(session.id, owner);
    const writer = { sessionId: session.id };
    await core.sessions.append(writer, { kind: "UserMessage", text: owner + " report", externalId: "100.1" });
    const reply = await core.sessions.append(writer, { kind: "AgentMessage", text: "Draft ready" });
    await core.sessions.append(writer, { kind: "UserMessage", text: "Model context", body: { display: "Next task" } });
    const turn = { ...writer, turnId: randomUUID() };
    await core.sessions.append(turn, {
      kind: "ToolCall",
      callId: "post",
      body: { action: "post", text: "Published" },
    });
    await core.sessions.append(turn, { kind: "ToolResult", callId: "post", body: { ok: true } });
    await core.sessions.append(writer, { kind: "AgentMessage", text: "Unpublished draft" });
    await core.sessions.append(writer, { kind: "UserMessage", text: "Follow up" });
    await core.sessions.append(writer, { kind: "ToolCall", callId: "fail", body: { action: "post", text: "Failed" } });
    await core.sessions.append(writer, { kind: "ToolResult", callId: "fail", body: { ok: false } });
    await core.sessions.append(writer, { kind: "AgentMessage", text: "Fallback" });
    await core.sessions.append(writer, {
      kind: "Retraction",
      targetSeq: reply.seq,
      body: { action: "edited", text: "Final version" },
    });
    await core.sessions.append(writer, { kind: "Retraction", body: { action: "deleted", ts: "100.1" } });
    const app = await deployments.create({
      ownerScopeId: scope,
      createdBy: owner,
      name: owner + "-app",
      entrypoint: "index.html",
      snapshotDir: "/snap",
      files: [
        { path: "index.html", data: owner },
        { path: "image.bin", data: binaryData },
      ],
    });
    const cron = await core.crons.create({
      owner,
      createdBy: owner,
      ownerScopeId: scope,
      title: owner,
      action: "Daily update",
      schedule: { cron: "0 9 * * *", timezone: "UTC" },
    });
    await core.crons.recordFire(cron.id, {
      fireKey: "k",
      threadRef: "t",
      firedAt: 1000,
      endedAt: 2000,
      status: "ok",
      reply: owner + " update",
    });
    return { file: file!.id, skill: skill!.id, sessionId: session.id, app: app.id, cron: cron.id };
  };
  await core.memory.capture(orgScope(), ["Team reports on Fridays"], Date.now(), undefined, {
    mode: "automatic",
    sensitivities: ["ordinary"],
  });
  const mine = await seed(alice);
  const other = await seed("bob");
  assert.equal((await manage("POST", undefined, { reads: ["invalid"] })).status, 400);
  const old = await issue();
  const token = await issue();
  const probe = (value: string) => fetch(base + "/mcp", { headers: { authorization: "Bearer " + value } });
  assert.equal((await probe(old)).status, 401);
  assert.equal((await probe(token)).status, 405);
  const connect = (token: string) =>
    createMcpClient({ url: base, auth: { mode: "bearer", token }, fetch: loopbackFetch });
  let client = connect(token);
  assert.equal((await client.listTools()).tools.length, 5);
  const read = async (name: string, input = {}) => (await client.callTool(name, input)).structuredContent;
  await assert.rejects(read("call_connector", { name: "crm_lookup", arguments: {} }));
  await assert.rejects(
    read("call_composio_tool", { accountId: "ca_" + alice, tool: tool.slug, version: tool.version, arguments: {} }),
  );
  assert.equal(executions.length, 0);
  client = connect(await issue({ executeConnectors: true }));
  const crons = (await read("list_crons"))?.crons as { title: string }[];
  assert.ok(crons.some((c) => c.title === alice) && !crons.some((c) => c.title === "bob"));
  const apps = (await read("list_web_apps"))?.apps as { id: string }[];
  assert.deepEqual(
    apps.map((a) => a.id),
    [mine.app],
  );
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
  await assert.rejects(read("call_connector", { name: "crm_lookup", arguments: { invalid: true } }), {
    result: {
      isError: true,
      content: [{ type: "text", text: "Invalid field" }],
      structuredContent: { code: "invalid_field", field: "email" },
    },
  });
  assert.deepEqual(await read("list_composio_connections"), {
    items: [{ id: "ca_" + alice, toolkit: "crm" }],
    nextCursor: null,
  });
  assert.match(JSON.stringify(await read("list_composio_tools", { toolkit: "crm" })), /CRM_GET/);
  const call = (accountId: string) =>
    read("call_composio_tool", { accountId, tool: tool.slug, version: tool.version, arguments: {} });
  await assert.rejects(call("ca_bob"), /connection_not_authorized/);
  await assert.rejects(
    read("call_composio_tool", { accountId: "ca_" + alice, tool: tool.slug, version: "latest", arguments: {} }),
    /Supply tool, accountId, a concrete version/,
  );
  assert.deepEqual((await call("ca_" + alice))?.data, { rows: 3 });
  assert.equal(executions.length, 1);
  await assert.rejects(read("get_conversation", { sessionId: mine.sessionId }));
  client = connect(await issue({ reads: ["skills"] }));
  assert.equal((await client.listTools()).tools.length, 7);
  await assert.rejects(read("search_memory", { query: "reports" }));
  const expanded = await issue({ reads: MCP_READS, executeConnectors: true });
  client = connect(expanded);
  assert.equal((await client.listTools()).tools.length, 16);
  assert.match(JSON.stringify(await read("list_files", { query: alice })), /alice.txt/);
  const first = await read("read_file", { id: mine.file });
  const second = await read("read_file", { id: mine.file, offset: first?.nextOffset });
  assert.equal(String(first?.data) + second?.data, alice.repeat(4000));
  assert.match(JSON.stringify(await read("list_skills")), /brief-alice/);
  assert.equal((await read("get_skill", { id: mine.skill }))?.body, "Check the alice report");
  const memory = JSON.stringify(await read("search_memory", { query: "reports" }));
  assert.match(memory, /alice reports/);
  assert.match(memory, /Team reports/);
  assert.doesNotMatch(memory, /bob/);
  const hits = JSON.stringify(await read("search_conversations", { query: "report" }));
  assert.ok(hits.includes(mine.sessionId) && !hits.includes(other.sessionId));
  const latest = await read("get_conversation", { sessionId: mine.sessionId, tailTurns: 2 });
  assert.ok(latest?.nextBeforeSeq);
  assert.deepEqual(
    (latest.messages as { text: string }[]).map((message) => message.text),
    ["Next task", "Published", "Follow up", "Fallback"],
  );
  const previous = await read("get_conversation", { sessionId: mine.sessionId, beforeSeq: latest.nextBeforeSeq });
  assert.deepEqual(
    (previous!.messages as { text: string }[]).map((m) => m.text),
    ["Final version"],
  );
  const writer = { sessionId: mine.sessionId };
  await core.sessions.appendMany(writer, [
    { kind: "UserMessage", text: "Long task" },
    ...Array.from({ length: TAIL_WINDOW_ENTRY_CAP }, () => ({
      kind: "AgentMessage" as const,
      variant: "narration" as const,
      text: "Working",
    })),
    { kind: "AgentMessage", text: "Long task done" },
  ]);
  const dense = await read("get_conversation", { sessionId: mine.sessionId, tailTurns: 1 });
  assert.ok(dense?.nextBeforeSeq);
  assert.deepEqual(
    (dense.messages as { text: string }[]).map((message) => message.text),
    ["Long task", "Long task done"],
  );
  assert.match(JSON.stringify(await read("list_cron_runs", { id: mine.cron })), /alice update/);
  assert.match(JSON.stringify(await read("get_web_app_source", { id: mine.app })), /index.html/);
  assert.equal((await read("get_web_app_source", { id: mine.app, path: "index.html" }))?.data, alice);
  const image = { id: mine.app, path: "image.bin" };
  const binary = await read("get_web_app_source", image);
  assert.equal(binary?.encoding, "base64");
  assert.ok(binary?.nextOffset);
  const rest = await read("get_web_app_source", { ...image, offset: binary.nextOffset, commit: binary.commit });
  assert.equal(rest?.nextOffset, null);
  assert.deepEqual(Buffer.concat([binary, rest].map((part) => Buffer.from(String(part?.data), "base64"))), binaryData);
  await assert.rejects(read("get_web_app_source", { ...image, offset: binary.nextOffset, commit: "outdated" }));

  for (const [name, args] of Object.entries({
    read_file: { id: other.file },
    get_skill: { id: other.skill },
    get_conversation: { sessionId: other.sessionId },
    list_cron_runs: { id: other.cron },
    get_web_app_source: { id: other.app },
  })) {
    await assert.rejects(read(name, args), /Not found or unavailable/);
  }
  const admin = "admin-alice";
  assert.equal(await core.app.isOrgAdmin(admin), true);
  const adminClient = connect(await issue({ reads: ["cronRuns"] }, admin));
  await assert.rejects(adminClient.callTool("list_cron_runs", { id: mine.cron }), /Not found or unavailable/);
  assert.equal(core.modelCalls.length, 0);
  assert.equal((await manage("DELETE")).status, 200);
  assert.equal((await probe(expanded)).status, 401);
});
