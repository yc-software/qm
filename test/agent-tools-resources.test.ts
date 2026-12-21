import { test } from "node:test";
import assert from "node:assert/strict";
import { Check } from "typebox/value";
import { createAgentTools, type ToolContextRef } from "../src/agent/agent-tools.ts";
import type { ToolContext } from "../src/tools/primitives.ts";
import { type ClientToolDeclaration, personalScope } from "../src/types.ts";
import { desktopComputerTool } from "../plugins/chassis/src/desktop-computer.ts";
import {
  type Emitted,
  call,
  callWith,
  clientTool,
  clientToolRef,
  connectorTool,
  fakeToolContext,
  sink,
  textOut,
  recordingRef,
} from "./support/agent-tools-fixtures.ts";

test("read passes turn cancellation through and cannot record a late success", async () => {
  const controller = new AbortController();
  const started = Promise.withResolvers<void>();
  const pending = Promise.withResolvers<{ content: string; sourceScopeId: string }>();
  const emitted: Emitted[] = [];
  const context = fakeToolContext();
  let received: AbortSignal | undefined;
  context.read = async (_path, signal) => {
    received = signal;
    started.resolve();
    return pending.promise;
  };
  const read = createAgentTools({
    current: context,
    abortSignal: controller.signal,
    emit: sink(emitted),
  }).find((t) => t.name === "files");
  const result = call(read, { action: "read", path: "notes.md" });
  await started.promise;
  controller.abort();
  pending.resolve({ content: "late data", sourceScopeId: personalScope("U1") });
  await assert.rejects(result, { name: "AbortError" });
  assert.equal(received, controller.signal);
  assert.equal(emitted.filter((e) => e.kind === "ToolResult").length, 0);
});

test("resource catalog exposes one home per operation and leaves MCP tools intact", async () => {
  const tools = createAgentTools(
    { current: fakeToolContext() },
    {
      controlTools: true,
      mcpTools: [connectorTool("search", "Search", { readOnly: true })],
    },
  );
  const names = tools.map((tool) => tool.name);
  for (const name of ["files", "apps", "skills", "subagents", "goal", "cron", "tool_search", "mcp_call"])
    assert.ok(names.includes(name));
  assert.ok(!names.includes("shop_search"));
  for (const [name, valid, invalid] of [
    ["files", { action: "write", path: "a", data: "" }, { action: "write", path: "a" }],
    ["files", { action: "read", path: "a" }, { action: "read", path: "a", data: "oops" }],
    [
      "files",
      { action: "share", id: "file-id", toScope: "org" },
      { action: "write", path: "a", data: "x", share: [{ scope: "org" }] },
    ],
    [
      "apps",
      { action: "publish", name: "demo", public: true },
      { action: "publish", name: "demo", share: [{ scope: "org", permission: "read" }] },
    ],
    ["goal", { action: "create", objective: "finish" }, { action: "get", objective: "finish" }],
    ["skills", { action: "read", name: "design" }, { action: "read", name: "design", toScope: "org" }],
  ] as const) {
    const tool = tools.find((tool) => tool.name === name)!;
    assert.ok(Check(tool.parameters, valid), JSON.stringify(valid));
    assert.match(textOut(await call(tool, invalid)), /Invalid arguments/, JSON.stringify(invalid));
  }
});

