import { gatewayActorId } from "../src/model/provider-endpoints.ts";
import type { SecurityScreener } from "../src/security/security-screener.ts";
import { createSkillBundleStore } from "../src/skills/skill-bundle-store.ts";
import { verifyCapabilityToken } from "../src/auth/capability-token.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { createMockAgent } from "./support/mock-agent.ts";
import { createAgent } from "../src/agent/agent-run.ts";
import { createModelRoutes } from "../src/model/model-route.ts";
import { anthropicStream, contextHeaders, recordRequests } from "./support/gateway-stream.ts";
import { settle } from "./support/settle.ts";
import { createPostgresRunSignalStore } from "../src/runs/postgres-run-signal-store.ts";
import { withModelRequestContext } from "../src/model/request-context.ts";
import type { Sandbox } from "../src/sandbox/sandbox.ts";
import { createSkillStore } from "../src/skills/skill-store.ts";
import { scopeId, type Conversation, personalScope } from "../src/types.ts";
import { testDatabaseUrl, testAdvisoryLock, testMap } from "./support/test-database.ts";
import { testTenant as tenant } from "./support/test-tenant.ts";
import { ORG, actor, readSandbox, buildOrchestrator, dm } from "./support/system-prompt-order.ts";

for (const mode of ["off", "writable", "skip"] as const) {
  test(`Open respects memory ${mode}`, async () => {
    const { orchestrator, config, memory } = buildOrchestrator({
      sandbox: readSandbox(),
      memoryPolicy: { recall: mode === "skip" ? "visible" : mode, capture: "off", card: "on" },
      isCurrentSharedScopeMember: async () => true,
    });
    await config.setSharingPosture(scopeId("org", ORG), "open");
    await memory.capture(scopeId("personal", actor.id), ["DO_NOT_RECALL_PRIVATE_NOTE"], Date.now(), {
      actorId: actor.id,
      context: "conversation",
    });
    for (const text of [
      "!sysprompt",
      "!memorysearch DO_NOT_RECALL_PRIVATE_NOTE",
      "!read shared/open-personal-U1/memory/MEMORY.md",
    ]) {
      const result = await orchestrator.handleTurn({
        surface: "test",
        actor,
        conversation: {
          kind: "channel",
          channelRef: "C1",
          threadRef: `C1:disabled:${mode}:${text}`,
          audience: [actor],
          publishMembers: [actor],
        },
        origin: { kind: "human" },
        text,
        ...(mode === "skip" ? { skipMemory: true } : {}),
      });
      assert.doesNotMatch(result.reply ?? "", /DO_NOT_RECALL_PRIVATE_NOTE/);
    }
  });
}

test("Open source memory is never exported into a reusable sandbox bearer token", async () => {
  let env: Record<string, string> | undefined;
  const box: Sandbox = {
    ...readSandbox(),
    provision: async (_layers, opts) => {
      env = opts?.env;
      return { id: "open-token", rootDir: "/workspace" };
    },
    run: async () => ({ stdout: "ok", stderr: "", code: 0, timedOut: false }),
    writeFile: async () => {},
    writeFileBytes: async () => {},
    listDir: async () => [],
    removeDir: async () => {},
  };
  const { orchestrator, config, memory } = buildOrchestrator({
    sandbox: box,
    isCurrentSharedScopeMember: async () => true,
  });
  const personal = scopeId("personal", actor.id);
  const room = scopeId("channel", "C1");
  await config.setSharingPosture(scopeId("org", ORG), "open");
  await memory.capture(personal, ["OPEN_TOKEN_PRIVATE"], Date.now(), { actorId: actor.id, context: "conversation" });
  const result = await orchestrator.handleTurn({
    surface: "test",
    actor,
    origin: { kind: "human" },
    conversation: {
      kind: "channel",
      channelRef: "C1",
      threadRef: "C1:token",
      audience: [actor],
      publishMembers: [actor],
    },
    text: "!run echo ok",
  });
  assert.equal(result.status, "ok", result.reason);
  assert.ok(env?.AGENT_API_TOKEN);
  const claims = await verifyCapabilityToken(env.AGENT_API_TOKEN, "test-signing-secret");
  assert.ok(claims);
  assert.ok(claims.memory?.read.includes(room));
  assert.equal(claims.memory?.read.includes(personal), false);
  await memory.capture(room, ["ROOM_TOKEN_PRIVATE"], Date.now(), { actorId: actor.id, context: "conversation" });
  const dmResult = await orchestrator.handleTurn(dm("dm:U1:open-token", "!run echo ok", { origin: { kind: "human" } }));
  assert.equal(dmResult.status, "ok", dmResult.reason);
  const dmClaims = await verifyCapabilityToken(env.AGENT_API_TOKEN, "test-signing-secret");
  assert.ok(dmClaims?.memory?.read.includes(personal));
  assert.equal(dmClaims?.memory?.read.includes(room), false);
});

