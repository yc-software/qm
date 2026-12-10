import { test } from "node:test";
import assert from "node:assert/strict";
import { createTurnSandboxes, type TurnSandboxContext } from "../src/core/orchestrator/sandboxes.ts";
import { createToolContext, NeedsApproval, type ToolContextDeps } from "../src/tools/primitives.ts";
import { intersectEgressPolicies } from "../src/resolution/egress-policy.ts";
import type { SandboxHandle } from "../src/sandbox/sandbox.ts";
import { personalScope } from "../src/types.ts";

function fixture(
  source = "group:project",
  target = personalScope("alice"),
  authority = true,
  toolDeps: Partial<ToolContextDeps> = {},
  personaScopeId?: string,
) {
  const state = {
    open: true,
    member: true,
    allowed: true,
    liveJobs: [] as Array<{ sandboxId: string; scopeId: string }>,
    targetPolicy: { mode: "denylist", rules: [] } as import("../src/types.ts").CommandPolicy,
    targetEgress: { allowedHosts: [], deniedHosts: [] } as import("../src/types.ts").EgressPolicy,
    sourcePolicy: { mode: "denylist", rules: [] } as import("../src/types.ts").CommandPolicy,
    provisionGate: null as Promise<void> | null,
    postureReads: 0,
  };
  const provisions: unknown[][] = [];
  const writes: unknown[] = [];
  const runs: SandboxHandle[] = [];
  const commands: string[] = [];
  const released: unknown[][] = [];
  const starts: SandboxHandle[] = [];
  const resource = { id: "personal-box", ownerScopeId: target };
  const commandUses = new Map<string, number>();
  const approvalCalls: unknown[][] = [];
  const egressClaims: unknown[] = [];
  const config = {
    resolveSharingPostureDurable: async () => (state.postureReads++, state.open ? "open" : "isolated"),
    refreshSecurity: async () => {},
    getCommandPolicy: () => state.targetPolicy,
    getEgress: () => state.targetEgress,
  };
  const sandbox = {
    provision: async (...args: unknown[]) => {
      provisions.push(args);
      if (state.provisionGate) await state.provisionGate;
      return {
        id: "machine",
        resourceId: resource.id,
        scopeId: target,
        rootDir: "/workspace",
        env: (args[1] as { env?: Record<string, string> }).env,
      };
    },
    run: async (handle: SandboxHandle, command: string) => {
      runs.push(handle);
      commands.push(command);
      return { stdout: "existing work", stderr: "", code: 0, timedOut: false };
    },
    removeDir: async (...args: unknown[]) => {
      writes.push(args);
    },
    listDir: async () => [],
    teardown: async (...args: unknown[]) => {
      released.push(args);
    },
  };
  const roomSkill = {
    skill: {
      id: "room-tool",
      scopeId: source,
      manifest: {
        name: "room-tool",
        description: "room helper",
        requiredCapabilities: [],
        body: "synthetic-room-skill: run scripts/run.js",
        files: [{ path: "scripts/run.js", content: "synthetic-room-skill-file" }],
      },
      signature: "",
      status: "published",
      createdBy: "bob",
      version: 1,
      grantedCapabilities: [],
      approvals: [],
    },
    shadowed: [],
  };
  const resources = {
    get: async () => resource,
    notePersonUse: async () => resource,
    access: async () => {
      if (!state.allowed) throw new Error("permission revoked");
      return resource;
    },
    list: async () => ({ sandboxes: [resource], defaultSandboxId: null }),
    status: async () => ({ machine: "machine" }),
    restart: async () => {},
    retire: async () => {},
  };
  const turn = createTurnSandboxes({
    deps: {
      sandbox,
      sandboxResources: resources,
      processes: { listLive: async () => state.liveJobs },
      config,
      isCurrentSharedScopeMember: async () => state.member,
    },
    actor: { id: "alice", type: "internal" },
    input: { origin: { kind: "human" } },
    session: { id: "session" },
    resolution: {
      egress: { allowedHosts: [], deniedHosts: ["source-denied.test"] },
      writableScopeId: source,
      readOnlyScopeIds: ["org:test", "team:private"],
      ...(personaScopeId ? { personaScopeId } : {}),
    },
    scopeId: source,
    memoryScopeId: source,
    ...(authority ? { openResourceAccess: async () => true } : {}),
    egressTokenForTurn: "synthetic-source-egress",
    egressTokenForPolicy: async (policy: unknown) => {
      egressClaims.push(policy);
      return "synthetic-narrow-egress";
    },
    connectorEnv: { AGENT_API_TOKEN: "synthetic-room-capability", SHARED_SECRET: "synthetic-room-secret" },
    turnSessionKey: "session",
    visibleSkills: [roomSkill],
    visibleSkillsForTurn: async () => [roomSkill],
    perf: { credsMs: 0 },
  } as unknown as TurnSandboxContext);
  const tools = createToolContext({
    sandbox,
    sandboxResources: resources,
    config,
    provisionResource: turn.provisionResource,
    accessSandboxResource: turn.accessResource,
    usableSandboxResources: turn.usableResources,
    provision: turn.provision,
    useSkill: turn.useSkill,
    writableScopeId: source,
    readOnlyScopeIds: [],
    commandPolicy: () => state.sourcePolicy,
    authorizeCommand: (_command: string, key = _command, exact?: boolean) => {
      approvalCalls.push([key, exact]);
      const uses = commandUses.get(key) ?? 0;
      if (uses <= 0) return false;
      commandUses.set(key, uses - 1);
      return true;
    },
    grantedHandles: [],
    commandCredentials: [
      {
        handle: "room-credential",
        grantScope: source,
        env: [{ key: "ROOM_SECRET", value: "synthetic-room-credential" }],
      },
    ],
    backgroundBroker: {
      start: async (handle: SandboxHandle) => {
        starts.push(handle);
        return { processId: "job" };
      },
    },
    workspace: {},
    deploy: {},
    acl: {},
    createdBy: "alice",
    ...toolDeps,
  } as unknown as ToolContextDeps);
  return {
    turn,
    tools,
    provisions,
    writes,
    runs,
    starts,
    egressClaims,
    approvalCalls,
    released,
    commands,
    approve: (key: string, mode: "once" | "session" | "always" = "once") =>
      commandUses.set(key, (commandUses.get(key) ?? 0) + (mode === "once" ? 1 : Infinity)),
    state,
  };
}