test("resource actions preserve sharing targets and file contents", async () => {
  const writes: unknown[] = [];
  const shares: unknown[] = [];
  const publicChanges: unknown[] = [];
  const tc = {
    ...fakeToolContext(),
    async write(...args: Parameters<ToolContext["write"]>) {
      writes.push(args);
    },
    async setAppPublic(id: string, isPublic: boolean) {
      publicChanges.push({ id, isPublic });
      return { id, name: id, public: isPublic };
    },
    async shareArtifact(req: Parameters<ToolContext["shareArtifact"]>[0]) {
      shares.push(req);
      return { ok: false as const, code: "forbidden" as const, message: "not the owner" };
    },
  };
  const tools = createAgentTools({ current: tc }, { controlTools: true });
  const files = tools.find((tool) => tool.name === "files")!;
  await call(files, { action: "write", path: "notes", data: "" });
  const pathShare = { action: "share", path: "notes", scope: "org", sandbox_id: "sb1" };
  assert.ok(Check(files.parameters, pathShare));
  const rejected = await call(files, pathShare);
  assert.match(textOut(rejected), /upload a sandbox path with the helper from GET \/v1\/files\/upload-client first/);
  assert.deepEqual(writes, [["notes", "", undefined]]);
  const invalidAppShare = { action: "share", id: "app", toScope: "org", unknown: true };
  const apps = tools.find((tool) => tool.name === "apps")!;
  assert.ok(Check(apps.parameters, invalidAppShare));
  assert.match(textOut(await call(apps, invalidAppShare)), /Invalid arguments/);
  assert.deepEqual(shares, []);
  for (const [name, type, action] of [
    ["files", "file", "share"],
    ["apps", "deploy", "share"],
    ["skills", "skill", "share"],
    ["cron", "cron", "share"],
  ]) {
    const result = await call(
      tools.find((tool) => tool.name === name),
      { action, id: "artifact", toScope: "Bob" },
    );
    assert.match(textOut(result), /not the owner/);
    assert.deepEqual(shares.at(-1), { type, id: "artifact", recipient: "Bob" });
  }
  const publicResult = await call(
    tools.find((tool) => tool.name === "apps"),
    {
      action: "share",
      id: "artifact",
      public: true,
    },
  );
  assert.match(textOut(publicResult), /anyone with the link/);
  assert.deepEqual(publicChanges, [{ id: "artifact", isPublic: true }]);
  await call(
    tools.find((tool) => tool.name === "apps"),
    {
      action: "share",
      id: "artifact",
      email: "guest@example.com",
    },
  );
  assert.deepEqual(shares.at(-1), { type: "deploy", id: "artifact", email: "guest@example.com" });

  const before = writes.length;
  await call(files, { action: "read", path: "notes", data: "unexpected" });
  await call(files, { action: "write", path: "notes" });
  assert.equal(writes.length, before);
});

test("a files read approval cannot authorize writes or sharing", async () => {
  const ref: ToolContextRef = {
    current: fakeToolContext(),
    pendingApprovals: [],
    toolApprovalGate: (identity) => identity === "files:read",
  };
  const files = createAgentTools(ref).find((tool) => tool.name === "files")!;
  assert.equal(textOut(await call(files, { action: "read", path: "a.txt" })), "data");
  for (const params of [
    { action: "write", path: "a.txt", data: "new" },
    { action: "share", path: "a.txt", scope: "org" },
  ]) {
    ref.pausedOnApproval = false;
    assert.match(textOut(await call(files, params)), /needs human approval/);
    assert.equal(ref.pendingApprovals!.at(-1)!.approvalKey, `tool:files:${params.action}`);
  }
});

test("files share preserves artifact IDs, recipient resolution and authorization failures", async () => {
  const requests: unknown[] = [];
  const tc = {
    ...fakeToolContext(),
    async shareArtifact(req: Parameters<ToolContext["shareArtifact"]>[0]) {
      requests.push(req);
      return { ok: false as const, code: "forbidden" as const, message: "not the owner" };
    },
  };
  const files = createAgentTools({ current: tc }, { controlTools: true }).find((tool) => tool.name === "files")!;
  assert.match(
    textOut(await call(files, { action: "share", id: "file-artifact", toScope: "Bob", permission: "write" })),
    /not the owner/,
  );
  assert.deepEqual(requests, [{ type: "file", id: "file-artifact", recipient: "Bob", permission: "write" }]);
  for (const params of [
    { action: "share", path: "notes", scope: "org", id: "file-artifact", toScope: "Bob" },
    { action: "share", id: "file-artifact" },
  ])
    assert.match(textOut(await call(files, params)), /Invalid arguments/);
  assert.equal(requests.length, 1);
});

