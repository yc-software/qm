import { test } from "node:test";
import assert from "node:assert/strict";
import { Check } from "typebox/value";
import { createAgentTools, type ToolContextRef } from "../src/agent/agent-tools.ts";
import { NeedsApproval, type ToolContext } from "../src/tools/primitives.ts";
import { approvalDecisionMessage, approvalMessage } from "../src/slack/approval-cards.ts";
import { personalScope } from "../src/types.ts";
import { type Emitted, call, fakeToolContext, sink, textOut } from "./support/agent-tools-fixtures.ts";

function guestLoad(ioFull60: number, load1: number) {
  return { ioFull60, sampledAt: 0, load1, memUsedMb: 1024, memTotalMb: 4096, diskUsedGb: 10, diskTotalGb: 100 };
}

test("sandbox manages the box out-of-band instead of running a command", async () => {
  const restarted: number[] = [];
  const tc = {
    ...fakeToolContext(),
    restartComputer: async () => {
      restarted.push(1);
    },
    computerStatus: async () => ({
      machine: "healthy",
      provisioned: true,
      guestResponsive: false,
      probeError:
        "fetch failed <- Error ERR_HTTP2_GOAWAY_SESSION: New streams cannot be created after receiving a GOAWAY",
    }),
  };
  const ref: ToolContextRef = { current: tc, emit: async () => undefined, scopeLabel: personalScope("U1") };
  const execute = createAgentTools(ref).find((t) => t.name === "sandbox")!;

  const status = (await call(execute, { action: "status", purpose: "p" })) as {
    content: Array<{ text?: string }>;
  };
  assert.match(
    status.content[0]!.text!,
    /machine: healthy; shell: NOT answering \(fetch failed <- Error ERR_HTTP2_GOAWAY_SESSION/,
    "the probe's real cause reaches the agent instead of a bare verdict",
  );

  const restart = (await call(execute, { action: "restart", purpose: "p" })) as {
    content: Array<{ text?: string }>;
  };
  assert.equal(restarted.length, 1);
  assert.match(restart.content[0]!.text!, /restarting/i);

  ref.current = {
    ...tc,
    restartComputer: async () => {
      throw new Error("this computer's substrate (local) does not support restarting the computer");
    },
  };
  const err = (await call(execute, { action: "restart", purpose: "p" })) as {
    content: Array<{ text?: string }>;
  };
  assert.match(err.content[0]!.text!, /does not support restarting/);
});

test("sandbox advertises available management actions", async () => {
  const ref: ToolContextRef = {
    current: fakeToolContext(),
    emit: async () => undefined,
    scopeLabel: personalScope("U1"),
  };
  const tools = createAgentTools(ref);
  const sandbox = tools.find((t) => t.name === "sandbox")!;
  const properties = (sandbox.parameters as { properties: Record<string, { enum?: string[] }> }).properties;
  assert.deepEqual(properties.action!.enum, ["status", "restart", "list", "create", "set_default", "retire"]);
  assert.ok(tools.some((t) => t.name === "execute"));
  assert.ok(tools.some((t) => t.name === "background"));
  const execute = tools.find((t) => t.name === "execute")!;
  assert.equal("computer" in (execute.parameters as { properties: object }).properties, false);
  assert.equal("to" in (execute.parameters as { properties: object }).properties, false);
  const botSandbox = createAgentTools(ref, { botActor: true }).find((t) => t.name === "sandbox")!;
  assert.match(
    textOut(await call(botSandbox, { action: "set_default", sandbox_id: "sb-1", purpose: "p" })),
    /unknown action `set_default` \(use one of status, restart, list, create, retire\)/,
  );
});

test("sandbox creation and default routing remain independent", async () => {
  const calls: unknown[] = [];
  const ref: ToolContextRef = {
    current: {
      ...fakeToolContext(),
      async sandboxResources(action, input) {
        calls.push({ action, input });
        return { ok: true };
      },
    },
  };
  const sandbox = createAgentTools(ref).find((t) => t.name === "sandbox")!;
  await call(sandbox, { action: "create", backend: "modal", name: "analysis", purpose: "p" });
  assert.deepEqual(calls, [{ action: "create", input: { backend: "modal", name: "analysis", sandboxId: undefined } }]);
  await call(sandbox, { action: "set_default", sandbox_id: null, purpose: "p" });
  assert.deepEqual(calls[1], { action: "default", input: { backend: undefined, name: undefined, sandboxId: null } });
  await call(sandbox, { action: "create", backend: "modal", persona: true, purpose: "p" });
  assert.equal((calls[2] as { input: { persona?: boolean } }).input.persona, true);
  assert.match(
    textOut(await call(sandbox, { action: "list", sandbox_id: null, backend: "", name: "", purpose: "p" })),
    /list doesn't take `sandbox_id`, `backend`, `name`; omit them/,
  );
  assert.match(
    textOut(await call(sandbox, { action: "status", sandbox_id: null, purpose: "p" })),
    /`sandbox_id: null` only clears the default/,
  );
});

test("sandbox management preserves approval handling", async () => {
  const ref: ToolContextRef = {
    current: {
      ...fakeToolContext(),
      async restartComputer() {
        throw new NeedsApproval("restart", "restart requested", "approval");
      },
    },
    pendingApprovals: [],
  };
  const sandbox = createAgentTools(ref).find((t) => t.name === "sandbox")!;
  assert.match(
    textOut(await call(sandbox, { action: "restart", purpose: "Recover the shell" })),
    /needs human approval/,
  );
  assert.equal(ref.pausedOnApproval, true);
  assert.equal(ref.pendingApprovals![0]!.purpose, "Recover the shell");
});

test("computer status surfaces list-view disagreement and guest pressure", async () => {
  const tc = {
    ...fakeToolContext(),
    computerStatus: async () => ({
      machine: "healthy",
      listed: "cold",
      guestResponsive: true,
      load: guestLoad(86.14, 30.78),
    }),
    restartComputer: async () => {},
  };
  const ref: ToolContextRef = { current: tc, emit: async () => undefined, scopeLabel: personalScope("U1") };
  const execute = createAgentTools(ref).find((t) => t.name === "sandbox")!;
  const status = (await call(execute, { action: "status", purpose: "p" })) as {
    content: Array<{ text?: string }>;
  };
  assert.match(status.content[0]!.text!, /machine: healthy \(listed: cold\)/);
  assert.match(status.content[0]!.text!, /io pressure: 86\.14%; load 30\.78, memory 1024\/4096 MiB, disk 10\/100 GiB/);
});

test("computer status exposes paused lifecycle and recovery deadlines without claiming a failed shell", async () => {
  const ref: ToolContextRef = {
    current: {
      ...fakeToolContext(),
      computerStatus: async () => ({
        machine: "e2b sandbox",
        provisioned: true,
        guestResponsive: false,
        lifecycleState: "paused",
        expiresAtMs: Date.parse("2026-09-10T00:00:00Z"),
        recovery: {
          strategy: "provider_pause",
          checkpointId: "checkpoint-1",
          checkpointAtMs: Date.parse("2026-09-09T00:00:00Z"),
          checkpointExpiresAtMs: Date.parse("2026-10-09T00:00:00Z"),
          state: "failed",
          error: "resume failed; retry required",
        },
      }),
    },
    emit: async () => undefined,
    scopeLabel: personalScope("U1"),
  };
  const execute = createAgentTools(ref).find((t) => t.name === "sandbox")!;
  const out = (await call(execute, { action: "status", purpose: "p" })) as {
    content: Array<{ text?: string }>;
  };
  const output = out.content[0]!.text!;
  assert.match(output, /shell: paused \(not probed\)/);
  assert.doesNotMatch(output, /NOT answering/);
  for (const expected of [
    "lifecycle: paused",
    "machine expires: 2026-09-10T00:00:00.000Z",
    "recovery strategy: provider_pause",
    "recovery state: failed",
    "checkpoint: checkpoint-1",
    "checkpoint captured: 2026-09-09T00:00:00.000Z",
    "checkpoint expires: 2026-10-09T00:00:00.000Z",
    "recovery error: resume failed; retry required",
  ])
    assert.ok(output.includes(expected), expected);
});

test("an exec under io pressure carries a [pressure] warning; a calm one doesn't", async () => {
  const pressured = {
    ...fakeToolContext(),
    execute: async () => ({
      stdout: "ok",
      stderr: "",
      code: 0,
      timedOut: false,
      load: guestLoad(62.4, 12),
    }),
  };
  const ref: ToolContextRef = { current: pressured, emit: async () => undefined, scopeLabel: personalScope("U1") };
  const [execute] = createAgentTools(ref);
  const hot = (await call(execute, { command: "echo ok", purpose: "p" })) as { content: Array<{ text?: string }> };
  assert.match(hot.content[0]!.text!, /\[pressure\] .*io 62\.4%/);

  ref.current = {
    ...pressured,
    execute: async () => ({
      stdout: "ok",
      stderr: "",
      code: 0,
      timedOut: false,
      load: guestLoad(2, 0.5),
    }),
  };
  const calm = (await call(execute, { command: "echo ok", purpose: "p" })) as { content: Array<{ text?: string }> };
  assert.doesNotMatch(calm.content[0]!.text!, /\[pressure\]/);
});

test("sandbox management and explicit execution preserve independent target arguments", async () => {
  const sink: { lastExecOpts?: Parameters<ToolContext["execute"]>[1] } = {};
  const operations: unknown[] = [];
  const tc: ToolContext = {
    ...fakeToolContext(sink),
    sandboxResources: async (action, input) => {
      operations.push({ action, input });
      return { ok: true };
    },
  };
  const tools = createAgentTools({ current: tc, emit: async () => undefined, scopeLabel: personalScope("U1") });
  const sandbox = tools.find((t) => t.name === "sandbox")!;
  await call(sandbox, { action: "create", backend: "modal", name: "build", purpose: "p" });
  await call(sandbox, { action: "set_default", sandbox_id: null, purpose: "p" });
  await call(
    tools.find((t) => t.name === "execute")!,
    { command: "pwd", sandbox_id: "box-a", purpose: "p" },
  );
  assert.deepEqual(operations, [
    { action: "create", input: { backend: "modal", name: "build", sandboxId: undefined } },
    { action: "default", input: { backend: undefined, name: undefined, sandboxId: null } },
  ]);
  assert.equal(sink.lastExecOpts?.sandboxId, "box-a");
});

test("sandbox offers memory_gib only when a configured provider sizes memory, and names those providers", async () => {
  const schema = (memorySizedBackends?: string[]) =>
    createAgentTools(
      { current: fakeToolContext(), emit: async () => undefined, scopeLabel: personalScope("U1") },
      memorySizedBackends ? { memorySizedBackends } : {},
    ).find((t) => t.name === "sandbox")!.parameters as { properties: Record<string, { description?: string }> };
  assert.equal(schema().properties.memory_gib, undefined);
  assert.equal(schema([]).properties.memory_gib, undefined);
  assert.match(schema(["porter", "modal"]).properties.memory_gib?.description ?? "", /porter, modal only/);
});

test("sandbox memory_gib reaches create and restart only", async () => {
  const operations: unknown[] = [];
  const restarts: unknown[][] = [];
  const tc: ToolContext = {
    ...fakeToolContext(),
    sandboxResources: async (action, input) => {
      operations.push({ action, input });
      return { ok: true };
    },
    restartComputer: async (...args) => {
      restarts.push(args);
    },
  };
  const tools = createAgentTools(
    { current: tc, emit: async () => undefined, scopeLabel: personalScope("U1") },
    { memorySizedBackends: ["porter"] },
  );
  const sandbox = tools.find((t) => t.name === "sandbox")!;
  await call(sandbox, { action: "create", backend: "porter", name: "big", memory_gib: 6, purpose: "p" });
  await call(sandbox, { action: "restart", sandbox_id: "box-a", memory_gib: 8, purpose: "p" });
  await call(sandbox, { action: "retire", sandbox_id: "box-a", memory_gib: 8, purpose: "p" });
  assert.deepEqual(operations, [
    { action: "create", input: { backend: "porter", name: "big", sandboxId: undefined, memoryGb: 6 } },
  ]);
  assert.deepEqual(restarts, [["box-a", 8]]);
});

test("sandbox offers image only when images are configured and passes it to create", async () => {
  const operations: unknown[] = [];
  const tools = (sandboxImages?: string[]) =>
    createAgentTools(
      {
        current: {
          ...fakeToolContext(),
          sandboxResources: async (action, input) => {
            operations.push({ action, input });
            return { ok: true };
          },
        },
        emit: async () => undefined,
        scopeLabel: "personal:U1",
      },
      sandboxImages ? { sandboxImages } : {},
    ).find((t) => t.name === "sandbox")!;
  const imageSchema = (sandbox: ReturnType<typeof tools>) =>
    (sandbox.parameters as { properties: Record<string, { enum?: string[] }> }).properties.image;
  assert.equal(imageSchema(tools()), undefined);
  assert.deepEqual(imageSchema(tools(["toolchain"]))?.enum, ["toolchain"]);
  await call(tools(["toolchain"]), { action: "create", backend: "e2b", name: "dev", image: "toolchain", purpose: "p" });
  assert.deepEqual(operations, [
    { action: "create", input: { backend: "e2b", name: "dev", sandboxId: undefined, image: "toolchain" } },
  ]);
});

test("execute and background dispatch every process action and preserves cursors, signals, targets and watches", async () => {
  const calls: Array<{ method: string; args: unknown[] }> = [];
  const entries: Array<Record<string, unknown>> = [];
  const screens: Array<{ tool: string; provenance: string }> = [];
  const tc = new Proxy(fakeToolContext(), {
    get(target, key, receiver) {
      const value = Reflect.get(target, key, receiver);
      if (typeof key !== "string" || !key.startsWith("background") || typeof value !== "function") return value;
      return (...args: unknown[]) => {
        calls.push({ method: key, args });
        return Reflect.apply(value, target, args);
      };
    },
  });
  const tools = createAgentTools({
    current: tc,
    scopeLabel: personalScope("U1"),
    emit: async (entry) => {
      entries.push({ ...entry.body, tool: entry.tool });
      return undefined;
    },
    screenToolResult: async ({ tool, provenance }) => {
      screens.push({ tool, provenance });
      return { outcome: "allow" };
    },
  });
  const actions = [
    {
      background: true,
      command: "npm test",
      purpose: "Run background tests",
      sandbox_id: "box-a",
      timeout_seconds: 123,
      credentials: ["test-login"],
    },
    { action: "poll", process_id: "bg-1", since_cursor: 7, wait_seconds: 2, max_bytes: 99 },
    { action: "send_input", process_id: "bg-1", data: "yes\n" },
    { action: "stop", process_id: "bg-1", signal: "INT" },
    { action: "list" },
    {
      action: "watch",
      process_id: "bg-1",
      since_cursor: 18,
      pattern: "FAILED",
      instructions: "Report failures",
    },
    { action: "unwatch", monitor_id: "mon-1" },
  ];
  for (const action of actions)
    assert.doesNotMatch(
      textOut(
        await call(
          tools.find((t) => t.name === ("background" in action ? "execute" : "background")),
          action,
        ),
      ),
      /\[error\]/,
    );
  assert.deepEqual(calls, [
    {
      method: "backgroundStart",
      args: [
        "npm test",
        { purpose: "Run background tests", ttlSeconds: 123, sandboxId: "box-a", credentials: ["test-login"] },
      ],
    },
    { method: "backgroundPoll", args: ["bg-1", { sinceCursor: 7, waitSeconds: 2, maxBytes: 99 }] },
    { method: "backgroundWrite", args: ["bg-1", "yes\n"] },
    { method: "backgroundStop", args: ["bg-1", "INT"] },
    { method: "backgroundList", args: [] },
    {
      method: "backgroundWatch",
      args: ["bg-1", { instructions: "Report failures", pattern: "FAILED", sinceCursor: 18 }],
    },
    { method: "backgroundUnwatch", args: ["mon-1"] },
  ]);
  assert.deepEqual(
    entries.map((e) => [e.tool, e.action]),
    actions.flatMap((a) => [
      ["background" in a ? "execute" : "background", a.action],
      ["background" in a ? "execute" : "background", a.action],
    ]),
  );
  assert.deepEqual(
    screens.map((s) => s.tool),
    ["execute", ...Array(6).fill("background")],
  );
  assert.deepEqual(
    screens.slice(0, 2).map((s) => s.provenance),
    ["external", "external"],
  );
});

test("only execute advertises command starts and sandbox is lifecycle-only", async () => {
  let dispatched = 0;
  const current = {
    ...fakeToolContext(),
    execute: async () => {
      dispatched++;
      throw new Error("must not execute");
    },
    backgroundStart: async () => {
      dispatched++;
      throw new Error("must not start");
    },
  };
  const tools = createAgentTools({ current });
  const execute = tools.find((t) => t.name === "execute")!;
  const sandbox = tools.find((t) => t.name === "sandbox")!;
  const background = tools.find((t) => t.name === "background")!;
  for (const detached of [false, true])
    assert.equal(
      Check(execute.parameters, {
        command: "pwd",
        purpose: "Check computer",
        sandbox_id: "box-a",
        background: detached,
      }),
      true,
    );
  for (const tool of [sandbox, background])
    assert.equal("command" in (tool.parameters as { properties: object }).properties, false);
  for (const input of [{ scope: "scratch" }, { scope: "#room" }, { sandbox_id: null }])
    assert.match(
      textOut(
        await call(execute, { command: "forbidden", purpose: "Test invalid routing", background: true, ...input }),
      ),
      /background jobs require|invalid execute arguments/,
    );
  assert.equal(dispatched, 0);
});

test("execute preserves routing, credentials, abort and external output provenance", async () => {
  const sink: { lastExecOpts?: Parameters<ToolContext["execute"]>[1] } = {};
  const abort = new AbortController();
  const screens: unknown[] = [];
  const tool = createAgentTools({
    current: fakeToolContext(sink),
    abortSignal: abort.signal,
    screenToolResult: async ({ tool, provenance }) => {
      screens.push([tool, provenance]);
      return { outcome: "allow" };
    },
  }).find((t) => t.name === "execute")!;
  for (const [scope, route] of [
    ["scoped", {}],
    ["scratch", { scratch: true }],
  ] as const) {
    await call(tool, {
      scope,
      command: "pwd",
      purpose: "verify routing",
      timeout_seconds: 12,
      credentials: ["git"],
    });
    assert.deepEqual(sink.lastExecOpts, { ...route, timeoutSeconds: 12, credentials: ["git"], signal: abort.signal });
  }
  assert.deepEqual(
    screens,
    Array.from({ length: 2 }, () => ["execute", "external"]),
  );
});

test("execute and process approvals preserve intent and action identity", async () => {
  for (const background of [false, true]) {
    const entries: Array<Record<string, unknown>> = [];
    const tc = fakeToolContext();
    tc.execute = tc.backgroundStart = async () => {
      throw new NeedsApproval("danger", "Review this", "approval", undefined, "sandbox:synthetic", {
        session: false,
        always: false,
      });
    };
    const ref: ToolContextRef = {
      current: tc,
      pendingApprovals: [],
      scopeLabel: personalScope("U1"),
      emit: async (entry) => {
        entries.push({ ...entry.body, tool: entry.tool });
        return undefined;
      },
    };
    const tool = createAgentTools(ref).find((t) => t.name === "execute")!;
    assert.match(
      textOut(await call(tool, { background, command: "danger", purpose: "Verify protected operation" })),
      /needs human approval/,
    );
    assert.equal(ref.pausedOnApproval, true);
    assert.equal(ref.pendingApprovals?.[0]?.command, "danger");
    assert.ok(entries.every((e) => e.tool === "execute"));
    assert.equal(ref.pendingApprovals?.[0]?.purpose, "Verify protected operation");
    assert.deepEqual(ref.pendingApprovals?.[0]?.grantModes, { session: false, always: false });
  }
});

test("execute keeps strict approval and quarantined output associated with the called action", async () => {
  const entries: Array<Record<string, unknown>> = [];
  const ref: ToolContextRef = {
    current: fakeToolContext(),
    pendingApprovals: [],
    scopeLabel: personalScope("U1"),
    emit: async (entry) => {
      entries.push({ ...entry.body, tool: entry.tool });
      return undefined;
    },
    toolApprovalGate: () => false,
  };
  const tool = createAgentTools(ref).find((t) => t.name === "execute")!;
  await call(tool, { background: true, command: "test", purpose: "Run background tests" });
  assert.equal(ref.pendingApprovals?.[0]?.approvalKey, "tool:execute");
  assert.deepEqual(
    entries.map((e) => [e.tool, e.action]),
    [
      ["execute", undefined],
      ["execute", undefined],
    ],
  );
  ref.toolApprovalGate = () => true;
  ref.pausedOnApproval = false;
  ref.screenToolResult = async () => ({ outcome: "quarantine", reason: "untrusted output" });
  entries.length = 0;
  const result = await call(tool, { command: "cat untrusted.txt", purpose: "inspect input" });
  assert.match(textOut(result), /quarantined/);
  assert.equal(entries[1]?.tool, "execute");
  assert.equal(entries[1]?.action, undefined);
  assert.equal(entries[1]?.quarantined, true);
});

test("strict approval records carry the gated call's redacted arguments", async () => {
  const ref: ToolContextRef = {
    current: fakeToolContext(),
    pendingApprovals: [],
    scopeLabel: personalScope("U1"),
    toolApprovalGate: () => false,
  };
  const tool = createAgentTools(ref).find((t) => t.name === "execute")!;
  await call(tool, { command: "ls /tmp", purpose: "Run test command" });
  await call(tool, { command: "curl --token s3cr3t-value https://example.com", purpose: "Run test command" });
  await call(tool, { command: "env", api_key: "k3y-value", purpose: "Run test command" });
  const code = createAgentTools(ref).find((t) => t.name === "code")!;
  await call(code, { action: "write", path: "sample.txt", content: "sample\u0000end" });
  const [a, b, c, d] = ref.pendingApprovals!;
  assert.equal(a?.command, b?.command);
  assert.equal(d?.incompleteInput, "serialization");
  for (const [pending, name] of [
    [b, "execute"],
    [c, "execute"],
    [d, "code"],
  ] as const) {
    assert.ok(pending);
    assert.deepEqual(pending.strictToolGrant, { tool: name });
    const receipt = approvalDecisionMessage([pending], { decision: "deny", state: "done" });
    assert.equal(receipt.text, `Declined · ${name}`);
    assert.equal((receipt.blocks[0] as any).elements[0].text, receipt.text);
  }
  assert.equal(b?.incompleteInput, "secret_pattern");
  assert.equal(c?.incompleteInput, "sensitive_key");
  assert.match(a?.summary ?? "", /ls \/tmp/);
  assert.match(b?.summary ?? "", /curl --token <redacted>/);
  assert.doesNotMatch(b?.summary ?? "", /s3cr3t-value/);
  assert.doesNotMatch(c?.summary ?? "", /k3y-value/);
});

test("strict grants show the full proposal without turning it into an executable call", async () => {
  const ref: ToolContextRef = { current: fakeToolContext(), pendingApprovals: [], toolApprovalGate: () => false };
  const tools = createAgentTools(ref);
  for (const [name, input] of [
    ["execute", { command: "ls /tmp", purpose: "List files" }],
    ["code", { action: "read", path: "notes.md" }],
    ["code", { action: "write", path: "notes.md", content: "a".repeat(17_000) + "end" }],
  ] as const) {
    await call(
      tools.find((tool) => tool.name === name)!,
      input,
    );
    const pending = ref.pendingApprovals!.pop()!;
    assert.equal(pending.call, undefined);
    assert.equal(pending.completeText, undefined);
    assert.deepEqual(pending.strictToolGrant, { tool: name, proposedInput: input });
    assert.equal(pending.summary, JSON.stringify(input).slice(0, 500));
    const msg = approvalMessage([{ requestId: "held", ...pending, grantCovers: pending.grant!.covers }]);
    assert.ok(msg.text.includes(`one ${name} call with any arguments`));
    for (const value of Object.values(input)) assert.ok(msg.text.includes(value));
    assert.match(JSON.stringify(msg.blocks), /hilo_allow_once/);
  }
});

test("unscreened background output retains the called action in the durable transcript", async () => {
  const entries: Array<Record<string, unknown>> = [];
  const tool = createAgentTools({
    current: fakeToolContext(),
    scopeLabel: personalScope("U1"),
    emit: async (entry) => {
      entries.push({ ...entry.body, tool: entry.tool });
      return undefined;
    },
    screenToolResult: async () => ({ outcome: "unscreened" }),
  }).find((t) => t.name === "background")!;
  await call(tool, { action: "poll", process_id: "job" });
  assert.equal(entries[1]?.tool, "background");
  assert.equal(entries[1]?.action, "poll");
  assert.equal(entries[1]?.unscreened, true);
});

test("sandbox strict approvals stay action-scoped", async () => {
  const grants = new Set(["tool:sandbox", "tool:sandbox:status"]);
  const checked: string[] = [];
  let executions = 0;
  const tc = fakeToolContext();
  tc.execute = async () => {
    executions++;
    return { stdout: "ok", stderr: "", code: 0, timedOut: false };
  };
  const ref: ToolContextRef = {
    current: tc,
    pendingApprovals: [],
    toolApprovalGate: (identity) => {
      checked.push(identity);
      return grants.has(`tool:${identity}`);
    },
  };
  const sandbox = createAgentTools(ref).find((t) => t.name === "sandbox")!;
  assert.doesNotMatch(textOut(await call(sandbox, { action: "status", purpose: "Check health" })), /blocked/);
  assert.equal(checked.at(-1), "sandbox:status");
  const execute = createAgentTools(ref).find((t) => t.name === "execute")!;
  for (const background of [false, true]) {
    ref.pausedOnApproval = false;
    assert.match(
      textOut(await call(execute, { background, command: "echo ok", purpose: "Verify the build" })),
      /needs human approval/,
    );
    assert.equal(ref.pendingApprovals?.at(-1)?.approvalKey, "tool:execute");
    assert.equal(ref.pendingApprovals?.at(-1)?.command, "execute");
    assert.equal(ref.pendingApprovals?.at(-1)?.purpose, "Verify the build");
  }
  assert.equal(executions, 0);
  grants.add("tool:execute");
  ref.pausedOnApproval = false;
  for (let i = 0; i < 2; i++)
    assert.doesNotMatch(textOut(await call(execute, { command: "echo ok", purpose: "Verify the build" })), /blocked/);
  assert.equal(executions, 2);
  assert.match(
    textOut(await call(sandbox, { action: "retire", sandbox_id: "box-a", purpose: "Retire finished work" })),
    /needs human approval/,
  );
  assert.equal(ref.pendingApprovals?.at(-1)?.approvalKey, "tool:sandbox:retire");
});

for (const outcome of ["unscreened", "quarantine"] as const)
  test(`sandbox nonzero exit preserves safe transcript metadata when output is ${outcome}`, async () => {
    const entries: Emitted[] = [];
    const tool = createAgentTools({
      current: {
        ...fakeToolContext(),
        execute: async () => ({ stdout: "PRIVATE_COMMAND_OUTPUT", stderr: "", code: 7, timedOut: false }),
      },
      scopeLabel: personalScope("U1"),
      emit: sink(entries),
      screenToolResult: async () => ({ outcome }),
    }).find((t) => t.name === "execute")!;
    await call(tool, { command: "exit 7", sandbox_id: "box-a", purpose: "Check failure rendering" });
    const input = entries.find((e) => e.kind === "ToolCall")!;
    const output = entries.find((e) => e.kind === "ToolResult")!;
    assert.equal(input.body.sandbox_id, "box-a");
    assert.equal(output.isError, outcome === "quarantine");
    assert.equal(output.body.stdout, undefined);
    assert.equal(output.body.stderr, undefined);
    if (outcome === "unscreened") {
      assert.equal(output.body.code, 7);
      assert.equal(output.body.timedOut, false);
      assert.match(String(output.text), /NOT security-screened/);
      assert.match(String(output.text), /PRIVATE_COMMAND_OUTPUT/);
    } else {
      assert.equal(output.body.code, undefined);
      assert.doesNotMatch(JSON.stringify(output), /PRIVATE_COMMAND_OUTPUT/);
    }
  });

test("sandbox call transcripts retain explicit process and lifecycle targets", async () => {
  const entries: Emitted[] = [];
  const tool = createAgentTools({
    current: { ...fakeToolContext(), sandboxResources: async () => ({}) },
    scopeLabel: personalScope("U1"),
    emit: sink(entries),
  }).find((t) => t.name === "sandbox")!;
  for (const action of ["status", "restart", "retire", "set_default"]) {
    await call(tool, {
      action,
      sandbox_id: "box-a",
      purpose: "Inspect target",
    });
    assert.equal(entries.filter((e) => e.kind === "ToolCall").at(-1)!.body.sandbox_id, "box-a");
  }
  await call(tool, { action: "set_default", sandbox_id: null, purpose: "Clear default" });
  assert.equal(entries.filter((e) => e.kind === "ToolCall").at(-1)!.body.sandbox_id, null);
});