test("Open shared requests execute on the owner's personal machine without moving room credentials or files", async () => {
  const f = fixture();
  assert.equal((await f.tools.execute("pwd", { sandboxId: "personal-box" })).stdout, "existing work");
  assert.equal(f.provisions.length, 1);
  assert.equal(JSON.stringify(f.provisions).includes("synthetic-room"), false);
  assert.deepEqual(f.writes, []);
  assert.equal(f.runs.at(-1)?.env?.OWN_SECRET, undefined);
  assert.equal(JSON.stringify(f.provisions).includes("team:private"), false);
  const skill = await f.tools.skill("room-tool", { sandboxId: "personal-box" });
  assert.match(skill.content ?? "", /synthetic-room-skill/);
  assert.equal(skill.dir, undefined);
  await f.turn.reclaimBox();
  assert.deepEqual(f.writes, []);
});

test("a persona's computer runs commands only for a turn wearing the persona, with only the persona's credentials", async () => {
  const dm = personalScope("alice");
  const granted = {
    handle: "ada-credential",
    grantScope: "persona:P1",
    env: [{ key: "ADA_KEY", value: "synthetic-ada" }],
  };
  const own = { handle: "room-credential", grantScope: dm, env: [{ key: "ROOM_SECRET", value: "synthetic-room" }] };
  const wearing = fixture(dm, "persona:P1", false, { commandCredentials: [granted, own] } as never, "persona:P1");
  const run = (credentials: string[]) => wearing.tools.execute("pwd", { sandboxId: "personal-box", credentials });
  assert.equal((await run(["ada-credential"])).stdout, "existing work");
  assert.equal(wearing.runs.at(-1)?.env?.ADA_KEY, "synthetic-ada");
  assert.equal(JSON.stringify(wearing.provisions).includes("synthetic-room"), false);
  await assert.rejects(run(["ada-credential", "room-credential"]), /another scope's computer/);
  const bare = fixture(dm, "persona:P1", false);
  await assert.rejects(bare.tools.execute("pwd", { sandboxId: "personal-box" }), /authorized/);
});

test("Open cross-scope cached handles recheck membership, posture, and target authorization", async () => {
  for (const revoke of ["revoke", "isolate", "deny"] as const) {
    const f = fixture();
    await f.turn.provisionResource("personal-box");
    if (revoke === "revoke") f.state.member = false;
    else if (revoke === "isolate") f.state.open = false;
    else f.state.allowed = false;
    await assert.rejects(f.turn.provisionResource("personal-box"), /authorized|permission/);
  }
});

test("a command waiting on another provision rechecks the target policy before continuing", async () => {
  const f = fixture();
  let release!: () => void;
  f.state.provisionGate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const first = f.turn.provisionResource("personal-box");
  while (f.provisions.length === 0) await new Promise((resolve) => setImmediate(resolve));
  const access = await f.turn.accessResource("personal-box");
  const second = f.turn.provisionResource(access, (current) => {
    if (current.commandPolicy?.rules.some((rule) => rule.decision === "deny")) throw new Error("policy changed");
  });
  await new Promise((resolve) => setImmediate(resolve));
  f.state.targetPolicy = { mode: "denylist", rules: [{ pattern: "blocked", decision: "deny" }] };
  release();
  await first;
  await assert.rejects(second, /policy changed/);
});

test("a one-shot command approval is consumed once after a pending provision settles", async () => {
  const f = fixture();
  f.state.targetPolicy = { mode: "denylist", rules: [{ pattern: "protected", decision: "require_approval" }] };
  let approvalKey = "";
  await assert.rejects(f.tools.execute("protected", { sandboxId: "personal-box" }), (error: unknown) => {
    assert.ok(error instanceof NeedsApproval);
    approvalKey = error.approvalKey!;
    return true;
  });
  f.approve(approvalKey);
  let release!: () => void;
  f.state.provisionGate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const first = f.turn.provisionResource("personal-box");
  while (f.provisions.length === 0) await new Promise((resolve) => setImmediate(resolve));
  const execute = f.tools.execute("protected", { sandboxId: "personal-box" });
  await new Promise((resolve) => setImmediate(resolve));
  release();
  await first;
  assert.equal((await execute).stdout, "existing work");
  await assert.rejects(f.tools.execute("protected", { sandboxId: "personal-box" }), NeedsApproval);
});

test("Open continuity works from a DM into a currently joined shared scope, not another person's computer", async () => {
  await fixture(personalScope("alice"), "group:project").turn.provisionResource("personal-box");
  await assert.rejects(
    fixture("group:project", personalScope("bob")).turn.provisionResource("personal-box"),
    /authorized/,
  );
});

test("Open continuity applies consistently to inventory and explicit management", async () => {
  const f = fixture();
  const listed = (await f.tools.sandboxResources!("list")) as { sandboxes: unknown[] };
  assert.equal(listed.sandboxes.length, 1);
  await f.tools.computerStatus("personal-box");
  await f.tools.restartComputer("personal-box");
  await f.tools.sandboxResources!("retire", { sandboxId: "personal-box" });
  f.state.open = false;
  assert.equal(((await f.tools.sandboxResources!("list")) as { sandboxes: unknown[] }).sandboxes.length, 0);
  await assert.rejects(f.tools.computerStatus("personal-box"), /authorized/);
});

test("Inventory checks each owning scope once, however many computers it holds", async () => {
  const box = (id: string, state = "ready") => ({ id, ownerScopeId: personalScope("alice"), state }) as never;
  const one = fixture();
  await one.turn.usableResources([box("a")]);
  const many = fixture();
  const usable = await many.turn.usableResources([box("a"), box("b"), box("c", "retired"), box("d")]);
  assert.deepEqual(
    usable.map((record) => record.id),
    ["a", "b", "d"],
  );
  assert.equal(many.state.postureReads, one.state.postureReads);
});

test("Open personal credentials never flow into another shared computer", async () => {
  const f = fixture(personalScope("alice"), "group:project");
  await f.tools.execute("pwd", { sandboxId: "personal-box" });
  assert.equal(JSON.stringify(f.provisions).includes("synthetic-own"), false);
  assert.equal(JSON.stringify(f.provisions).includes("synthetic-room"), false);
});

test("background starts use the authorized personal target and recheck revocation", async () => {
  const f = fixture();
  await f.tools.backgroundStart("node work.js", { purpose: "Run background tests", sandboxId: "personal-box" });
  assert.equal(f.starts[0]?.scopeId, personalScope("alice"));
  assert.equal(f.starts[0]?.env, undefined);
  f.state.member = false;
  await assert.rejects(
    f.tools.backgroundStart("node work.js", { purpose: "Run background tests", sandboxId: "personal-box" }),
    /authorized/,
  );
});

test("untrusted background authority and copying room command credentials are refused", async () => {
  await assert.rejects(
    fixture("group:project", personalScope("alice"), false).turn.provisionResource("personal-box"),
    /authorized/,
  );
  const f = fixture();
  await assert.rejects(
    f.tools.execute("pwd", { sandboxId: "personal-box", credentials: ["room-credential"] }),
    /cannot be copied/,
  );
  assert.deepEqual(f.provisions, []);
});

test("target command denials and approvals apply before either execution path can provision", async () => {
  for (const decision of ["deny", "require_approval"] as const) {
    const f = fixture();
    f.state.targetPolicy = { mode: "denylist", rules: [{ pattern: "blocked", decision }] };
    await assert.rejects(f.tools.execute("blocked", { sandboxId: "personal-box" }));
    await assert.rejects(
      f.tools.backgroundStart("blocked", { purpose: "Run background tests", sandboxId: "personal-box" }),
    );
    assert.deepEqual(f.provisions, []);
  }
});

test("cross-target egress policies narrow both provider policy and minted proxy capability", async () => {
  const f = fixture();
  f.state.targetEgress = { allowedHosts: ["api.example.test"], deniedHosts: ["target-denied.test"] };
  await f.turn.provisionResource("personal-box");
  const policy = { allowedHosts: ["api.example.test"], deniedHosts: ["source-denied.test", "target-denied.test"] };
  assert.deepEqual(f.egressClaims, [policy]);
  const opts = f.provisions[0]![1] as { egress: unknown; egressToken: string };
  assert.deepEqual(opts.egress, policy);
  assert.equal(opts.egressToken, "synthetic-narrow-egress");
  f.state.targetEgress = { allowedHosts: ["new.example.test"], deniedHosts: [] };
  await f.turn.provisionResource("personal-box");
  assert.equal(f.egressClaims.length, 2);
  assert.equal(f.provisions.length, 2);
  assert.deepEqual((f.provisions[1]![1] as { egress: unknown }).egress, {
    allowedHosts: ["new.example.test"],
    deniedHosts: ["source-denied.test"],
  });
});

test("cross-scope teardown preserves live jobs regardless of which conversation started them", async () => {
  for (const jobScope of [personalScope("alice"), "group:project", "group:other"]) {
    const f = fixture();
    f.state.liveJobs = [{ sandboxId: "personal-box", scopeId: jobScope }];
    await f.turn.provisionResource("personal-box");
    await f.turn.reclaimBox();
    assert.deepEqual(f.released[0]![1], { keepWarm: true });
  }
});

test("egress intersection narrows host suffixes and refuses disjoint allowlists", () => {
  assert.deepEqual(
    intersectEgressPolicies(
      { allowedHosts: ["example.test"], deniedHosts: ["deny.test"] },
      { allowedHosts: ["api.example.test"], deniedHosts: ["other.test"] },
    ),
    { allowedHosts: ["api.example.test"], deniedHosts: ["deny.test", "other.test"] },
  );
  assert.throws(
    () => intersectEgressPolicies({ allowedHosts: ["a.test"] }, { allowedHosts: ["b.test"] }),
    /no overlap/,
  );
});

test("two requiring policies produce one target-qualified one-shot approval", async () => {
  for (const method of ["execute", "backgroundStart"] as const) {
    const f = fixture();
    f.state.sourcePolicy = { mode: "denylist", rules: [{ pattern: "protected", decision: "require_approval" }] };
    f.state.targetPolicy = { mode: "denylist", rules: [{ pattern: "command", decision: "require_approval" }] };
    let approvalKey = "";
    await assert.rejects(
      f.tools[method]("protected command", { purpose: "Run background tests", sandboxId: "personal-box" }),
      (err: unknown) => {
        assert.ok(err instanceof NeedsApproval);
        assert.deepEqual(err.grantModes, { session: false, always: false });
        approvalKey = err.approvalKey!;
        assert.deepEqual(JSON.parse(approvalKey.slice("sandbox:".length)), [
          personalScope("alice"),
          "protected",
          "command",
        ]);
        return true;
      },
    );
    assert.deepEqual(f.approvalCalls, [[approvalKey, true]]);
    f.approve(approvalKey);
    await f.tools[method]("protected command", { purpose: "Run background tests", sandboxId: "personal-box" });
    await assert.rejects(
      f.tools[method]("protected command", { purpose: "Run background tests", sandboxId: "personal-box" }),
      NeedsApproval,
    );
  }
});

test("target denial wins before a source one-shot approval is consumed", async () => {
  const f = fixture();
  f.state.sourcePolicy = { mode: "denylist", rules: [{ pattern: "protected", decision: "require_approval" }] };
  f.state.targetPolicy = { mode: "denylist", rules: [{ pattern: "protected", decision: "deny" }] };
  f.approve("protected", "once");
  await assert.rejects(f.tools.execute("protected", { sandboxId: "personal-box" }), /denied/);
  assert.deepEqual(f.approvalCalls, []);
});

test("cross-scope credential handles are refused without resolving or consuming grants", async () => {
  const events: string[] = [];
  const f = fixture("group:project", personalScope("alice"), true, {
    commandCredentials: [
      {
        handle: "lazy",
        resolve: async () => {
          events.push("resolve");
          return {
            env: [{ key: "TOKEN", value: "synthetic-command-secret" }],
            singleUse: true,
            commit: async () => {
              events.push("commit");
            },
          };
        },
      },
    ],
  });
  f.state.targetPolicy = { mode: "denylist", rules: [{ pattern: "protected", decision: "require_approval" }] };
  await assert.rejects(
    f.tools.execute("protected", { sandboxId: "personal-box", credentials: ["lazy"] }),
    /cannot be copied/,
  );
  assert.deepEqual(events, []);
  assert.deepEqual(f.approvalCalls, []);
  assert.deepEqual(f.provisions, []);
});

test("source policy still restricts an explicit cross-scope target", async () => {
  const f = fixture("group:project", personalScope("alice"), true, {
    commandPolicy: () => ({ mode: "denylist", rules: [{ pattern: "protected", decision: "deny" }] }),
  });
  await assert.rejects(f.tools.execute("protected", { sandboxId: "personal-box" }), /denied/);
  assert.deepEqual(f.provisions, []);
});

test("source approval intersects target policy without consuming approval on target denial", async () => {
  const f = fixture("group:project", personalScope("alice"), true, {
    commandPolicy: () => ({
      mode: "denylist",
      rules: [{ pattern: "protected", decision: "require_approval" }],
    }),
  });
  f.state.targetPolicy = { mode: "denylist", rules: [{ pattern: "command", decision: "deny" }] };
  f.approve("protected");
  await assert.rejects(f.tools.execute("protected command", { sandboxId: "personal-box" }), /denied/);
  assert.deepEqual(f.approvalCalls, []);
  f.state.targetPolicy = { mode: "denylist", rules: [{ pattern: "command", decision: "require_approval" }] };
  let approvalKey = "";
  await assert.rejects(f.tools.execute("protected command", { sandboxId: "personal-box" }), (error: unknown) => {
    assert.ok(error instanceof NeedsApproval);
    assert.deepEqual(error.grantModes, { session: false, always: false });
    approvalKey = error.approvalKey!;
    assert.deepEqual(JSON.parse(approvalKey.slice("sandbox:".length)), [
      personalScope("alice"),
      "protected",
      "command",
    ]);
    return true;
  });
  f.approve(approvalKey);
  await f.tools.execute("protected command", { sandboxId: "personal-box" });
  await assert.rejects(f.tools.execute("protected command", { sandboxId: "personal-box" }), NeedsApproval);
});

test("same-scope explicit execution prepares credentials only after provisioning", async () => {
  const events: string[] = [];
  const f: ReturnType<typeof fixture> = fixture("group:project", "group:project", true, {
    commandPolicy: () => {
      events.push("policy");
      return { mode: "denylist", rules: [] };
    },
    commandCredentials: [
      {
        handle: "lazy",
        resolve: async () => {
          assert.equal(f.provisions.length, 1);
          events.push("resolve");
          return {
            env: [{ key: "TOKEN", value: "synthetic-command-secret" }],
            singleUse: true,
            commit: async () => {
              events.push("commit");
            },
          };
        },
      },
    ],
  });
  await f.tools.execute("pwd", { sandboxId: "personal-box", credentials: ["lazy"] });
  assert.deepEqual(events, ["policy", "resolve", "commit"]);
  assert.equal(f.runs.at(-1)?.env?.TOKEN, "synthetic-command-secret");
});