test("command and management call traces preserve purpose", async () => {
  const calls: Record<string, unknown>[] = [];
  const ref: ToolContextRef = {
    current: fakeToolContext(),
    scopeLabel: personalScope("U1"),
    emit: async (event) => {
      if (event.kind === "ToolCall") calls.push(event.body ?? {});
      return undefined;
    },
  };
  const tools = createAgentTools(ref);
  for (const [name, params] of [
    ["execute", { command: "pwd" }],
    ["sandbox", { action: "status" }],
    ["execute", { command: "echo ready", background: true }],
    ["execute", { command: "pwd", scope: "scratch" }],
    ["sandbox", { action: "exec" }],
  ] as const)
    await call(
      tools.find((t) => t.name === name),
      { ...params, purpose: "Inspect demo workspace" },
    );
  assert.equal(calls.length, 5);
  assert.ok(calls.every((entry) => entry.purpose === "Inspect demo workspace"));
});

test("declared client tools follow qm's own tools, in name order whatever the declaration order", () => {
  const core = createAgentTools({ current: fakeToolContext() }).map((t) => t.name);
  const names = (declared: ClientToolDeclaration[]) =>
    createAgentTools({ current: fakeToolContext() }, { clientTools: declared }).map((t) => t.name);
  const forward = names([clientTool("ui__get_selection"), clientTool("ui__highlight_rows")]);
  const reversed = names([clientTool("ui__highlight_rows"), clientTool("ui__get_selection")]);
  assert.deepEqual(forward, [...core, "ui__get_selection", "ui__highlight_rows"]);
  assert.deepEqual(reversed, forward, "the tools array is stable from one turn to the next");
});

test("a client tool records the call, waits for the page, and returns its answer as screened external data", async () => {
  const { store, emitted, ref } = clientToolRef();
  const screened: Array<{ tool: string; provenance: string; source?: string }> = [];
  ref.screenToolResult = async ({ tool, provenance, source }) => {
    screened.push({ tool, provenance, ...(source ? { source } : {}) });
    return { outcome: "allow" };
  };
  const tool = createAgentTools(ref, { clientTools: [clientTool("ui__get_selection")] }).find(
    (t) => t.name === "ui__get_selection",
  );
  const pending = call(tool, { note: "hi" }) as Promise<{ content: Array<{ text: string }>; details: unknown }>;
  await store.send("run-1", {
    kind: "client_result",
    callId: "t",
    result: { content: "rows 3-5 selected", structured: { rows: [3, 4, 5] } },
  });
  const ret = await pending;
  assert.equal(ret.content[0]?.text, "rows 3-5 selected");
  assert.deepEqual(ret.details, { structured: { rows: [3, 4, 5] } });
  const toolCall = emitted.find((e) => e.kind === "ToolCall")!;
  assert.deepEqual(
    { tool: toolCall.tool, callId: toolCall.callId, body: toolCall.body },
    { tool: "ui__get_selection", callId: "t", body: { client: true, args: { note: "hi" } } },
  );
  const toolResult = emitted.find((e) => e.kind === "ToolResult")!;
  assert.equal(toolResult.isError, false);
  assert.equal(toolResult.text, "rows 3-5 selected");
  assert.deepEqual(screened, [{ tool: "ui__get_selection", provenance: "external", source: "client page" }]);
});

test("a client tool passes the page's isError through to the model", async () => {
  const { store, emitted, ref } = clientToolRef();
  await store.send("run-1", {
    kind: "client_result",
    callId: "t",
    result: { content: "no rows match", isError: true },
  });
  const [tool] = createAgentTools(ref, { clientTools: [clientTool("ui__highlight_rows")] }).slice(-1);
  const ret = (await call(tool, {})) as { content: Array<{ text: string }> };
  assert.equal(ret.content[0]?.text, "no rows match");
  assert.equal(emitted.find((e) => e.kind === "ToolResult")!.isError, true);
});

