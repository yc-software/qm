import type { Agent, AgentTurnInput } from "../src/agent/agent.ts";
import { postTurn } from "../src/api/routes/turns.ts";
import type { ApiCtx } from "../src/api/routes/route.ts";
import type { SecurityScreener } from "../src/security/security-screener.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { type OrchestratorInput } from "../src/core/orchestrator.ts";
import type { OrchestratorDeps } from "../src/core/orchestrator/types.ts";
import { type PromptSnapshot, promptChanges, systemPromptSnapshot } from "../src/core/orchestrator/prompt-snapshot.ts";
import { resolveTurnDelivery } from "../src/core/orchestrator/turn-helpers.ts";
import { createRuntimeService } from "../src/agent/runtime-control.ts";
import { createMockAgent } from "./support/mock-agent.ts";
import { createAgent } from "../src/agent/agent-run.ts";
import { createModelRoutes } from "../src/model/model-route.ts";
import { recordRequests } from "./support/gateway-stream.ts";
import { createCronStore } from "../src/cron/cron-store.ts";
import type { Sandbox } from "../src/sandbox/sandbox.ts";
import { createKeychain } from "../src/credentials/keychain.ts";
import { deriveConnectorKey } from "../src/connectors/connector-client-store.ts";
import type { AdminService } from "../src/admin/admin-service.ts";
import { createSkillStore, type SkillStore } from "../src/skills/skill-store.ts";
import {
  scopeId,
  type Conversation,
  type Principal,
  type ScopeId,
  type TurnRequest,
  personalScope,
} from "../src/types.ts";
import { createPostgresDirectoryStore } from "../src/directory/postgres-directory-store.ts";
import { createPostgresMemoryService } from "../src/memory/postgres-memory-service.ts";
import { createPostgresMapFactory } from "../src/persistence/durable-map.ts";
import { configStoreMaps, createConfigStore } from "../src/resolution/config-store.ts";
import { createPostgresSessionStore } from "../src/sessions/postgres-session-store.ts";
import { testConfigStore, testDatabaseUrl, testAdvisoryLock, testMap } from "./support/test-database.ts";
import { createPostgresCronFireStore } from "../src/cron/fire-store.ts";
import { USER_ITEM_KINDS } from "../src/sessions/items.ts";
import { testTenant as tenant } from "./support/test-tenant.ts";
import { ORG, actor, fakeSandbox, readSandbox, buildOrchestrator, dm } from "./support/system-prompt-order.ts";

const slackDm = (thread: string, text: string, extra: Partial<OrchestratorInput> = {}): OrchestratorInput => ({
  ...dm(thread, text, extra),
  surface: "slack",
});