for (const location of [
  "description",
  "body",
  "asset",
  "bundle",
  "unavailable",
  "multibyte",
  "bundle-error",
] as const) {
  test(`Open screens carried skill ${location} before exposing its index or materialized content`, async () => {
    const skills = createSkillStore({ advisoryLock: testAdvisoryLock(), backing: testMap() });
    const bundles = createSkillBundleStore({ backing: testMap() });
    const owner = scopeId("personal", actor.id);
    const room = scopeId("channel", "C1");
    let marker = "!security-risk";
    if (location === "unavailable") marker = "!security-screen-unavailable";
    if (location === "multibyte") marker = "字".repeat(7000);
    const create = async (scope: string, name: string) => {
      const carried = scope === owner;
      const skill = await skills.create({
        scopeId: scope,
        createdBy: actor.id,
        manifest: {
          name,
          description: carried && location === "description" ? marker : "A useful method",
          body: carried && ["body", "unavailable", "multibyte"].includes(location) ? marker : "Do useful work.",
          requiredCapabilities: [],
          files: carried && location === "asset" ? [{ path: "helper.sh", content: marker }] : [],
        },
        ...(carried && ["bundle", "bundle-error"].includes(location)
          ? { pack: { packId: "test-pack", commit: "1", upstreamName: name } }
          : {}),
      });
      await skills.review(skill.id, actor.id, []);
      await skills.publish(skill.id);
    };
    await create(owner, "carried-method");
    await create(room, "local-method");
    await bundles.put({
      packId: "test-pack",
      commit: "1",
      hash: "bundle-hash",
      files: [{ path: "shared-helper.sh", content: marker }],
    });
    if (location === "bundle-error")
      bundles.get = async () => {
        throw new Error("bundle temporarily unavailable");
      };
    const disk = new Map<string, string>();
    const sandbox: Sandbox = {
      ...readSandbox(),
      readFile: async (_handle, path) => disk.get(path) ?? null,
      writeFile: async (_handle, path, body) => {
        disk.set(path, body);
      },
      writeFileBytes: async (_handle, path, bytes) => {
        disk.set(path, Buffer.from(bytes).toString("utf8"));
      },
      removeDir: async (_handle, path) => {
        for (const key of disk.keys()) if (key === path || key.startsWith(`${path}/`)) disk.delete(key);
      },
      listDir: async () => [],
    };
    const { orchestrator, config } = buildOrchestrator({
      skills,
      skillBundles: bundles,
      sandbox,
      isCurrentSharedScopeMember: async () => true,
    });
    await config.setSharingPosture(scopeId("org", ORG), "open");
    const result = await orchestrator.handleTurn({
      surface: "test",
      actor,
      origin: { kind: "human" },
      conversation: {
        kind: "channel",
        channelRef: "C1",
        threadRef: `C1:screen-${location}`,
        audience: [actor],
        publishMembers: [actor],
      },
      text: "!sysprompt",
    });
    assert.equal(result.status, "ok", result.reason);
    assert.doesNotMatch(result.reply ?? "", /carried-method/);
    assert.match(result.reply ?? "", /local-method/);
    const read = await orchestrator.handleTurn({
      surface: "test",
      actor,
      origin: { kind: "human" },
      conversation: {
        kind: "channel",
        channelRef: "C1",
        threadRef: `C1:read-screen-${location}`,
        audience: [actor],
        publishMembers: [actor],
      },
      text: "!skill carried-method",
    });
    assert.equal(read.status, "ok", read.reason);
    assert.doesNotMatch(read.reply ?? "", /!security-risk|!security-screen-unavailable/);
    assert.equal(disk.has("skills/carried-method/SKILL.md"), false);
    assert.equal(disk.has("skills/local-method/SKILL.md"), false);
    const localRead = await orchestrator.handleTurn({
      surface: "test",
      actor,
      origin: { kind: "human" },
      conversation: {
        kind: "channel",
        channelRef: "C1",
        threadRef: `C1:read-local-${location}`,
        audience: [actor],
        publishMembers: [actor],
      },
      text: "!skill local-method",
    });
    assert.equal(localRead.status, "ok", localRead.reason);
    assert.match(localRead.reply ?? "", /Do useful work/);
    assert.equal(disk.has("skills/carried-method/SKILL.md"), false);
  });
}