test("a client tool times out with an error the model can act on", async () => {
  const { emitted, ref } = clientToolRef();
  const [tool] = createAgentTools(ref, { clientTools: [clientTool("ui__get_selection", 30)] }).slice(-1);
  const ret = (await call(tool, {})) as { content: Array<{ text: string }> };
  assert.equal(ret.content[0]?.text, "The page didn't respond in time. It may have been closed or navigated away.");
  const toolResult = emitted.find((e) => e.kind === "ToolResult")!;
  assert.equal(toolResult.isError, true);
  assert.equal(toolResult.body.timedOut, true);
});

test("a client tool stops waiting when the turn is cancelled", async () => {
  const { emitted, cancel, ref } = clientToolRef();
  const [tool] = createAgentTools(ref, { clientTools: [clientTool("ui__get_selection", 60_000)] }).slice(-1);
  const pending = call(tool, {}) as Promise<{ content: Array<{ text: string }> }>;
  cancel.abort();
  const ret = await pending;
  assert.match(ret.content[0]?.text ?? "", /cancelled/);
  assert.equal(emitted.find((e) => e.kind === "ToolResult")!.body.cancelled, true);
});

test("desktop runs sandboxed calls directly and an unsandboxed call only once the person approves it", async () => {
  const sent: unknown[] = [];
  const awaitClientResult = async (...args: unknown[]) => (sent.push(args[4]), { content: "done" });
  const known = new Map<string | undefined, { id: string; name: string; implied?: true }>();
  const desktopInstallation = async (machine?: string) => known.get(machine);
  const ref: ToolContextRef = {
    current: { ...fakeToolContext(), awaitClientResult, desktopInstallation },
    pendingApprovals: [],
  };
  const desktop = () => createAgentTools(ref, { clientTools: [desktopComputerTool] }).find((t) => t.name === "desktop");
  const unsandboxed = { code: 'await computer.run("git push")', unsandboxed: true };
  const asking = { ...unsandboxed, purpose: "Push" };
  for (const params of [{ code: "1" }, asking]) await call(desktop(), params);
  const [card] = ref.pendingApprovals!;
  assert.deepEqual([card!.purpose, card!.call!.input, sent], ["Push", unsandboxed, [{ code: "1" }]]);
  assert.deepEqual(
    [card!.grant, card!.grantModes],
    [
      { key: "tool-grant:desktop:unsandboxed", covers: "Unsandboxed commands on your Mac" },
      { session: true, always: false },
    ],
    "with no known Mac, unsandboxed commands can be allowed for a session, never for good",
  );
  const studio = { id: "m2", name: "Studio" };
  known.set("m2", studio).set(undefined, { ...studio, implied: true });
  for (const machine of ["m1", "m2", undefined]) await call(desktop(), { ...asking, ...(machine && { machine }) });
  const grant = {
    key: "tool-grant:desktop:unsandboxed:m2",
    covers: "Unsandboxed commands on Studio",
    caution: "These commands have full access to your files and the network.",
  };
  const always = [grant, { session: true, always: true }, "m2"];
  assert.deepEqual(
    ref.pendingApprovals!.slice(1).map((p) => [p.grant, p.grantModes, p.call!.input.machine]),
    [[undefined, { session: false, always: false }, "m1"], always, always],
    "a known Mac, named or implied, is offered Always by name with its caution and pinned; an unknown one asks once",
  );
  ref.toolApprovalGate = (_identity, key) => key === card!.approvalKey;
  assert.deepEqual(
    [textOut(await call(desktop(), unsandboxed)), sent],
    ["done", [{ code: "1" }, unsandboxed]],
    "a call approved as written runs as written",
  );
  ref.toolApprovalGate = (_identity, _key, offer) => offer?.key === grant.key;
  await call(desktop(), unsandboxed);
  assert.deepEqual(sent[2], { ...unsandboxed, machine: "m2" }, "a standing grant runs the call on its Mac alone");
  known.clear();
  assert.equal(
    textOut(await call(desktop(), { ...unsandboxed, machine: "m2" })),
    "done",
    "its grant holds once the Mac is no longer known",
  );
});