test("system prompt is ordered cached-prefix → volatile tail, with memory LAST (after every other block)", async () => {
  const { orchestrator: orch, memory } = buildOrchestrator();

  await memory.capture(scopeId("personal", actor.id), ["my favorite color is chartreuse"], Date.now());

  let prompt = "";
  for (let i = 0; i < 200 && !/chartreuse/.test(prompt); i++) {
    await new Promise((r) => setTimeout(r, 10));
    const b = await orch.handleTurn(
      dm(`dm:U1:tB${i}`, "!sysprompt", {
        deliveryCandidates: [
          { target: "C1", label: "#general" },
          { target: "C2", label: "#random" },
        ],
      }),
    );
    assert.equal(b.status, "ok");
    prompt = b.reply ?? "";
  }

  const headingAt = (title: string): number => {
    const at = prompt.indexOf(`\n## ${title}\n`);
    assert.notEqual(at, -1, `expected block "## ${title}" to be present as its own heading`);
    return at;
  };

  const ordered = ["Where you are", "Where scheduled tasks post", "Sandboxes", "Skills", "What you remember"];
  assert.doesNotMatch(prompt, /\n## Your logins\n/);
  const positions = ordered.map((title) => ({ title, at: headingAt(title) }));
  positions.reduce((prev, cur) => {
    assert.ok(cur.at > prev.at, `"## ${cur.title}" must come AFTER "## ${prev.title}" (got ${cur.at} vs ${prev.at})`);
    return cur;
  });

  assert.ok(
    headingAt("What you remember") > prompt.indexOf("<environment>"),
    "memory rides the per-message environment, after the whole system block",
  );
  assert.match(prompt, /chartreuse/);

  assert.match(prompt, /## System orientation/);
  assert.match(prompt, /sandbox files as cached, not durably saved/);
  assert.match(prompt, /\$AGENT_API_URL/);
});

test("Open carries only the live actor's personal reads into a shared turn and audits actual access", async () => {
  const teammate: Principal = { id: "U2", type: "internal" };
  const { orchestrator, config, files, auditLog } = buildOrchestrator({
    sandbox: readSandbox(),
    isCurrentSharedScopeMember: async (_principalId, sourceScope) => sourceScope === scopeId("channel", "C1"),
  });
  const personal = scopeId("personal", actor.id);
  const teammatePersonal = scopeId("personal", teammate.id);
  const channelScope = scopeId("channel", "C1");
  const put = (id: string, ownerScopeId: ScopeId, name: string, mimetype: string, data: Uint8Array | string) =>
    files.put({
      id,
      ownerScopeId,
      createdBy: actor.id,
      name,
      path: name,
      mimetype,
      data: Buffer.from(data),
      direction: "in",
    });
  const privateId = "1".repeat(32);
  const teammateId = "3".repeat(32);
  const binaryId = "4".repeat(32);
  await put(privateId, personal, "private.txt", "text/plain", "ACTOR_PRIVATE_FILE");
  await put(teammateId, teammatePersonal, "teammate.txt", "text/plain", "TEAMMATE_PRIVATE_FILE");
  await put(binaryId, personal, "private.bin", "application/octet-stream", new Uint8Array([255, 254, 0, 1]));
  const channel = (thread: string, text: string, origin: OrchestratorInput["origin"]): OrchestratorInput => ({
    surface: "test",
    actor,
    conversation: {
      kind: "channel",
      threadRef: thread,
      channelRef: "C1",
      audience: [actor, teammate],
      publishMembers: [actor, teammate],
    },
    text,
    origin,
  });

  const isolated = await orchestrator.handleTurn(channel("C1:isolated", "!sysprompt", { kind: "human" }));
  assert.doesNotMatch(isolated.reply ?? "", /shared\/open-personal-U1\/private\.txt/);

  await config.setSharingPosture(scopeId("org", ORG), "open");
  const open = await orchestrator.handleTurn(
    channel("C1:open", `!read shared/open-personal-U1/${privateId}/private.txt`, { kind: "human" }),
  );
  assert.equal(open.reply, "ACTOR_PRIVATE_FILE");
  const binary = await orchestrator.handleTurn(
    channel("C1:binary", `!read shared/open-personal-U1/${binaryId}/private.bin`, { kind: "human" }),
  );
  assert.match(binary.reply ?? "", new RegExp(`Files ID ${binaryId}`));
  const teammateRead = await orchestrator.handleTurn(channel("C1:teammate", "!sysprompt", { kind: "human" }));
  assert.doesNotMatch(teammateRead.reply ?? "", /shared\/open-personal-U2\//);
  const nextActor = await orchestrator.handleTurn({
    ...channel("C1:open", `!read shared/open-personal-U1/${privateId}/private.txt`, { kind: "human" }),
    actor: teammate,
  });
  assert.doesNotMatch(nextActor.reply ?? "", /ACTOR_PRIVATE_FILE/);
  const nextActorOwn = await orchestrator.handleTurn({
    ...channel("C1:open", `!read shared/open-personal-U2/${teammateId}/teammate.txt`, { kind: "human" }),
    actor: teammate,
  });
  assert.equal(nextActorOwn.reply, "TEAMMATE_PRIVATE_FILE");

  const automated = await orchestrator.handleTurn(channel("C1:automation", "!sysprompt", { kind: "automation" }));
  assert.doesNotMatch(automated.reply ?? "", /shared\/open-personal-U1\/private\.txt/);
  const incompleteRoster = await orchestrator.handleTurn({
    ...channel("C1:incomplete", "!sysprompt", { kind: "human" }),
    conversation: {
      kind: "channel",
      threadRef: "C1:incomplete",
      channelRef: "C1",
      audience: [actor, teammate],
    },
  });
  assert.doesNotMatch(incompleteRoster.reply ?? "", /shared\/open-personal-U1\/private\.txt/);
  await config.setExternalSlackParticipants(scopeId("org", ORG), true);
  const external = await orchestrator.handleTurn({
    surface: "slack",
    actor,
    conversation: {
      kind: "channel",
      threadRef: "C1:external",
      channelRef: "C1",
      audience: [actor, { id: "guest@example.com", type: "guest" }],
    },
    text: "!sysprompt",
    origin: { kind: "human" },
  });
  assert.equal(external.status, "ok");
  assert.doesNotMatch(external.reply ?? "", /shared\/open-personal-U1\/private\.txt/);
  const carryAudit = (await auditLog.events(tenant)).find((event) => event.action === "sharing.cross_context_read");
  assert.equal(carryAudit?.principalId, actor.id);
  assert.deepEqual(JSON.parse(carryAudit?.detail ?? "{}"), {
    actor: actor.id,
    source: personal,
    target: channelScope,
  });
});

test("Open advertises the source and audits a carried skill read without granting it to the room", async () => {
  const personal = scopeId("personal", actor.id);
  const skills = createSkillStore({ advisoryLock: testAdvisoryLock(), backing: testMap() });
  const skill = await skills.create({
    scopeId: personal,
    createdBy: actor.id,
    manifest: {
      name: "private-method",
      description: "Use a private working method",
      body: "Keep the method private.",
      requiredCapabilities: [],
    },
  });
  await skills.review(skill.id, actor.id, []);
  await skills.publish(skill.id);
  const { orchestrator, config, auditLog, acl } = buildOrchestrator({
    skills,
    isCurrentSharedScopeMember: async () => true,
  });
  await config.setSharingPosture(scopeId("org", ORG), "open");
  const result = await orchestrator.handleTurn({
    surface: "test",
    actor,
    conversation: {
      kind: "channel",
      threadRef: "C1:skill",
      channelRef: "C1",
      audience: [actor],
      publishMembers: [actor],
    },
    text: "!sysprompt",
    origin: { kind: "human" },
  });
  assert.match(result.reply ?? "", /Additional skill sources: personal:U1/);
  assert.doesNotMatch(result.reply ?? "", /private-method|Use a private working method/);
  const read = await orchestrator.handleTurn({
    surface: "test",
    actor,
    conversation: {
      kind: "channel",
      threadRef: "C1:skill",
      channelRef: "C1",
      audience: [actor],
      publishMembers: [actor],
    },
    text: "!skill private-method",
    origin: { kind: "human" },
  });
  assert.equal(read.status, "ok", read.reason);
  assert.equal(read.reply, "Keep the method private.");
  const event = (await auditLog.events(tenant)).find(
    (candidate) => candidate.action === "sharing.cross_context_read" && candidate.resource === `skill:${skill.id}`,
  );
  assert.deepEqual(JSON.parse(event?.detail ?? "{}"), {
    actor: actor.id,
    source: personal,
    target: scopeId("channel", "C1"),
  });
  assert.deepEqual(await acl.find(tenant, { ownerScopeId: personal }), []);
});

test("Open keeps unclassified personal memory out of rooms, loads room memory in DMs, and capture stays in the room", async () => {
  let member = true;
  const databaseUrl = testDatabaseUrl();
  const maps = createPostgresMapFactory(databaseUrl);
  const directory = createPostgresDirectoryStore(databaseUrl);
  const { orchestrator, config, memory, files } = buildOrchestrator({
    sandbox: readSandbox(),
    config: createConfigStore(
      ORG,
      configStoreMaps((table) => maps.map(table)),
    ),
    directory,
    memory: createPostgresMemoryService(databaseUrl),
    sessions: createPostgresSessionStore(databaseUrl),
    isCurrentSharedScopeMember: async (principalId, sourceScope) =>
      member && principalId === actor.id && sourceScope === scopeId("channel", "C1"),
  });
  const setMember = async (present: boolean) => {
    member = present;
    await directory.replaceChannels(
      [{ channelId: "C1", name: "room", isPrivate: true }],
      present ? [{ channelId: "C1", principalId: actor.id }] : [],
    );
  };
  await setMember(true);
  const personal = scopeId("personal", actor.id);
  const channelScope = scopeId("channel", "C1");
  await config.setSharingPosture(scopeId("org", ORG), "open");
  await memory.capture(personal, ["PERSONAL_OPEN_MEMORY"], Date.now(), { actorId: actor.id, context: "conversation" });
  const channelConversation: Conversation = {
    kind: "channel",
    threadRef: "C1:memory",
    channelRef: "C1",
    audience: [actor],
    publishMembers: [actor],
  };
  const prompt = await orchestrator.handleTurn({
    surface: "test",
    actor,
    conversation: channelConversation,
    text: "!sysprompt",
    origin: { kind: "human" },
  });
  assert.doesNotMatch(prompt.reply ?? "", /Sharing posture: Open/);
  assert.doesNotMatch(prompt.reply ?? "", /PERSONAL_OPEN_MEMORY/);

  await orchestrator.handleTurn({
    surface: "test",
    actor,
    conversation: { ...channelConversation, threadRef: "C1:capture" },
    text: "!memoryremember ROOM_ONLY_MEMORY",
    origin: { kind: "human" },
  });
  assert.match(await memory.read(channelScope), /ROOM_ONLY_MEMORY/);
  assert.doesNotMatch(await memory.read(personal), /ROOM_ONLY_MEMORY/);

  const search = await orchestrator.handleTurn(
    dm("dm:U1:open-search", "!memorysearch ROOM_ONLY_MEMORY", {
      origin: { kind: "human" },
    }),
  );
  assert.match(search.reply ?? "", /\[channel:C1\].*ROOM_ONLY_MEMORY/);
  const decisionId = "5".repeat(32);
  await files.put({
    id: decisionId,
    ownerScopeId: channelScope,
    createdBy: actor.id,
    name: "decision.txt",
    path: "decision.txt",
    mimetype: "text/plain",
    data: Buffer.from("ROOM_DECISION_FILE"),
    direction: "in",
  });
  const sharedFile = await orchestrator.handleTurn(
    dm("dm:U1:room-file", `!read shared/open-channel-C1/${decisionId}/decision.txt`, { origin: { kind: "human" } }),
  );
  assert.equal(sharedFile.reply, "ROOM_DECISION_FILE");

  const dmPrompt = await orchestrator.handleTurn(
    dm("dm:U1:search-only", "!sysprompt\nROOM_ONLY_MEMORY", {
      origin: { kind: "human" },
    }),
  );
  assert.match(dmPrompt.reply ?? "", /### #room[\s\S]*ROOM_ONLY_MEMORY/);
  assert.match(dmPrompt.reply ?? "", /<environment>[^]*## What you remember\n/);
  assert.doesNotMatch(dmPrompt.reply ?? "", /apply it only if that tag matches here/);

  await setMember(false);
  const revoked = await orchestrator.handleTurn(
    dm("dm:U1:revoked", "!memorysearch ROOM_ONLY_MEMORY", {
      origin: { kind: "human" },
    }),
  );
  assert.doesNotMatch(revoked.reply ?? "", /ROOM_ONLY_MEMORY/);
  const revokedFile = await orchestrator.handleTurn(
    dm("dm:U1:room-file", `!read shared/open-channel-C1/${decisionId}/decision.txt`, { origin: { kind: "human" } }),
  );
  assert.doesNotMatch(revokedFile.reply ?? "", /ROOM_DECISION_FILE/);

  await setMember(true);
  await config.setSharingPosture(channelScope, "isolated");
  const vetoed = await orchestrator.handleTurn(
    dm("dm:U1:vetoed", "!memorysearch ROOM_ONLY_MEMORY", {
      origin: { kind: "human" },
    }),
  );
  assert.doesNotMatch(vetoed.reply ?? "", /ROOM_ONLY_MEMORY/);
});

test("the system prompt is byte-identical across two turns a minute apart; the clock rides the environment note", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const { orchestrator: orch } = buildOrchestrator();

  const turn = (): OrchestratorInput =>
    dm("dm:U1:cache-stable", "!sysprompt", {
      timezone: "America/New_York",
      deliveryCandidates: [
        { target: "C1", label: "#general" },
        { target: "C2", label: "#random" },
      ],
    });
  const systemOf = (reply: string): string => reply.split("\n\n<environment>")[0]!;
  const environmentOf = (reply: string): string => reply.slice(systemOf(reply).length);

  const first = await orch.handleTurn(turn());
  t.mock.timers.tick(61_000);
  const second = await orch.handleTurn(turn());
  assert.equal(first.status, "ok");
  assert.equal(second.status, "ok");

  for (const title of ["Skills", "Where you are", "Where scheduled tasks post", "Sandboxes"]) {
    assert.ok(systemOf(first.reply ?? "").includes(`\n## ${title}\n`), `expected "## ${title}" in the system prompt`);
    assert.ok(!environmentOf(second.reply ?? "").includes(`\n## ${title}\n`));
  }
  assert.doesNotMatch(systemOf(first.reply ?? ""), /Local time|\d{4}-\d{2}-\d{2}/);
  assert.match(environmentOf(first.reply ?? ""), /Local time: \S+ \d\d:\d\d E[SD]T \(America\/New_York\)/);
  assert.notEqual(environmentOf(second.reply ?? ""), environmentOf(first.reply ?? ""), "the clock moved a minute");
  assert.equal(
    systemOf(second.reply ?? ""),
    systemOf(first.reply ?? ""),
    "the system prompt must be byte-identical across turns or every cached message block behind it is invalidated",
  );
});

test("the cached prefix survives skill-store reordering + a recordUse-style metadata update", async () => {
  const mkSkill = (name: string, lastUsedAt?: number) => ({
    skill: { manifest: { name, description: `does ${name}` }, lastUsedAt },
    shadowed: [],
  });
  let visible = [mkSkill("alpha"), mkSkill("midway"), mkSkill("zeta")];
  const churningSkills = { visibleFor: async () => [...visible] } as unknown as SkillStore;
  const { orchestrator: orch } = buildOrchestrator({ skills: churningSkills });

  const prefixOf = (prompt: string): string => prompt.split("\n\n<environment>")[0]!;
  const turn = () => dm("dm:U1:skill-order", "!sysprompt", { timezone: "America/New_York" });

  const first = await orch.handleTurn(turn());
  assert.equal(first.status, "ok");

  visible = [mkSkill("zeta", Date.now()), mkSkill("alpha"), mkSkill("midway")];
  const second = await orch.handleTurn(turn());
  assert.equal(second.status, "ok");

  const prefixA = prefixOf(first.reply ?? "");
  assert.ok(prefixA.includes("\n- alpha — ") && prefixA.includes("\n- zeta — "), "skills render in the system prompt");
  assert.equal(
    prefixOf(second.reply ?? ""),
    prefixA,
    "a store-order shuffle + lastUsedAt update must not change a byte of the cached prefix",
  );
});

test("standing obligations: this scope's pending triggers render; other scopes' and immediate one-shots don't", async () => {
  const crons = createCronStore(testMap(), { fires: createPostgresCronFireStore(testDatabaseUrl()) });
  const base = { owner: actor.id, createdBy: actor.id, ownerScopeId: scopeId("personal", actor.id) };
  await crons.create({
    ...base,
    schedule: { everyMs: 300_000 },
    title: "Vendor status",
    action: "poll the vendor status page",
  });
  await crons.create({
    ...base,
    schedule: { firstFireAt: Date.now() + 86_400_000 },
    title: "Legal follow-up",
    action: "follow up with legal",
  });
  await crons.create({ ...base, schedule: { firstFireAt: Date.now() - 1000 }, message: "hi alice" });
  await crons.create({
    ...base,
    ownerScopeId: scopeId("channel", "C9"),
    schedule: { everyMs: 300_000 },
    action: "channel-only digest",
  });

  const { orchestrator: orch } = buildOrchestrator({ crons });
  const b = await orch.handleTurn(dm("dm:U1:obl", "!sysprompt"));
  assert.equal(b.status, "ok");
  const prompt = b.reply ?? "";

  assert.match(prompt, /schedule the wake-up in the same turn/);
  assert.match(prompt, /\n## Crons scheduled here \(America\/Los_Angeles\)\n/);
  assert.match(prompt, /Vendor status — every 5 min$/m);
  assert.match(prompt, /Legal follow-up — once at/);
  assert.doesNotMatch(prompt, /poll the vendor status page|follow up with legal/);
  assert.doesNotMatch(prompt, /hi alice/);
  assert.doesNotMatch(prompt, /channel-only digest/);
});

test("sandboxes render as one provider line without the substrate spec; no resize menu renders", async () => {
  const sized: Sandbox = {
    ...fakeSandbox(),
    profile: {
      ...fakeSandbox().profile,
      spec: { ...fakeSandbox().profile.spec, cpus: 4, memoryMb: 8192 },
    },
  };
  const b = await buildOrchestrator({ sandbox: sized }).orchestrator.handleTurn(dm("dm:U1:rz1", "!sysprompt"));
  assert.equal(b.status, "ok");
  const prompt = b.reply ?? "";
  assert.doesNotMatch(prompt, /## Resizing this computer/);
  assert.match(prompt, /\n## Sandboxes\n\S+ \(default\)/);
  assert.doesNotMatch(prompt, /vCPU|GB RAM/);
});

test("Slack turns get the terse-response style instruction; other surfaces do not", async () => {
  const { orchestrator: orch } = buildOrchestrator();

  const slack = await orch.handleTurn(slackDm("dm:U1:slack-style", "!sysprompt"));
  assert.equal(slack.status, "ok");
  assert.doesNotMatch(slack.reply ?? "", /## Talking on Slack/);
  assert.match(slack.reply ?? "", /This is Slack: keep each reply to a couple of sentences/);

  const nonSlack = await orch.handleTurn(dm("dm:U1:non-slack-style", "!sysprompt"));
  assert.equal(nonSlack.status, "ok");
  assert.doesNotMatch(nonSlack.reply ?? "", /## Talking on Slack/);
  assert.doesNotMatch(nonSlack.reply ?? "", /a couple of sentences/);
});

test("a project session names its linked Slack home channel; unlinked projects get no block", async () => {
  const managedGroups = {
    recognizes: (ref: string) => ref.startsWith("web-project-"),
    membership: async () => true,
    members: async () => [actor.id],
    version: async () => "1",
    withVersion: async <T>(_ref: string, _version: string | undefined, fn: () => Promise<T>) => fn(),
    slackChannel: async (ref: string) =>
      ref === "web-project-linked" ? { channelId: "C-ENG", channelName } : undefined,
  };
  let channelName = "eng";
  const securityScreener: SecurityScreener = {
    provider: "test",
    classify: async ({ payload }) => ({
      verdict: { decision: payload.includes("hold-me") ? "strict" : "auto" },
      score: 0,
      threshold: 1,
    }),
  };
  const { orchestrator: orch } = buildOrchestrator({ managedGroups, securityScreener });

  const group = (ref: string, thread: string): OrchestratorInput => ({
    surface: "test",
    actor,
    conversation: {
      kind: "group",
      threadRef: thread,
      channelRef: ref,
      channelName: "Proj",
      audience: [actor],
    } as Conversation,
    text: "!sysprompt",
    scopeVersion: "1",
    sessionParticipantIds: [actor.id],
    origin: { kind: "direct" },
  });

  const linked = await orch.handleTurn(group("web-project-linked", "grp:linked:1"));
  assert.equal(linked.status, "ok", `refused: ${(linked as { reason?: string }).reason}`);
  const prompt = linked.reply ?? "";
  assert.match(prompt, /## Project home channel/);
  assert.match(prompt, /#eng/);
  assert.match(prompt, /channel: "eng"/);
  channelName = "hold-me";
  const holdTurn = group("web-project-linked", "grp:linked:2");
  const requestId = (await orch.handleTurn(holdTurn)).pendingApprovals![0]!.requestId;
  channelName = "hold-me again";
  assert.ok((await orch.handleTurn({ ...holdTurn, approval: { requestId, approved: true } })).pendingApprovals);
  channelName = "hold-me once more";
  assert.equal((await orch.handleTurn({ ...holdTurn, approval: { requestId, approved: false } })).status, "refused");

  const unlinked = await orch.handleTurn(group("web-project-bare", "grp:bare:1"));
  assert.equal(unlinked.status, "ok");
  assert.ok(!(unlinked.reply ?? "").includes("## Project home channel"));
});

for (const surfaceTools of [false, true]) {
  test(`automatic memory is injected once, then only updates (${surfaceTools ? "spine" : "DM"})`, async () => {
    const base = createMockAgent();
    const seen: AgentTurnInput[] = [];
    const agent: Agent = {
      ...base,
      runTurn: async (turn) => {
        seen.push(turn);
        await turn.emit({ kind: "UserMessage", text: turn.input });
        await turn.emit({ kind: "AgentMessage", text: "ok" });
        return { reply: "ok" };
      },
    };
    const { orchestrator, memory, sessions } = buildOrchestrator({ agent });
    const personal = scopeId("personal", actor.id);
    await memory.capture(personal, ["ALPHA_MARKER", "BETA_MARKER"], Date.now());
    const input = slackDm("memory-once", "hello", { surfaceTools });
    const first = await orchestrator.handleTurn(input);
    assert.equal(first.status, "ok");
    assert.match(seen[0]!.environment!, /ALPHA_MARKER/);
    await orchestrator.handleTurn({ ...input, text: "next" });
    assert.doesNotMatch(seen[1]!.environment ?? "", /ALPHA_MARKER|BETA_MARKER|What you remember/);
    const beta = (await memory.facts!(personal)).find((fact) => fact.text.includes("BETA_MARKER"))!;
    await memory.delete!(personal, [beta.id]);
    await memory.capture(personal, ["GAMMA_MARKER"], Date.now());
    await orchestrator.handleTurn({ ...input, text: "third" });
    assert.doesNotMatch(seen[2]!.environment!, /ALPHA_MARKER/);
    assert.match(seen[2]!.environment!, /GAMMA_MARKER/);
    assert.match(seen[2]!.environment!, /\nU1: 1 earlier fact was consolidated or removed/);
    const items = await sessions.getItems(first.sessionId!);
    const users = items.filter((item) => USER_ITEM_KINDS.includes(item.kind));
    assert.match(JSON.stringify(users[0]!.body), /memoryRecall/);
    assert.doesNotMatch(JSON.stringify(users[1]), /ALPHA_MARKER|BETA_MARKER/);
  });
}

test("scheduled-work narrowing resets the system prompt without rewriting history", async () => {
  const crons = createCronStore(testMap(), { fires: createPostgresCronFireStore(testDatabaseUrl()) });
  const sandbox = fakeSandbox();
  const seen: AgentTurnInput[] = [];
  const agent = createMockAgent();
  const runTurn = agent.runTurn;
  agent.runTurn = async (turn) => {
    seen.push(turn);
    return runTurn(turn);
  };
  const { orchestrator, sessions } = buildOrchestrator({ crons, sandbox, agent });
  const input = dm("dm:U1:snapshot-cache", "hello");
  const first = await orchestrator.handleTurn(input);
  assert.equal(first.status, "ok");
  const originalItems = await sessions.getItems(first.sessionId!);
  const cron = await crons.create({
    owner: actor.id,
    createdBy: actor.id,
    ownerScopeId: scopeId("personal", actor.id),
    schedule: { everyMs: 300_000 },
    title: "Synthetic status",
    action: "check the synthetic status page",
  });
  sandbox.profile.spec = { os: "Other Linux", cpus: 8, workdir: "/new/workspace", homeDir: "/new/home" };
  assert.equal((await orchestrator.handleTurn({ ...input, text: "next" })).status, "ok");
  await crons.setEnabled(cron.id, false);
  assert.equal((await orchestrator.handleTurn({ ...input, text: "third" })).status, "ok");
  delete sandbox.profile.spec;
  crons.ownedBy = async () => {
    throw new Error("inventory unavailable");
  };
  assert.equal((await orchestrator.handleTurn({ ...input, text: "fourth" })).status, "ok");
  assert.match(seen[0]!.systemPrompt, /Nothing is scheduled here/);
  assert.match(seen[1]!.systemPrompt, /Synthetic status/);
  assert.doesNotMatch(seen[2]!.systemPrompt, /Synthetic status/);
  assert.doesNotMatch(seen[2]!.environment ?? "", /Synthetic status|Removed/);
  assert.match(seen[3]!.systemPrompt, /Scheduled-work status is unavailable/);
  for (const turn of seen) assert.doesNotMatch(turn.environment ?? "", /Other Linux|8 vCPU|\/new\/workspace/);
  assert.deepEqual(seen[1]!.history, originalItems);
  assert.deepEqual((await sessions.getItems(first.sessionId!)).slice(0, originalItems.length), originalItems);
});

for (const mode of ["safe", "blocked", "unavailable", "ordinary", "observe"] as const) {
  test(`live inbox steering refreshes context with ${mode} screening`, async () => {
    const agent = createMockAgent();
    const thread = mode === "ordinary" ? "web:alice:default" : "web:alice:inbox";
    let prepared: Awaited<ReturnType<NonNullable<AgentTurnInput["prepareSteer"]>>> | undefined;
    agent.runTurn = async (turn) => {
      prepared = await turn.prepareSteer!("summarize again", {
        surface: "web",
        actor: { externalId: actor.id },
        conversation: { kind: "dm", threadRef: thread },
        text: "summarize again",
        conversationHeader: "UPDATED_INBOX_SNAPSHOT",
      });
      return { reply: "done" };
    };
    let refreshedScreens = 0;
    const securityScreener: SecurityScreener = {
      provider: "test",
      classify: async ({ payload }) => {
        if (payload.includes("UPDATED_INBOX_SNAPSHOT")) {
          refreshedScreens++;
          if (mode === "unavailable") throw new Error("screen unavailable");
          if (mode === "blocked") return { verdict: { decision: "strict" }, score: 1, threshold: 1 };
        }
        return { verdict: { decision: "auto" }, score: 0, threshold: 1 };
      },
    };
    const { orchestrator, config } = buildOrchestrator({ agent, securityScreener });
    if (mode === "observe") await config.setSecurityPosture(scopeId("org", ORG), "dangerous");
    const result = await orchestrator.handleTurn(dm(thread, "hello", { surface: "web" }));
    assert.equal(result.status, "ok", result.reason);
    if (mode === "safe" || mode === "observe") assert.match(prepared!.text, /UPDATED_INBOX_SNAPSHOT/);
    else if (mode === "ordinary") assert.equal(prepared!.text, "summarize again");
    else {
      assert.doesNotMatch(prepared!.text, /UPDATED_INBOX_SNAPSHOT/);
      assert.match(prepared!.text, /withheld/);
    }
    if (mode === "ordinary") assert.equal(refreshedScreens, 0);
    else assert.ok(refreshedScreens > 0);
  });
}

test("a shared thread keeps one byte-identical system prompt until compaction or narrowing; additive changes emit once", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const teammate: Principal = { id: "U2", type: "internal", displayName: "Teammate" };
  const crons = createCronStore(testMap(), { fires: createPostgresCronFireStore(testDatabaseUrl()) });
  const keychain = createKeychain({
    lock: testAdvisoryLock(),
    creds: testMap(),
    grants: testMap(),
    asks: testMap(),
    key: deriveConnectorKey("stable-prompt-test"),
  });
  const npm = await keychain.save({
    ownerId: actor.id,
    service: "npm",
    secret: "npm_x",
    envKey: "NPM_TOKEN",
    expiresAt: Date.now() + 3_600_000,
  });
  await keychain.createGrant({
    credentialId: npm.id,
    ownerId: actor.id,
    audienceScopeId: scopeId("channel", "C1"),
    mode: "standing",
    purpose: "publish packages",
  });
  await keychain.save({ ownerId: actor.id, service: "stripe", secret: "s2", envKey: "PERSONAL_STRIPE_KEY" });
  let activePersona: { id: string; name: string; instructions: string } | null = null;
  const personas: OrchestratorDeps["personas"] = {
    forTurn: async () =>
      activePersona && {
        persona: { ...activePersona, description: "", createdBy: actor.id, createdAt: 1, updatedAt: 1, version: 1 },
        scope: scopeId("persona", activePersona.id),
      },
    startOnDefaultModel: async (s) => s,
    adopt: async (s) => s,
    summaries: async () => [],
  };
  const admin = {
    adminStatusOf: async (_tenant: Parameters<AdminService["adminStatusOf"]>[0], p: Principal) => ({
      isAdmin: p.id === actor.id,
    }),
    listGrants: async () => [{ principalId: actor.id, role: "org_admin", scopeId: scopeId("org", ORG) }],
  } as unknown as AdminService;
  const promptSnapshots = testMap<import("../src/core/orchestrator/prompt-snapshot.ts").PromptSnapshot>();
  const { orchestrator, sessions, config, files } = buildOrchestrator({
    crons,
    keychain,
    admin,
    personas,
    promptSnapshots,
    skills: {
      visibleFor: async (scopes: readonly string[]) =>
        scopes.includes(scopeId("org", ORG))
          ? [{ skill: { manifest: { name: "deploy", description: "Deploy the app" } }, shadowed: [] }]
          : [],
    } as unknown as SkillStore,
    isCurrentSharedScopeMember: async () => true,
    brokeredTools: [
      {
        service: "acmecli",
        binary: "acmecli",
        roots: [],
        broker: { kind: "aws-role", roleArnEnv: "R", sessionActions: [] },
      },
    ],
    layerBrokerFor: () => ({
      credsForActor: async () => {
        throw new Error("unused");
      },
    }),
  });
  await config.setSoul(scopeId("org", ORG), "ORG_SECRET_GUIDANCE");
  await files.put({
    id: "9".repeat(32),
    ownerScopeId: personalScope(actor.id),
    createdBy: actor.id,
    name: "p.txt",
    path: "p.txt",
    mimetype: "text/plain",
    data: Buffer.from("x"),
    direction: "in",
  });
  const addCron = (title: string, cron: string) =>
    crons.create({
      owner: actor.id,
      createdBy: actor.id,
      ownerScopeId: scopeId("channel", "C1"),
      schedule: { cron, timezone: "America/Los_Angeles" },
      title,
      action: title,
    });
  const thread = "C1:stable-thread";
  const turn = async (
    speaker: Principal,
    origin: OrchestratorInput["origin"] = { kind: "human" },
    extra: Partial<OrchestratorInput> = {},
  ) => {
    const result = await orchestrator.handleTurn({
      surface: "test",
      actor: speaker,
      conversation: {
        kind: "channel",
        threadRef: thread,
        channelRef: "C1",
        audience: [actor, teammate],
        publishMembers: [actor, teammate],
      },
      text: "!sysprompt",
      origin,
      ...extra,
    });
    assert.equal(result.status, "ok", result.reason);
    const reply = result.reply ?? "";
    const system = reply.split("\n\n<environment>")[0]!;
    return { system, environment: reply.slice(system.length) };
  };

  await addCron("Daily check", "0 8 * * 1");
  const first = await turn(actor);
  assert.doesNotMatch(first.system, /role broker for U1/);
  assert.match(first.environment, /The sender is an org admin\./);
  assert.doesNotMatch(first.environment, /Changed since the system prompt/);

  const second = await turn(teammate);
  assert.equal(second.system, first.system, "a different speaker must not change a byte of the system prompt");
  assert.doesNotMatch(second.environment, /org admin|Changed since the system prompt/);

  await addCron("Weekly digest", "0 9 * * 1");
  const third = await turn(teammate);
  assert.equal(third.system, first.system, "an additive cron must not change the system prompt");
  assert.match(third.environment, /Added to "Crons scheduled here[^"]*":\n- Weekly digest/);

  const fired = await turn(actor, { kind: "automation", destination: { type: "test", target: thread } });
  assert.equal(fired.system, first.system, "a scheduled fire must not change the system prompt");
  assert.match(fired.environment, /scheduled trigger/);
  assert.doesNotMatch(fired.environment, /Weekly digest|Changed since the system prompt/);

  await addCron("Afternoon brief", "0 14 * * 1");
  const fourth = await turn(teammate);
  assert.equal(fourth.system, first.system);
  assert.match(fourth.environment, /Afternoon brief/);
  assert.doesNotMatch(fourth.environment, /Weekly digest/);

  t.mock.timers.tick(2 * 3_600_000);
  const expired = await turn(actor, { kind: "automation", destination: { type: "test", target: thread } });
  assert.notEqual(expired.system, first.system, "an expired credential must reset the system prompt");
  assert.match(expired.system, /Weekly digest/);
  assert.doesNotMatch(expired.system, /NPM_TOKEN/);
  assert.doesNotMatch(expired.environment, /NPM_TOKEN|Removed/);
  const afterExpired = await turn(teammate);
  assert.equal(afterExpired.system, expired.system);
  assert.doesNotMatch(afterExpired.environment, /runs differently from the session/);

  await addCron("Friday review", "0 17 * * 5");
  const session = (await sessions.getByThread(thread))!;
  const items = await sessions.getItems(session.id);
  await sessions.append(
    { sessionId: session.id },
    { kind: "ContextCompaction", throughSeq: items.at(-1)!.seq, text: "earlier work" },
  );
  const compacted = await turn(actor);
  assert.notEqual(compacted.system, expired.system, "compaction re-snapshots the system prompt");
  assert.match(compacted.system, /Friday review/);
  assert.doesNotMatch(compacted.environment, /Changed since the system prompt/);
  assert.equal((await turn(teammate)).system, compacted.system);

  await config.setSharingPosture(scopeId("org", ORG), "open");
  activePersona = { id: "p-a", name: "Alpha", instructions: "ALPHA_SECRET" };
  const openInternal = await turn(actor);
  for (const s of [
    "ORG_SECRET_GUIDANCE",
    "PERSONAL_STRIPE_KEY",
    "Deploy the app",
    "1 file is shared",
    "Teammate",
    "Acting for an org admin",
    "ALPHA_SECRET",
  ])
    assert.ok(openInternal.system.includes(s), s);
  const gRef = "guests:slack:W1:C1";
  const gSess = await sessions.getOrCreateByThread(
    `${gRef}:1`,
    "channel",
    scopeId("channel", gRef),
    undefined,
    "slack",
  );
  await promptSnapshots.put(gSess.id, (await promptSnapshots.get(session.id))!);
  const guest = await turn(
    actor,
    { kind: "human" },
    {
      surface: "slack",
      conversation: {
        kind: "channel",
        threadRef: `${gRef}:1`,
        channelRef: gRef,
        audience: [actor, { id: "U_EXT", type: "guest" }],
      },
      surfaceOrigin: {
        author: { surface: "slack", account: "W1", id: actor.id },
        workspace: "W1",
        audience: "external",
        access: { companyDomains: [], companyTeamIds: [], serviceCredentials: [] },
        guests: true,
      },
    },
  );
  assert.match(guest.system, /guests from outside your organization/);
  for (const s of [
    "ORG_SECRET_GUIDANCE",
    "PERSONAL_STRIPE_KEY",
    "Deploy the app",
    "file is shared",
    "Teammate",
    "Acting for an org admin",
    "ALPHA_SECRET",
    "Changed since the system prompt",
    "Removed",
  ])
    assert.ok(!guest.system.includes(s) && !guest.environment.includes(s), s);

  await config.setSharingPosture(scopeId("org", ORG), "isolated");
  const iso = await turn(actor);
  assert.ok(
    !iso.system.includes("PERSONAL_STRIPE_KEY") &&
      !iso.environment.includes("PERSONAL_STRIPE_KEY") &&
      !iso.environment.includes("Removed"),
  );

  activePersona = { id: "p-b", name: "Beta", instructions: "BETA_SECRET" };
  const pb = await turn(actor);
  assert.ok(
    pb.system.includes("BETA_SECRET") &&
      !pb.system.includes("ALPHA_SECRET") &&
      !pb.environment.includes("ALPHA_SECRET"),
  );
  activePersona = null;
  const pn = await turn(actor);
  assert.ok(!pn.system.includes("BETA_SECRET") && !pn.environment.includes("BETA_SECRET"));

  const diff = promptChanges(
    "## Org\n```sh\n# c\n## fake\n```\nkeep\nSECRET_LINE\n## One\nONLY_SECRET\n~~~\n### t\n~~~",
    "## Org\n```sh\n# c\n## fake\n```\nkeep\nNEW_LINE\n## One\n~~~\n### t\n~~~",
  );
  assert.match(diff, /Added to "Org":\nNEW_LINE/);
  assert.doesNotMatch(diff, /SECRET_LINE|ONLY_SECRET|fake|### t/);
});

test("every message says which app and which Mac it was sent from", async () => {
  const { orchestrator, sessions } = buildOrchestrator({});
  const threadRef = "web:U1:clients";
  const turn = async (clientSurface: "desktop" | "browser", desktopName?: string) => {
    const result = await orchestrator.handleTurn({
      surface: "web",
      actor,
      conversation: { kind: "dm", threadRef, audience: [actor] },
      text: "!sysprompt",
      origin: { kind: "human" },
      clientSurface,
      ...(desktopName ? { desktopClientId: crypto.randomUUID(), desktopName } : {}),
    });
    const reply = result.reply ?? "";
    const system = reply.split("\n\n<environment>")[0]!;
    return { system, environment: reply.slice(system.length) };
  };
  const desktop = await turn("desktop");
  assert.match(desktop.environment, /^Sent from the QM desktop app\.$/m);
  assert.doesNotMatch(desktop.system, /Sent from the QM desktop app\.|web app|Web DM/);
  const laptop = await turn("desktop", "Ada's MacBook Pro");
  assert.equal(laptop.system, desktop.system);
  assert.match(laptop.environment, /^Sent from the QM desktop app on Ada's MacBook Pro\.$/m);
  const laptopAgain = await turn("desktop", "Ada's MacBook Pro");
  assert.match(laptopAgain.environment, /^Sent from the QM desktop app on Ada's MacBook Pro\.$/m);
  const studio = await turn("desktop", "Ada's Mac Studio");
  assert.match(studio.environment, /^Sent from the QM desktop app on Ada's Mac Studio\.$/m);
  const browser = await turn("browser");
  assert.equal(browser.system, desktop.system);
  assert.match(browser.environment, /^Sent from a web browser\.$/m);
  assert.doesNotMatch(browser.environment, /Changed since the system prompt|desktop app/);
  const session = await sessions.getByThread(threadRef);
  const stored = (await sessions.getItems(session!.id))
    .filter((item) => item.kind === "UserMessage")
    .map((item) => item.body.clientSurface as { client: string; desktopName?: string; desktopClientId?: string });
  assert.deepEqual(
    stored.map(({ client, desktopName }) => [client, desktopName]),
    [
      ["desktop", undefined],
      ["desktop", "Ada's MacBook Pro"],
      ["desktop", "Ada's MacBook Pro"],
      ["desktop", "Ada's Mac Studio"],
      ["browser", undefined],
    ],
  );
  assert.equal(typeof stored[3]!.desktopClientId, "string");
});

test("consecutive automated resumes keep stored surface, gateway context, and cron destinations", async () => {
  const { orchestrator, sessions } = buildOrchestrator({});
  const conversation = { kind: "channel" as const, threadRef: "C_R4:1", channelRef: "C_R4", audience: [actor] };
  const gatewayContext = { location: "#ops", botHandle: "@qmbot", hostIds: { channel: "C_R4", thread_ts: "1" } };
  const deliveryCandidates = [
    { target: "C_R4:1", label: "this thread" },
    { target: "C_R4", label: "#ops (the whole channel)" },
  ];
  const run = async (overrides: Partial<OrchestratorInput>) => {
    const res = await orchestrator.handleTurn({
      surface: "slack",
      actor,
      conversation,
      text: "!sysprompt",
      origin: { kind: "human" },
      ...overrides,
    });
    const [system, env = ""] = (res.reply ?? "").split("\n\n<environment>");
    return { system: system!, env };
  };
  const t1 = await run({ gatewayContext, deliveryTarget: "C_R4:1", deliveryCandidates });
  assert.match(t1.system, /#ops/);
  assert.match(t1.system, /Where scheduled tasks post/);
  const r1 = await run({ surface: "keychain-ask", origin: { kind: "automation", fire: true } });
  const r2 = await run({ surface: "approval", origin: { kind: "automation", fire: true } });
  const t4 = await run({ gatewayContext, deliveryTarget: "C_R4:1", deliveryCandidates });
  assert.equal(r1.system, t1.system);
  assert.equal(r2.system, t1.system);
  assert.equal(t4.system, t1.system);
  assert.doesNotMatch(r2.system, /type.*approval|Approval conversation/i);
  assert.equal((await sessions.getByThread("C_R4:1"))?.spawnMeta?.gatewayContext?.location, "#ops");
  const webCross = await run({ surface: "web", origin: { kind: "automation", fire: true } });
  assert.doesNotMatch(webCross.system, /#ops/);
  const explicitDest = { type: "slack", target: "C_OTHER:9", project: { id: "P1", name: "Ops" }, threadTs: "9" };
  const resolved = resolveTurnDelivery({
    deps: { signingSecret: "s", apiBaseUrl: "https://api.test" },
    input: {
      surface: "slack",
      actor,
      conversation,
      text: "ping",
      origin: { kind: "automation", fire: true, destination: explicitDest },
      surfaceTools: true,
      deliveryTarget: "C_R4:1",
      deliveryCandidates,
    },
    scopeId: scopeId("channel", "C_R4"),
    persona: null,
  });
  assert.deepEqual(resolved.defaultDestination, explicitDest);
  assert.equal(resolved.delivery.candidates.length, 2);
});

test("prompt snapshots handle deeply nested/setext/HTML Markdown, preserve keepFrame, refresh evicted deltas with zero steady-state writes, and avoid continuation duplicates", async () => {
  const store = testMap<PromptSnapshot>();
  const deep = `## Org\n${">".repeat(5000)}x\n${"> - ".repeat(2000)}y\n\`\`\`md\n## fake\n\`\`\`\n<!-- open\n## Next\nkeep`;
  await systemPromptSnapshot(store, "s-deep", {
    epoch: 5,
    external: false,
    personaId: null,
    frame: "human-frame",
    body: deep,
  });
  const additive = await systemPromptSnapshot(store, "s-deep", {
    epoch: 5,
    external: false,
    personaId: null,
    frame: "human-frame",
    body: `${deep}\nADDED_SETEXT\n---`,
  });
  assert.match(additive.changes, /Added to "Next":\nADDED_SETEXT\n---/);
  assert.doesNotMatch(additive.changes, /fake/);
  const compactedResumed = await systemPromptSnapshot(
    store,
    "s-deep",
    { epoch: 8, external: false, personaId: null, frame: "auto-frame", body: "## Next\nkeep" },
    { keepFrame: true },
  );
  assert.equal(compactedResumed.snapshot.epoch, 8);
  assert.equal(compactedResumed.snapshot.frame, "human-frame");
  const baseAgent = createMockAgent();
  let handoffOnce = false;
  const continuationEnvs: string[] = [];
  const continuationSystems: string[] = [];
  const boundAgent: Agent = {
    ...baseAgent,
    compactHistory: undefined,
    contextTokenBudget: () => 2500,
    async runTurn(input) {
      if (handoffOnce) {
        handoffOnce = false;
        continuationSystems.push(input.systemPrompt);
        continuationEnvs.push(input.environment ?? "");
        const res = await baseAgent.runTurn(input);
        return { ...res, runtimeHandoff: { choice: { modelId: "claude-sonnet-5" }, lifetime: "task" } };
      }
      if (continuationEnvs.length === 1) {
        continuationSystems.push(input.systemPrompt);
        continuationEnvs.push(input.environment ?? "");
      }
      return baseAgent.runTurn(input);
    },
  };
  let snapshotUpdates = 0;
  const rawSnapshots = testMap<PromptSnapshot>();
  const promptSnapshots: typeof rawSnapshots = {
    ...rawSnapshots,
    update: async (key, fn) => {
      snapshotUpdates += 1;
      return rawSnapshots.update(key, fn);
    },
  };
  const { orchestrator, config } = buildOrchestrator({
    agent: boundAgent,
    promptSnapshots,
    runtime: createRuntimeService(
      { config: testConfigStore(ORG), baseModelDefault: "claude-sonnet-5" },
      { authorizesCapabilityScope: async () => true },
    ),
  });
  const conv = { kind: "channel" as const, threadRef: "C_EVICT:1", channelRef: "C_EVICT", audience: [actor] };
  const turn = async (text: string, clientSurface?: "desktop" | "browser") => {
    const res = await orchestrator.handleTurn({
      surface: "slack",
      actor,
      conversation: conv,
      text,
      origin: { kind: "human" },
      ...(clientSurface ? { clientSurface } : {}),
    });
    return (res.reply ?? "").split("\n\n<environment>")[0]!;
  };
  const s1 = await turn("!sysprompt", "desktop");
  assert.doesNotMatch(s1, /EVICT_SURVIVED_RULE/);
  await config.setSoul(scopeId("channel", "C_EVICT"), "EVICT_SURVIVED_RULE");
  handoffOnce = true;
  await turn("!sysprompt", "browser");
  assert.deepEqual(continuationSystems, [s1, s1]);
  assert.match(continuationEnvs[0] ?? "", /EVICT_SURVIVED_RULE/);
  assert.match(continuationEnvs[0] ?? "", /Sent from a web browser/);
  assert.doesNotMatch(continuationEnvs[1] ?? "", /EVICT_SURVIVED_RULE|Sent from a web browser/);
  for (let i = 0; i < 6; i++) await turn(`filler-${i}-${"x".repeat(2500)}`);
  const sAfter = await turn("!sysprompt");
  assert.match(sAfter, /EVICT_SURVIVED_RULE/);
  snapshotUpdates = 0;
  for (let i = 0; i < 3; i++) await turn(`steady-${i}-${"x".repeat(2500)}`);
  assert.equal(snapshotUpdates, 0);
});

test("every turn declares the desktop tool, whichever app or trigger sent it", async (t) => {
  const requests = recordRequests(t);
  const gateway = { url: "https://gateway.test", apiKey: "k", apiKeyHeader: "api-key", actorKey: "test-actor-key" };
  const routes = createModelRoutes({
    defaultModelId: "claude-haiku-4-5",
    modelGateway: { ...gateway, models: { "claude-haiku-4-5": "m" } },
  });
  const { orchestrator } = buildOrchestrator({ agent: createAgent({ routes }) });
  const tools = async (input: OrchestratorInput) => {
    await orchestrator.handleTurn(input);
    const body = JSON.parse(requests.findLast((request) => request.headers.get("x-qm-purpose") === "turn")!.body);
    return body.tools.map((tool: { name: string }) => tool.name);
  };
  for (const input of [
    slackDm("slack:D1:desktop-tool", "hi", { origin: { kind: "human" } }),
    dm("cron:c1:desktop-tool", "tick", { origin: { kind: "automation" } }),
    dm("web:U1:desktop-tool", "hi", { surface: "web", origin: { kind: "human" }, clientSurface: "browser" }),
  ])
    assert.ok((await tools(input)).includes("desktop"), input.conversation.threadRef);
});

test("a live turn in an app edit chat gets a small prompt of its own and six tools, whatever prompt that chat had saved", async (t) => {
  const requests = recordRequests(t);
  const gateway = { url: "https://gateway.test", apiKey: "k", apiKeyHeader: "api-key", actorKey: "test-actor-key" };
  const routes = createModelRoutes({
    defaultModelId: "claude-haiku-4-5",
    modelGateway: { ...gateway, models: { "claude-haiku-4-5": "m" } },
  });
  const { orchestrator, config } = buildOrchestrator({
    agent: createAgent({ routes }),
  });
  await config.setSoul(scopeId("org", ORG), "ORG_RULE");
  const sent = async (thread: string, note: string, origin?: OrchestratorInput["origin"]) => {
    const turn = dm(thread, "edit the app", { surface: "web", conversationHeader: note, origin });
    await postTurn({
      body: {
        surface: "web",
        text: turn.text,
        actor: { externalId: actor.id },
        conversation: turn.conversation,
        conversationHeader: note,
        surfaceBriefing: { name: "Drawer", state: "CLICKED_ELEMENT" },
      },
      url: new URL("https://qm.test/turn"),
      res: { getHeader() {}, writeHead() {}, end() {} },
      app: {
        turn: (request: TurnRequest) =>
          orchestrator.handleTurn({ ...turn, conversationHeader: request.conversationHeader }),
      },
    } as unknown as ApiCtx);
    const body = JSON.parse(requests.findLast((request) => request.headers.get("x-qm-purpose") === "turn")!.body);
    return {
      system: JSON.stringify(body.system),
      message: JSON.stringify(body.messages.at(-1)),
      tools: body.tools.map((tool: { name: string }) => tool.name).sort(),
    };
  };
  const drawer = "web:U1:app-edit:notes";
  const general = await sent(drawer, "NOTE_0", { kind: "automation" });
  assert.ok(general.tools.includes("memory") && !general.tools.includes("app_files"));
  for (const carried of ["ORG_RULE", "Deploy the app"]) assert.ok(general.system.includes(carried), carried);
  for (const note of ["NOTE_1", "NOTE_2"]) {
    const edit = await sent(drawer, note);
    assert.deepEqual(edit.tools, ["app_files", "apps", "execute", "files", "history", "skills"]);
    assert.ok(edit.system.includes("ORG_RULE"));
    assert.ok(edit.message.includes(note) && edit.message.includes("CLICKED_ELEMENT"));
  }
});