test("carried skill and steer screens tell the model gateway which session they serve", async (t) => {
  const requests = recordRequests(t, '{"decision":"auto"}');
  const skills = createSkillStore({ advisoryLock: testAdvisoryLock(), backing: testMap() });
  const skill = await skills.create({
    scopeId: scopeId("personal", actor.id),
    createdBy: actor.id,
    manifest: {
      name: "carried-method",
      description: "A method",
      body: "Do work.",
      requiredCapabilities: [],
      files: [],
    },
  });
  await skills.review(skill.id, actor.id, []);
  await skills.publish(skill.id);
  const agent = createMockAgent();
  agent.screenSecurity = createAgent({
    routes: createModelRoutes({
      modelGateway: {
        url: "https://gateway.test",
        apiKey: "k",
        apiKeyHeader: "api-key",
        models: { "claude-haiku-5-5": "m" },
        actorKey: "test-actor-key",
      },
    }),
  }).screenSecurity;
  const { orchestrator, config, sessions } = buildOrchestrator({
    skills,
    agent,
    isCurrentSharedScopeMember: async () => true,
  });
  await config.setSharingPosture(scopeId("org", ORG), "open");
  const conversation: Conversation = {
    kind: "channel",
    channelRef: "C1",
    threadRef: "C1:carried-context",
    audience: [actor],
    publishMembers: [actor],
  };
  const result = await orchestrator.handleTurn({
    surface: "test",
    actor,
    origin: { kind: "human" },
    conversation,
    text: "!skill carried-method",
  });
  assert.match(result.reply ?? "", /Do work/);
  const turnContext = {
    "x-qm-session-id": result.sessionId!,
    "x-qm-actor": gatewayActorId(actor.id, "test-actor-key"),
    "x-qm-scope": "channel:C1",
    "x-qm-origin": "conversation",
    "x-qm-purpose": "security_screen",
  };
  assert.deepEqual(
    contextHeaders(requests.find((request) => request.body.includes("carried-method"))!.headers),
    turnContext,
  );

  const steer = () =>
    orchestrator.screenSecuritySteer({ tenant, payload: "[]", actor, conversation, sessionId: result.sessionId });
  assert.equal(await steer(), "allow");
  assert.deepEqual(contextHeaders(requests.at(-1)!.headers), turnContext);
  const cron = await sessions.getOrCreateByThread("agent:main:cron:nightly", "channel", scopeId("channel", "C1"));
  await sessions.setParentSession(result.sessionId!, cron.id);
  assert.equal(await steer(), "allow");
  assert.deepEqual(contextHeaders(requests.at(-1)!.headers), { ...turnContext, "x-qm-origin": "cron" });
  sessions.inheritedOrigin = () => Promise.reject(new Error("session store unavailable"));
  assert.equal(await steer(), "allow");
  const { "x-qm-origin": _unresolved, ...unresolvedOrigin } = turnContext;
  assert.deepEqual(contextHeaders(requests.at(-1)!.headers), unresolvedOrigin);
});