test("a desktop folder grant covers later calls with any code for the same folder and command prefix on one Mac", async () => {
  const sent: unknown[] = [];
  const awaitClientResult = async (...args: unknown[]) => (sent.push(args[4]), { content: "done" });
  const desktopInstallation = async () => ({ id: "m2", name: "Studio", implied: true as const });
  const ref: ToolContextRef = {
    current: { ...fakeToolContext(), awaitClientResult, desktopInstallation },
    pendingApprovals: [],
  };
  const desktop = () => createAgentTools(ref, { clientTools: [desktopComputerTool] }).find((t) => t.name === "desktop");
  const scoped = { folder: "/repo", commandPrefix: "npm test", purpose: "Test" };
  await call(desktop(), { code: "1", ...scoped });
  await call(desktop(), { code: "2", folder: "/repo", purpose: "Edit" });
  const [prefixed, folderOnly] = ref.pendingApprovals!;
  assert.deepEqual(
    [prefixed!.grant, prefixed!.grantModes, folderOnly!.grant!.key],
    [
      {
        key: 'tool-grant:desktop:folder:["/repo","npm test"]:m2',
        covers:
          'Sandboxed commands starting with "npm test" that change files in /repo and reach the network on Studio',
      },
      { session: true, always: true },
      'tool-grant:desktop:folder:"/repo":m2',
    ],
  );
  assert.match(prefixed!.reason, /`npm test` commands .* change files in \/repo and reach the network/);
  ref.toolApprovalGate = (_identity, _key, offer) => offer?.key === prefixed!.grant!.key;
  assert.equal(textOut(await call(desktop(), { code: "3", folder: "/repo", commandPrefix: "npm test" })), "done");
  assert.deepEqual(sent, [{ code: "3", folder: "/repo", commandPrefix: "npm test", machine: "m2" }]);
});

test("core tools carry retrySafe while client tools cannot advertise automatic replay", async () => {
  const { emitted, ref } = recordingRef();
  const tools = createAgentTools(ref, {
    controlTools: true,
    clientTools: [
      { name: "page_state", description: "Read page state", inputSchema: { type: "object", properties: {} } },
    ],
  });
  for (const tool of tools) {
    const schema = tool.parameters as { properties?: Record<string, { type?: string }>; required?: string[] };
    assert.equal(
      schema.properties?.retrySafe?.type,
      tool.name === "page_state" ? undefined : "boolean",
      `${tool.name} retry policy`,
    );
    assert.ok(!schema.required?.includes("retrySafe"), `${tool.name} keeps retrySafe optional`);
  }
  const history = tools.find((t) => t.name === "history")!;
  assert.ok(Check(history.parameters, { query: "budget", retrySafe: true }));

  await callWith(history, "safe", { query: "budget", retrySafe: true });
  await callWith(history, "unsafe", { seq: 3, retrySafe: false });
  await callWith(history, "unmarked", { seq: 3 });

  const calls = emitted.filter((e) => e.kind === "ToolCall");
  assert.deepEqual(
    calls.map((e) => ({ tool: e.tool, callId: e.callId, ...e.body })),
    [
      {
        tool: "history",
        query: "budget",
        callId: "safe",
        retrySafe: true,
        rerun: { tool: "history", input: { query: "budget" } },
      },
      { tool: "history", seq: 3, callId: "unsafe", retrySafe: false },
      { tool: "history", seq: 3, callId: "unmarked" },
    ],
  );
  assert.equal(emitted.filter((e) => e.kind === "ToolResult").length, 3);
  assert.doesNotMatch(
    JSON.stringify(emitted.filter((e) => e.kind === "ToolResult")),
    /retrySafe/,
    "the flag never reaches the tool body or its result",
  );
});