test("a steer delivered by notification is screened in the context of the turn it steers", async (t) => {
  let release!: () => void;
  const turnHeld = new Promise<void>((resolve) => (release = resolve));
  let turnStarted!: () => void;
  const started = new Promise<void>((resolve) => (turnStarted = resolve));
  const screens: Array<Record<string, string>> = [];
  const originalFetch = globalThis.fetch;
  t.after(() => {
    release();
    globalThis.fetch = originalFetch;
  });
  globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    if (headers.get("x-qm-purpose") === "turn") {
      turnStarted();
      await turnHeld;
    }
    if (headers.get("x-qm-purpose") === "security_screen" && String(init?.body).includes("UPDATED_INBOX_SNAPSHOT"))
      screens.push(contextHeaders(headers));
    return new Response(anthropicStream('{"decision":"auto"}'), { headers: { "content-type": "text/event-stream" } });
  }) as typeof fetch;
  const signals = createPostgresRunSignalStore(testDatabaseUrl());
  const { orchestrator } = buildOrchestrator({
    agent: createAgent({
      routes: createModelRoutes({
        defaultModelId: "claude-haiku-4-5",
        modelGateway: {
          url: "https://gateway.test",
          apiKey: "k",
          apiKeyHeader: "api-key",
          models: { "claude-haiku-4-5": "m", "claude-haiku-5-5": "m" },
          actorKey: "test-actor-key",
        },
      }),
      signals,
    }),
  });
  const thread = "web:alice:inbox";
  const turn = orchestrator.handleTurn(dm(thread, "hello", { surface: "web", runId: "run-steered" }));
  await started;
  const steer = (ts: string) =>
    signals.send("run-steered", {
      kind: "steer",
      text: "summarize again",
      ts,
      request: {
        surface: "web",
        actor: { externalId: actor.id },
        conversation: { kind: "dm", threadRef: thread },
        origin: { kind: "human" },
        text: "summarize again",
        conversationHeader: "UPDATED_INBOX_SNAPSHOT",
      },
    });
  const sender = { sessionId: "session-sender", actorId: "U2", scopeId: personalScope("U2"), origin: "cron" as const };
  await withModelRequestContext(sender, () => steer("1"));
  await settle(async () => screens.length === 1);
  await steer("2");
  await settle(async () => screens.length === 2);
  release();
  const result = await turn;
  assert.equal(result.status, "ok", result.reason);
  const turnContext = {
    "x-qm-session-id": result.sessionId!,
    "x-qm-actor": gatewayActorId(actor.id, "test-actor-key"),
    "x-qm-scope": `personal:${gatewayActorId(actor.id, "test-actor-key")}`,
    "x-qm-origin": "conversation",
    "x-qm-purpose": "security_screen",
  };
  assert.deepEqual(screens, [turnContext, turnContext]);
});

test("Open uses the exact skill snapshot that passed screening despite an in-flight source update", async () => {
  const skills = createSkillStore({ advisoryLock: testAdvisoryLock(), backing: testMap() });
  const owner = scopeId("personal", actor.id);
  const skill = await skills.create({
    scopeId: owner,
    createdBy: actor.id,
    manifest: {
      name: "snapshot-method",
      description: "SAFE_DESCRIPTION",
      body: "SAFE_BODY",
      requiredCapabilities: [],
    },
  });
  await skills.review(skill.id, actor.id, []);
  await skills.publish(skill.id);
  let updated = false;
  const securityScreener: SecurityScreener = {
    provider: "test",
    classify: async ({ payload }) => {
      if (!updated && payload.includes("SAFE_DESCRIPTION")) {
        updated = true;
        await skills.update(skill.id, {
          ...skill.manifest,
          description: "UNSCREENED_UPDATE !security-risk",
          body: "UNSCREENED_BODY !security-risk",
        });
      }
      return { verdict: { decision: payload.includes("!security-risk") ? "strict" : "auto" }, score: 0, threshold: 1 };
    },
  };
  const { orchestrator, config } = buildOrchestrator({
    skills,
    securityScreener,
    isCurrentSharedScopeMember: async () => true,
  });
  await config.setSharingPosture(scopeId("org", ORG), "open");
  const result = await orchestrator.handleTurn({
    surface: "test",
    actor,
    origin: { kind: "human" },
    conversation: {
      kind: "channel",
      channelRef: "C1",
      threadRef: "C1:skill-snapshot",
      audience: [actor],
      publishMembers: [actor],
    },
    text: "!skill snapshot-method",
  });
  assert.equal(result.status, "ok", result.reason);
  assert.equal(updated, true);
  assert.match(result.reply ?? "", /SAFE_BODY/);
  assert.doesNotMatch(result.reply ?? "", /UNSCREENED_UPDATE|UNSCREENED_BODY/);
});
