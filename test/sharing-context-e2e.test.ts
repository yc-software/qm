import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { createServer } from "../src/api/server.ts";
import { credentialHandle } from "../src/credentials/keychain.ts";
import { sessionVisibleTo } from "../src/sessions/session-rows.ts";
import { encodeRef, serviceCredRef } from "../src/acl/resource-ref.ts";
import "./support/auto-fake-sprites.ts";
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { buildApp } from "./support/build-app.ts";
import { testConfig, TEST_CAPABILITY_SECRET } from "./support/test-config.ts";
import { failedTurnError } from "./support/failed-turn.ts";
import { testTenant } from "./support/test-tenant.ts";
import { verifyCapabilityToken } from "../src/auth/capability-token.ts";
import type { Config } from "../src/config.ts";
import type { TurnRequest } from "../src/types.ts";
import { sleep } from "../src/util/async.ts";
import { testTenant as tenant } from "./support/test-tenant.ts";
import { parseScopeId, personalScope, scopeLabel, type ScopeId } from "../src/types.ts";

async function fixture(t: TestContext, config: Partial<Config> = {}) {
  const cfg = testConfig({ memoryCapture: "off", ...config });
  const built = buildApp(cfg);
  await built.config.hydrate?.();
  await built.identity.refresh();
  await built.deploymentLayerReady();
  t.after(async () => {
    built.scheduler.stop();
    await built.runtime.stop();
  });
  let members = ["U1", "U2", "U3"];
  const roster = async () => {
    await built.directory.replaceChannels(
      [{ channelId: "C1", name: "engineering", isPrivate: true }],
      members.map((principalId) => ({ channelId: "C1", principalId })),
    );
  };
  await roster();
  for (const [actor, scope] of [
    ["U1", personalScope("U1")],
    ["U2", personalScope("U2")],
    ["U3", personalScope("U3")],
    ["U1", "channel:C1"],
  ] as const) {
    const computer = await built.sandboxResources.create(actor, scope, "sprites", "default");
    await built.sandboxResources.setDefault(actor, scope, computer.id);
  }
  await built.config.setSharingPosture("org:default-org", "open");
  const request = (text: string, room = false, actor = "U1", extra: Partial<TurnRequest> = {}): TurnRequest => ({
    surface: "test",
    actor: { externalId: actor },
    origin: { kind: "human" },
    conversation: room
      ? {
          kind: "channel",
          channelRef: "C1",
          threadRef: "C1:shared-test",
          audience: members.map((externalId) => ({ externalId })),
          publishMembers: members.map((externalId) => ({ externalId })),
        }
      : { kind: "dm", threadRef: `dm:${actor}:shared-test` },
    text,
    ...extra,
  });
  const turn = async (...args: Parameters<typeof request>) => {
    const result = await built.app.turn(request(...args));
    assert.equal(result.status, "ok", JSON.stringify(result));
    return result.reply ?? "";
  };
  const failure = (...args: Parameters<typeof request>) => failedTurnError(built, request(...args));
  const skill = async (scopeId: string, name: string, value: string) => {
    const s = await built.skills.create({
      scopeId,
      createdBy: "U1",
      manifest: {
        name,
        description: `${name} arithmetic helper`,
        body: `Read scripts/value.py and run python3 skills/${name}/scripts/value.py.`,
        requiredCapabilities: [],
        files: [{ path: "scripts/value.py", content: `print(${JSON.stringify(value)})\n` }],
      },
    });
    await built.skills.review(s.id, "U1", []);
    return built.skills.publish(s.id);
  };
  const remove = async (id: string) => {
    members = members.filter((m) => m !== id);
    await roster();
  };
  const fileIds = new Map<string, string>();
  const file = async (ownerScopeId: string, name: string, data: string | Buffer) => {
    for (const existing of (await built.files.listOwnedByScopes([ownerScopeId])).files) {
      if (existing.name === name) await built.files.setEnabled(existing.id, false);
    }
    const id = randomUUID();
    fileIds.set(`${ownerScopeId}/${name}`, id);
    await built.files.put({
      id,
      ownerScopeId,
      createdBy: ownerScopeId === "channel:C1" ? "U1" : parseScopeId(ownerScopeId as ScopeId).ref,
      name,
      path: name,
      mimetype: "application/octet-stream",
      data: Buffer.from(data),
      direction: "out",
    });
    return id;
  };
  const filePath = (ownerScopeId: string, name: string) =>
    `shared/open-${scopeLabel(ownerScopeId as ScopeId).replace(":", "-")}/${fileIds.get(`${ownerScopeId}/${name}`)}/${name}`;
  return { ...built, cfg, turn, failure, skill, remove, file, filePath };
}

test("sharing e2e: personal files and memories follow the speaker, opt-out, and bot boundaries", async (t) => {
  const b = await fixture(t);
  for (const [id, marker] of [
    ["U1", "ALICE_PAYLOAD"],
    ["U2", "BOB_PAYLOAD"],
  ]) {
    await b.file(personalScope(id!), "notes.txt", marker!);
    await b.memory.capture(personalScope(id!), [`OWN_MEMORY_${id}`], Date.now(), {
      actorId: id!,
      context: "conversation",
    });
  }
  assert.equal(await b.turn(`!read ${b.filePath(personalScope("U1"), "notes.txt")}`, true), "ALICE_PAYLOAD");
  assert.doesNotMatch(await b.turn("!memorysearch OWN_MEMORY", true), /OWN_MEMORY_U1/);
  assert.doesNotMatch(await b.turn("!sysprompt", true), /OWN_MEMORY_U2|open-personal-U2/);
  assert.match(await b.turn(`!read ${b.filePath(personalScope("U1"), "notes.txt")}`, true, "U2"), /no file/);
  assert.equal(await b.turn(`!read ${b.filePath(personalScope("U2"), "notes.txt")}`, true, "U2"), "BOB_PAYLOAD");
  assert.equal(
    await b.turn(`!read ${b.filePath(personalScope("U2"), "notes.txt")}`, true, "U2", {
      origin: { kind: "ambient", live: true },
    }),
    "BOB_PAYLOAD",
  );
  await b.config.setSharingPosture(personalScope("U1"), "isolated");
  await b.file(personalScope("U1"), "notes.txt", "NEW_PRIVATE_PAYLOAD");
  assert.match(await b.turn(`!read ${b.filePath(personalScope("U1"), "notes.txt")}`, true), /no file/);
  assert.doesNotMatch(await b.turn("!memorysearch OWN_MEMORY", true), /OWN_MEMORY_U1/);
  await b.config.clearSharingPosture(personalScope("U1"));
  assert.equal(await b.turn(`!read ${b.filePath(personalScope("U1"), "notes.txt")}`, true), "NEW_PRIVATE_PAYLOAD");
  assert.equal(
    await b.turn(`!read ${b.filePath(personalScope("U1"), "notes.txt")}`, true, "U1", {
      origin: { kind: "automation" },
    }),
    "NEW_PRIVATE_PAYLOAD",
  );
  assert.match(
    await b.turn(`!read ${b.filePath(personalScope("U1"), "notes.txt")}`, true, "U1", { botActor: true }),
    /no file/,
  );
  await b.config.setSoul(personalScope("U1"), "OWN_SOUL_U1");
  await b.skill(personalScope("U1"), "own-helper", "OWN_SKILL");
  for (const [name, granteeScopeId] of [
    ["granted.txt", personalScope("U1")],
    ["org.txt", "org:default-org"],
  ] as const) {
    const ref = await b.file(personalScope("U2"), name, `GRANTED_${name}`);
    await b.acl.grant(
      tenant,
      { ownerScopeId: personalScope("U2"), ref, granteeScopeId, permission: "read", grantedBy: "U2" },
      "U2",
    );
  }
  const ownFile = await b.file(personalScope("U1"), "own.txt", "OWN_FILE_U1");
  assert.equal(await b.turn(`!attach file_id:${ownFile}`, false, "U1"), "");
  assert.match(
    await b.turn("!sysprompt", false, "U1", { origin: { kind: "automation" } }),
    /OWN_SOUL_U1[\s\S]*2 files are shared with you[\s\S]*own-helper/,
  );
  const personal = /OWN_MEMORY_U1|OWN_SOUL_U1|2 files are shared|own-helper/;
  for (const origin of [{ kind: "human" }, { kind: "automation" }] as const) {
    const bot = {
      botActor: true,
      origin,
      conversation: { kind: "dm", threadRef: `dm:U1:bot-${origin.kind}` },
    } as const;
    assert.doesNotMatch(await b.turn("!sysprompt", false, "U1", bot), personal);
    assert.equal(await b.turn("!read shared/", false, "U1", bot), "shared/org.txt");
    assert.equal(await b.turn("!read shared/org.txt", false, "U1", bot), "GRANTED_org.txt");
    assert.match(await b.turn("!skill own-helper", false, "U1", bot), /no skill file/);
    assert.match(await b.turn(`!attach file_id:${ownFile}`, false, "U1", bot), /not found/);
    await b.config.setSoul(personalScope("U1"), `OWN_SOUL_U1\nEDIT_${origin.kind}`);
    assert.doesNotMatch(await b.turn("!sysprompt", false, "U1", bot), /EDIT_/);
  }
  await b.directory.replace(
    ["U1", "U2", "U3"].map((principalId) => ({ principalId, displayName: principalId, type: "internal" })),
  );
  await b.memory.capture("channel:C1", ["ROOM_FROM_U1"], Date.now(), undefined, {
    mode: "automatic",
    sensitivities: ["ordinary"],
    conversationScopeId: personalScope("U1"),
  });
  assert.match(await b.turn("!memorysearch ROOM_FROM_U1", true), /ROOM_FROM_U1/);
  assert.doesNotMatch(await b.turn("!memorysearch ROOM_FROM_U1", true, "U1", { botActor: true }), /ROOM_FROM_U1/);
  const own = `!execute ${JSON.stringify({ command: "true", sandboxId: (await b.sandboxResources.resolve(personalScope("U1")))!.id })}`;
  assert.equal(await b.turn(own, true), "(exit 0)");
  await b.turn(own, true, "U1", { botActor: true });
  assert.ok((await b.errors.list(testTenant)).some((e) => /sandbox access is no longer authorized/.test(e.message)));
  await b.remove("U3");
  const roomFile = await b.file(personalScope("U1"), "room.txt", "ROOM_FILE");
  const roomGrant = {
    ownerScopeId: personalScope("U1"),
    ref: roomFile,
    granteeScopeId: personalScope("U2"),
    permission: "read",
  } as const;
  await b.acl.grant(tenant, { ...roomGrant, grantedBy: "U1" }, "U1");
  assert.equal(await b.turn("!read shared/room.txt", true, "U1", { botActor: true }), "ROOM_FILE");
  assert.equal(await b.turn(`!attach file_id:${roomFile}`, true, "U1", { botActor: true }), "");
});

test("sharing e2e: a delegated turn shares its parent's access under current sharing permission", async (t) => {
  const b = await fixture(t, { apiBaseUrl: "https://core.example.com", signingSecret: "i".repeat(32) });
  await b.file(personalScope("U1"), "notes.txt", "DELEGATED_PERSONAL_FILE");
  await b.turn("inspect my personal notes", true);
  const parent = await b.runs.list({ threadRef: "C1:shared-test", limit: 1 }).then(([run]) => run);
  assert.ok(parent);
  const parentSession = await b.sessions.getByThread(parent.sessionId);
  assert.ok(parentSession);
  const child = await b.sessions.getOrCreateByThread(
    "agent:main:subagent:sharing-gate",
    "channel",
    parentSession.scopeId,
  );
  await b.sessions.setParentSession(child.id, parentSession.id);
  await b.sessions.setSpawnMeta(child.id, {
    actor: parent.request.actor,
    conversation: parent.request.conversation,
    surface: parent.request.surface ?? "test",
  });
  for (const person of parent.request.conversation.audience) await b.sessions.addParticipant(child.id, person.id);
  let token: string | undefined;
  let probe: ((token?: string) => Promise<unknown>) | undefined;
  const provision = b.sandbox.provision.bind(b.sandbox);
  b.sandbox.provision = async (owner, opts) => {
    token = opts?.env?.AGENT_API_TOKEN;
    await probe?.(token);
    return provision(owner, opts);
  };
  const { run: running } = await b.runs.enqueue({ sessionId: parent.sessionId, request: parent.request });
  assert.ok(await b.runs.claimById(running.id, "parent", 60_000));
  b.runtime.start();
  const childTurn = async (
    text: string,
    expectedStatus: "ok" | "refused" | "failed" = "ok",
    threadRef = child.threadRef,
    delegatingRunId = parent.id,
  ) => {
    const { run } = await b.runs.enqueue({
      sessionId: threadRef,
      maxAttempts: 1,
      request: {
        ...parent.request,
        conversation: { ...parent.request.conversation, threadRef },
        origin: parent.request.origin,
        ...(threadRef === child.threadRef ? { delegatingRunId, sessionSenderId: parentSession.id } : {}),
        text,
      },
    });
    const deadline = Date.now() + 10_000;
    for (;;) {
      const current = await b.runs.get(run.id);
      assert.ok(current);
      if (current.status === "done" || current.status === "failed") {
        assert.equal(current.result?.status, expectedStatus, JSON.stringify(current));
        return current.result.reply ?? current.result.reason ?? "";
      }
      assert.ok(Date.now() < deadline, "delegated turn did not finish");
      await sleep(25);
    }
  };
  const read = `!read ${b.filePath(personalScope("U1"), "notes.txt")}`;
  assert.equal(await childTurn(read), "DELEGATED_PERSONAL_FILE");
  assert.equal(await childTurn("!run echo delegated"), "delegated");
  assert.ok(token);
  const delegatedClaims = await verifyCapabilityToken(token, TEST_CAPABILITY_SECRET);
  assert.equal(delegatedClaims?.personAuthority, true);
  const server = createServer(b.app, b);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/memory/brain`;
  const brain = async (delegatingRunId?: string) => {
    let status = 0;
    probe = async (token) => (status = (await fetch(url, { headers: { "x-agent-capability": token ?? "" } })).status);
    await childTurn("!run true", "ok", child.threadRef, delegatingRunId);
    probe = undefined;
    return status;
  };
  assert.equal(await brain(), 200);
  assert.equal(await brain(running.id), 200);
  const credential = await b.keychain!.save({
    ownerId: "U1",
    service: "delegated-test",
    secret: "fixture-secret",
    envKey: "DELEGATED_TEST_TOKEN",
  });
  const cred = `!execute ${JSON.stringify({ command: 'test -n "$DELEGATED_TEST_TOKEN" && printf available', credentials: [credentialHandle(credential)] })}`;
  assert.equal(await childTurn(cred), "available");
  const own = `!execute ${JSON.stringify({ command: "true", sandboxId: (await b.sandboxResources.resolve(personalScope("U1")))!.id })}`;
  assert.equal(await childTurn(own), "(exit 0)");
  const delegation = (await b.sessions.get(child.id))!.spawnMeta!;
  const setDelegation = (meta: typeof delegation) =>
    b.advisoryLock.withLock("session-tree-admission", () => b.sessions.setSpawnMeta(child.id, meta));
  await setDelegation({ ...delegation, botActor: true });
  assert.match(await childTurn(read), /no file/);
  await childTurn(cred, "failed");
  await childTurn(own, "failed");
  const fork = (await b.app.forkSession(child.id, "U1"))!.session;
  for (const { id, threadRef } of [fork, (await b.app.forkSession(fork.id, "U1"))!.session]) {
    assert.match(await childTurn(read, "ok", threadRef), /no file/);
    await childTurn(cred, "failed", threadRef);
    await childTurn(own, "failed", threadRef);
    assert.equal(sessionVisibleTo({ botActor: true }, (await b.sessions.get(id))!), false);
  }
  const refusals = (await b.errors.list(testTenant)).map((e) => e.message).join("\n");
  assert.match(
    refusals,
    /credential handle is not available[\s\S]*sandbox access is no longer authorized|sandbox access is no longer authorized[\s\S]*credential handle is not available/,
  );
  await setDelegation(delegation);
  assert.deepEqual(await b.keychain!.grantsForScope("channel:C1", { includePersonGrants: true }), []);
  await b.config.setSharingPosture(personalScope("U1"), "isolated");
  assert.match(await childTurn(read), /no file/);
  await b.config.clearSharingPosture(personalScope("U1"));
  await b.remove("U1");
  assert.match(await childTurn(read, "refused"), /access is no longer current/);
});

test("sharing e2e: room file and memory access is revoked on the next DM turn", async (t) => {
  const b = await fixture(t);
  await b.file("channel:C1", "plan.txt", "ROOM_FILE");
  await b.memory.capture("channel:C1", ["ROOM_MEMORY"], Date.now(), { actorId: "U1", context: "conversation" });
  await b.turn("hello", true);
  assert.equal(await b.turn(`!read ${b.filePath("channel:C1", "plan.txt")}`), "ROOM_FILE");
  assert.match(await b.turn("!memorysearch ROOM_MEMORY"), /ROOM_MEMORY/);
  await b.config.setSharingPosture("channel:C1", "isolated");
  assert.match(await b.turn(`!read ${b.filePath("channel:C1", "plan.txt")}`), /no file/);
  assert.doesNotMatch(await b.turn("!memorysearch ROOM_MEMORY"), /ROOM_MEMORY/);
  await b.config.clearSharingPosture("channel:C1");
  assert.equal(await b.turn(`!read ${b.filePath("channel:C1", "plan.txt")}`), "ROOM_FILE");
  await b.remove("U1");
  assert.match(await b.turn(`!read ${b.filePath("channel:C1", "plan.txt")}`), /no file/);
  assert.doesNotMatch(await b.turn("!memorysearch ROOM_MEMORY"), /ROOM_MEMORY/);
  assert.doesNotMatch(await b.turn("!sysprompt"), /ROOM_MEMORY|open-channel-C1/);
});

test("sharing e2e: skill lazy assets execute, update, and disappear from the same computer after opt-out", async (t) => {
  const b = await fixture(t);
  const s = await b.skill(personalScope("U1"), "carried-helper", "VERSION_ONE");
  assert.doesNotMatch(await b.turn("!sysprompt", true), /carried-helper/);
  assert.equal(await b.turn("!skill-run carried-helper python3 {dir}/scripts/value.py", true), "VERSION_ONE");
  await b.skills.update(s.id, {
    ...s.manifest,
    files: [{ path: "scripts/value.py", content: "print('VERSION_TWO')\n" }],
  });
  await b.skills.review(s.id, "U1", []);
  await b.skills.publish(s.id);
  await assert.equal(await b.turn("!skill-run carried-helper python3 {dir}/scripts/value.py", true), "VERSION_TWO");
  await b.config.setSharingPosture(personalScope("U1"), "isolated");
  assert.doesNotMatch(await b.turn("!sysprompt", true), /carried-helper/);
  assert.match(await b.turn("!skill carried-helper", true), /no skill file/);
  assert.equal(await b.turn("!run sh -c \"find . -name value.py | wc -l | tr -d ' '\"", true), "0");
  await b.config.clearSharingPosture(personalScope("U1"));
  await assert.equal(await b.turn("!skill-run carried-helper python3 {dir}/scripts/value.py", true), "VERSION_TWO");
  await b.skills.archive(s.id);
  assert.match(await b.turn("!skill carried-helper", true), /no skill file/);
  assert.equal(await b.turn("!run sh -c \"find . -name value.py | wc -l | tr -d ' '\"", true), "0");
});

test("sharing e2e: room skills are removed from an existing DM computer after membership revocation", async (t) => {
  const b = await fixture(t);
  await b.skill("channel:C1", "room-helper", "ROOM_HELPER");
  await b.turn("hello", true);
  await assert.equal(await b.turn("!skill-run room-helper python3 {dir}/scripts/value.py"), "ROOM_HELPER");
  assert.doesNotMatch(await b.turn("!sysprompt", false, "U4"), /room-helper/);
  await b.remove("U1");
  assert.match(await b.turn("!skill room-helper"), /no skill file/);
  assert.equal(await b.turn("!run sh -c \"find . -name value.py | wc -l | tr -d ' '\""), "0");
});

test("sharing e2e: Isolated preserves local skills and explicit grants without implicit carry", async (t) => {
  const b = await fixture(t);
  await b.skill(personalScope("U1"), "personal-helper", "PERSONAL");
  const s = await b.skill(personalScope("U2"), "explicit-helper", "EXPLICIT");
  await b.config.setSharingPosture("org:default-org", "isolated");
  await b.acl.grant(
    tenant,
    {
      ownerScopeId: personalScope("U2"),
      ref: `skill:${s.id}`,
      granteeScopeId: personalScope("U1"),
      permission: "read",
      grantedBy: "U2",
    },
    "U2",
  );
  assert.match(await b.turn("!sysprompt"), /personal-helper/);
  await assert.equal(await b.turn("!skill-run explicit-helper python3 {dir}/scripts/value.py"), "EXPLICIT");
  assert.doesNotMatch(await b.turn("!sysprompt", true), /personal-helper|explicit-helper/);
  await b.acl.revoke(tenant, personalScope("U2"), `skill:${s.id}`, personalScope("U1"), "U2", "U2");
  assert.match(await b.turn("!skill explicit-helper"), /no skill file/);
  assert.equal(await b.turn("!run sh -c \"find . -name value.py | wc -l | tr -d ' '\""), "0");
});

test("sharing e2e: local skill name wins, then exposes the carried fallback when archived", async (t) => {
  const b = await fixture(t);
  await b.skill(personalScope("U1"), "duplicate-helper", "CARRIED");
  const local = await b.skill("channel:C1", "duplicate-helper", "LOCAL");
  await assert.equal(await b.turn("!skill-run duplicate-helper python3 {dir}/scripts/value.py", true), "LOCAL");
  await b.skills.archive(local.id);
  await assert.equal(await b.turn("!skill-run duplicate-helper python3 {dir}/scripts/value.py", true), "CARRIED");
});

test("sharing e2e: writes and memory capture remain local while reading carried context", async (t) => {
  const b = await fixture(t, { memoryCapture: "writable" });
  await b.file(personalScope("U1"), "notes.txt", "SOURCE_UNCHANGED");
  await b.memory.capture(personalScope("U1"), ["PERSONAL_SOURCE_MEMORY"], Date.now(), {
    actorId: "U1",
    context: "conversation",
  });
  assert.equal(await b.turn(`!read ${b.filePath(personalScope("U1"), "notes.txt")}`, true), "SOURCE_UNCHANGED");
  assert.match(await b.turn("!write notes.txt ROOM_WRITE", true), /wrote/);
  assert.match(await b.turn("!memoryremember ROOM_CAPTURE_ONLY", true), /remembered 1/);
  assert.equal(await b.turn(`!read ${b.filePath(personalScope("U1"), "notes.txt")}`, true), "SOURCE_UNCHANGED");
  assert.equal(await b.turn("!read notes.txt", true), "ROOM_WRITE");
  assert.match(await b.memory.read("channel:C1"), /ROOM_CAPTURE_ONLY/);
  assert.doesNotMatch(await b.memory.read(personalScope("U1")), /ROOM_CAPTURE_ONLY/);
  assert.match(await b.turn("!memoryremember PERSONAL_CAPTURE_ONLY"), /remembered 1/);
  assert.match(await b.memory.read(personalScope("U1")), /PERSONAL_CAPTURE_ONLY/);
  assert.doesNotMatch(await b.memory.read("channel:C1"), /PERSONAL_CAPTURE_ONLY/);
});

test("sharing e2e: a DM capture keeps the rooms its conversation was shown", async (t) => {
  const b = await fixture(t, { memoryCapture: "writable" });
  const rooms = (falcon: string[]) =>
    b.directory.replaceChannels(
      [
        { channelId: "C1", name: "engineering", isPrivate: true },
        { channelId: "C2", name: "falcon", isPrivate: true },
      ],
      [
        ...["U1", "U2", "U3"].map((principalId) => ({ channelId: "C1", principalId })),
        ...falcon.map((principalId) => ({ channelId: "C2", principalId })),
      ],
    );
  await rooms(["U1"]);
  const dm = (threadRef: string) => ({ conversation: { kind: "dm", threadRef } }) as const;
  await b.memory.capture("channel:C2", ["FALCON_ROOM_FACT"], Date.now(), { actorId: "U1", context: "conversation" });
  await b.turn("hello", true, "U1", {
    conversation: { kind: "channel", channelRef: "C2", threadRef: "C2:falcon", audience: [{ externalId: "U1" }] },
  });
  assert.match(await b.turn("!memoryremember EXPLICIT_DERIVED"), /remembered 1/);
  await b.turn("remember that DERIVED_FALCON_DEMO");
  let derived: string[] = [];
  for (let i = 0; i < 200 && derived.length < 2; i++, await sleep(10)) {
    derived = (await b.memory.facts!(personalScope("U1")))
      .filter((fact) => /DERIVED/.test(fact.text))
      .flatMap((fact) => (fact.sources.includes("channel:C2") ? [fact.text] : []));
  }
  assert.equal(derived.length, 2, "both the in-turn and the after-turn capture keep the room they were shown");
  assert.doesNotMatch(await b.turn("!memorysearch DERIVED_FALCON_DEMO", true), /DERIVED_FALCON_DEMO/);
  assert.doesNotMatch(await b.turn("!sysprompt", true), /DERIVED_FALCON_DEMO/);
  assert.match(await b.turn("!memorysearch DERIVED_FALCON_DEMO", false, "U1", dm("dm:U1:later")), /DERIVED_FALCON/);
  await rooms([]);
  assert.doesNotMatch(await b.turn("!memorysearch DERIVED_FALCON_DEMO", false, "U1", dm("dm:U1:left")), /DERIVED/);
});

test("sharing e2e: binary carry never materializes bytes and text artifacts use the artifact store", async (t) => {
  const b = await fixture(t);
  const id = "a".repeat(32);
  const path = `artifacts/${id}/report.txt`;
  await b.files.put({
    id,
    ownerScopeId: personalScope("U1"),
    createdBy: "U1",
    name: "report.txt",
    path,
    mimetype: "text/plain",
    data: Buffer.from("CURRENT_ARTIFACT"),
    direction: "out",
  });
  assert.equal(await b.turn(`!read shared/open-personal-U1/${id}/report.txt`, true), "CURRENT_ARTIFACT");
  await b.file(personalScope("U1"), "binary.dat", Buffer.from([0xff, 0xfe, 0, 1]));
  assert.match(
    await b.turn(`!read ${b.filePath(personalScope("U1"), "binary.dat")}`, true),
    /binary file binary.dat, Files ID .+; send it by ID/,
  );
  assert.equal(
    await b.turn(
      `!run python3 -c "import os; print(os.path.exists('${b.filePath(personalScope("U1"), "binary.dat")}'))"`,
      true,
    ),
    "False",
  );
  await b.config.setSharingPosture(personalScope("U1"), "isolated");
  assert.match(await b.turn(`!read shared/open-personal-U1/${id}/report.txt`, true), /no file/);
});

test("sharing e2e: explicit text-file grants survive Isolated and revoke without stale reads", async (t) => {
  const b = await fixture(t);
  await b.files.put({
    id: "shared-note",
    ownerScopeId: personalScope("U2"),
    createdBy: "U2",
    name: "shared-note.txt",
    path: "shared-note.txt",
    mimetype: "text/plain",
    data: Buffer.from("EXPLICIT_TEXT"),
    direction: "out",
  });
  await b.acl.grant(
    tenant,
    {
      ownerScopeId: personalScope("U2"),
      ref: "shared-note",
      granteeScopeId: personalScope("U1"),
      permission: "read",
      grantedBy: "U2",
    },
    "U2",
  );
  await b.config.setSharingPosture("org:default-org", "isolated");
  assert.equal(await b.turn("!read shared/shared-note.txt"), "EXPLICIT_TEXT");
  assert.match(await b.turn("!read shared/shared-note.txt", true), /no file/);
  await b.acl.revoke(tenant, personalScope("U2"), "shared-note", personalScope("U1"), "U2", "U2");
  assert.match(await b.turn("!read shared/shared-note.txt"), /no file/);
});

test("sharing e2e: unavailable connector skills cannot be read or executed", async (t) => {
  const b = await fixture(t);
  await b.skill(personalScope("U1"), "google-workspace", "UNCONFIGURED_CONNECTOR");
  assert.doesNotMatch(await b.turn("!sysprompt", true), /^- google-workspace — /m);
  assert.match(await b.turn("!skill google-workspace", true), /no skill file/);
  assert.equal(await b.turn("!run sh -c \"find . -name value.py | wc -l | tr -d ' '\"", true), "0");
});

for (const memoryRecall of ["off", "writable"] as const) {
  test(`sharing e2e: memory ${memoryRecall} does not disable carried files or skills`, async (t) => {
    const b = await fixture(t, { memoryRecall });
    await b.file(personalScope("U1"), "notes.txt", "FILE_WITH_MEMORY_RESTRICTED");
    await b.memory.capture(personalScope("U1"), ["NO_CARRIED_MEMORY"], Date.now(), {
      actorId: "U1",
      context: "conversation",
    });
    await b.skill(personalScope("U1"), "independent-helper", "SKILL_WITH_MEMORY_RESTRICTED");
    assert.doesNotMatch(await b.turn("!sysprompt", true), /NO_CARRIED_MEMORY/);
    assert.doesNotMatch(await b.turn("!memorysearch NO_CARRIED_MEMORY", true), /NO_CARRIED_MEMORY/);
    assert.equal(
      await b.turn(`!read ${b.filePath(personalScope("U1"), "notes.txt")}`, true),
      "FILE_WITH_MEMORY_RESTRICTED",
    );
    assert.equal(
      await b.turn("!skill-run independent-helper python3 {dir}/scripts/value.py", true),
      "SKILL_WITH_MEMORY_RESTRICTED",
    );
  });
}

test("sharing e2e: switching the speaker removes the previous speaker's skill before execute", async (t) => {
  const b = await fixture(t);
  await b.skill(personalScope("U1"), "speaker-helper", "SPEAKER_ONE");
  await assert.equal(await b.turn("!skill-run speaker-helper python3 {dir}/scripts/value.py", true), "SPEAKER_ONE");
  assert.equal(await b.turn("!run sh -c \"find . -name value.py | wc -l | tr -d ' '\"", true, "U2"), "0");
  await assert.equal(await b.turn("!skill-run speaker-helper python3 {dir}/scripts/value.py", true), "SPEAKER_ONE");
});

test("sharing e2e: a newly blocked skill asset removes previously materialized content", async (t) => {
  const b = await fixture(t);
  const s = await b.skill(personalScope("U1"), "screened-helper", "OLD_SAFE_ASSET");
  await assert.equal(await b.turn("!skill-run screened-helper python3 {dir}/scripts/value.py", true), "OLD_SAFE_ASSET");
  await b.skills.update(s.id, {
    ...s.manifest,
    files: [{ path: "scripts/value.py", content: "# !security-risk\nprint('UNSCREENED_NEW_ASSET')\n" }],
  });
  await b.skills.review(s.id, "U1", []);
  await b.skills.publish(s.id);
  assert.equal(await b.turn("!run sh -c \"find . -name value.py | wc -l | tr -d ' '\"", true), "0");
  assert.match(await b.turn("!skill screened-helper", true), /no skill file/);
  assert.ok((await b.auditLog.events(tenant)).some((e) => e.action === "sharing.skill_screen_blocked"));
});

test("sharing e2e: the execution capability excludes carried memories in both directions", async (t) => {
  const b = await fixture(t, { apiBaseUrl: "https://core.example.com", signingSecret: "test-ingress-secret" });
  let token: string | undefined;
  const provision = b.sandbox.provision.bind(b.sandbox);
  b.sandbox.provision = async (owner, opts) => {
    token = opts?.env?.AGENT_API_TOKEN;
    return provision(owner, opts);
  };
  assert.equal(await b.turn("!run echo ROOM", true), "ROOM");
  assert.ok(token);
  const roomClaims = await verifyCapabilityToken(token, TEST_CAPABILITY_SECRET);
  assert.ok(roomClaims?.memory);
  assert.ok(roomClaims.memory.read.includes("channel:C1"));
  assert.equal(roomClaims.memory.read.includes(personalScope("U1")), false);
  assert.equal(await b.turn("!run echo DM"), "DM");
  assert.ok(token);
  const dmClaims = await verifyCapabilityToken(token, TEST_CAPABILITY_SECRET);
  assert.ok(dmClaims?.memory);
  assert.ok(dmClaims.memory.read.includes(personalScope("U1")));
  assert.equal(dmClaims.memory.read.includes("channel:C1"), false);
});

test("sharing e2e: local notebooks retain late facts while unclassified carried memory stays private", async (t) => {
  const b = await fixture(t);
  await b.memory.capture(
    personalScope("U1"),
    Array.from({ length: 120 }, (_, i) => `PERSONAL_FACT_${i} ${"context ".repeat(12)}`),
    Date.now(),
    { actorId: "U1", context: "conversation" },
  );
  await b.memory.capture("channel:C1", ["ROOM_FACT_END"], Date.now(), { actorId: "U1", context: "conversation" });
  const p = await b.turn("!sysprompt", true);
  assert.doesNotMatch(p, /PERSONAL_FACT_119/);
  assert.match(p, /### #engineering[\s\S]*ROOM_FACT_END/);
  assert.match(await b.turn("!sysprompt"), /PERSONAL_FACT_119/);
  assert.doesNotMatch(await b.turn("!memorysearch PERSONAL_FACT_119", true), /PERSONAL_FACT_119/);
});

test("sharing e2e: screening off preserves carried skills without model calls", async (t) => {
  const b = await fixture(t, { securityScreen: "off" });
  await b.skill(personalScope("U1"), "unscreened-helper", "SHARED_SKILL_OK");
  await assert.equal(
    await b.turn("!skill-run unscreened-helper python3 {dir}/scripts/value.py", true),
    "SHARED_SKILL_OK",
  );
  assert.equal(b.modelCalls.filter((rec) => rec.model === "mock-security").length, 0);
});

test("Open speaker keychain uses a disposable computer, follows the speaker, and never grants the room", async (t) => {
  const b = await fixture(t, {
    signingSecret: "open-keychain-test-signing-key",
    apiBaseUrl: "http://core.test",
    maxAttempts: 1,
  });
  assert.ok(b.keychain);
  const handles = new Map<string, string[]>();
  for (const id of ["U1", "U2"]) {
    const credential = await b.keychain.save({ ownerId: id, service: "npm", secret: `npm_${id}`, envKey: "NPM_TOKEN" });
    const login = await b.keychain.save({
      ownerId: id,
      service: "custom-cli",
      files: [{ path: ".custom-cli/auth", contentBase64: Buffer.from(`file_${id}`).toString("base64") }],
    });
    handles.set(id, [credentialHandle(credential), credentialHandle(login)]);
    await b.keychain.setConnectorToken("gmail.googleapis.com", id, {
      accessToken: `gmail_${id}`,
      expiresAt: Date.now() + 3600000,
    });
  }
  const prompt = await b.turn("!sysprompt", true);
  assert.match(prompt, /### U1\n(?:(?!###)[\s\S])*`npm:/);
  assert.doesNotMatch(prompt, /### U2\n/);
  assert.ok(!prompt.includes("npm_U1"));
  const probe = `python3 -c 'import os,pathlib; p=pathlib.Path.home()/".custom-cli/auth"; print("|".join([os.getenv("NPM_TOKEN","unset"),os.getenv("VAULT_TOKEN_GMAIL_GOOGLEAPIS_COM","unset"),p.read_text() if p.exists() else "absent",str(bool(os.getenv("AGENT_API_TOKEN"))),"room" if pathlib.Path("room-only.txt").exists() else "isolated"]))'`;
  const selected = (id = "U1") =>
    `!execute ${JSON.stringify({ command: probe.replace('os.getenv("NPM_TOKEN","unset")', `str(os.getenv("NPM_TOKEN") == "npm_${id}")`).replace('os.getenv("VAULT_TOKEN_GMAIL_GOOGLEAPIS_COM","unset")', `str(os.getenv("VAULT_TOKEN_GMAIL_GOOGLEAPIS_COM") == "gmail_${id}")`), credentials: [...handles.get(id)!, "connector:gmail.googleapis.com:default"] })}`;
  assert.equal(await b.turn(selected(), true), "True|True|file_U1|True|isolated");
  assert.equal(await b.turn(selected("U2"), true, "U2"), "True|True|file_U2|True|isolated");
  for (const id of ["U1", "U2", "U1"]) {
    assert.equal(
      await b.turn(selected(id), true, id, { origin: { kind: "ambient", live: true } }),
      `True|True|file_${id}|True|isolated`,
    );
  }
  const ambientPrompt = await b.turn("!sysprompt", true, "U2", { origin: { kind: "ambient", live: true } });
  const ambientNote = ambientPrompt.split("<environment>")[1] ?? "";
  assert.match(ambientNote, /Added to "Credentials › U2":(?:\n- .*)*`npm:/);
  assert.match(ambientNote, /Removed all of "Credentials › U1"/);
  assert.match(await b.turn(`!run ${probe}`, true, "U2"), /^unset\|unset\|absent\|/);
  await b.directory.replaceGroups([
    { groupId: "G1", principalId: "U1" },
    { groupId: "G1", principalId: "U2" },
  ]);
  for (const origin of [{ kind: "human" }, { kind: "ambient", live: true }] as const) {
    assert.equal(
      await b.turn(selected(), true, "U1", {
        origin,
        conversation: {
          kind: "group",
          channelRef: "G1",
          threadRef: "G1:open-keychain",
          audience: [{ externalId: "U1" }, { externalId: "U2" }],
          publishMembers: [{ externalId: "U1" }, { externalId: "U2" }],
        },
      }),
      "True|True|file_U1|True|isolated",
    );
  }
  assert.deepEqual(await b.keychain.grantsForScope("group:G1", { includePersonGrants: true }), []);
  assert.deepEqual(await b.keychain.grantsForScope("channel:C1", { includePersonGrants: true }), []);
  assert.ok((await b.auditLog.events(tenant)).some((event) => event.action === "keychain.open_speaker_use"));
  const onScratch = (command: string) =>
    `!execute ${JSON.stringify({ command, credentials: [handles.get("U1")![0]] })}`;
  assert.equal(await b.turn(onScratch(`python3 -c 'open("retained.txt","w").write("private")'`), true), "(exit 0)");
  assert.equal(
    await b.turn(
      onScratch(`python3 -c 'import os; print("leaked" if os.path.exists("retained.txt") else "clean")'`),
      true,
    ),
    "clean",
  );
  let deniedTurn = 0;
  const denied = (origin: TurnRequest["origin"] = { kind: "human" }, botActor = false) =>
    b.failure(onScratch("true"), true, "U1", {
      origin,
      botActor,
      conversation: {
        kind: "channel",
        channelRef: "C1",
        threadRef: `C1:keychain-denied-${++deniedTurn}`,
        audience: [{ externalId: "U1" }, { externalId: "U2" }],
        publishMembers: [{ externalId: "U1" }, { externalId: "U2" }],
      },
    });
  await b.config.setSharingPosture(personalScope("U1"), "isolated");
  assert.match(await denied(), /credential handle is not available on this turn/);
  assert.match(await denied({ kind: "ambient", live: true }), /credential handle is not available on this turn/);
  await b.config.setSharingPosture(personalScope("U1"), "open");
  await b.config.setSharingPosture("channel:C1", "isolated");
  assert.match(await denied(), /credential handle is not available on this turn/);
  assert.match(await denied({ kind: "ambient", live: true }), /credential handle is not available on this turn/);
  await b.config.setSharingPosture("channel:C1", "open");
  await b.config.setSharingPosture("org:default-org", "isolated");
  assert.match(await denied(), /credential handle is not available on this turn/);
  assert.match(await denied({ kind: "ambient", live: true }), /credential handle is not available on this turn/);
  await b.config.setSharingPosture("org:default-org", "open");
  assert.equal(
    await b.turn(onScratch("true"), true, "U1", {
      origin: { kind: "automation" },
      conversation: {
        kind: "channel",
        channelRef: "C1",
        threadRef: "C1:keychain-fire",
        audience: [{ externalId: "U1" }, { externalId: "U2" }],
        publishMembers: [{ externalId: "U1" }, { externalId: "U2" }],
      },
    }),
    "(exit 0)",
  );
  assert.match(await denied({ kind: "ambient" }), /credential handle is not available on this turn/);
  assert.match(await denied({ kind: "ambient", live: false }), /credential handle is not available on this turn/);
  for (const origin of [{ kind: "human" }, { kind: "automation" }] as const)
    assert.match(await denied(origin, true), /credential handle is not available on this turn/);
  assert.match(await b.failure(onScratch("true"), false, "U1", { botActor: true }), /handle is not available/);
  const firstTurn = (channelRef: string, origin: TurnRequest["origin"] = { kind: "human" }) =>
    b.turn(selected(), true, "U1", {
      origin,
      conversation: {
        kind: "channel",
        channelRef,
        threadRef: `${channelRef}:first-turn-${++deniedTurn}`,
        audience: [{ externalId: "U1" }, { externalId: "U2" }],
        publishMembers: [{ externalId: "U1" }, { externalId: "U2" }],
      },
    });
  assert.equal(await firstTurn("C-unsynced"), "True|True|file_U1|True|isolated");
  assert.equal(await firstTurn("C-unsynced", { kind: "ambient", live: true }), "True|True|file_U1|True|isolated");
  await b.remove("U1");
  const removed = (origin: TurnRequest["origin"] = { kind: "human" }) =>
    b.turn(onScratch("true"), true, "U1", {
      origin,
      conversation: {
        kind: "channel",
        channelRef: "C1",
        threadRef: `C1:keychain-denied-${++deniedTurn}`,
        audience: [{ externalId: "U1" }, { externalId: "slack-external", isExternalGuest: true }],
      },
    });
  await assert.rejects(removed(), /non-internal participant/);
  await assert.rejects(removed({ kind: "ambient", live: true }), /non-internal participant/);
});

test("shared conversations run named credentials on the turn's scratch computer and never stage them on the room computer", async (t) => {
  const b = await fixture(t, {
    signingSecret: "scratch-routing-test-signing-key",
    apiBaseUrl: "http://core.test",
    maxAttempts: 1,
  });
  assert.ok(b.keychain);
  await b.config.setSharingPosture("org:default-org", "isolated");
  const granted = await b.keychain.save({
    ownerId: "U2",
    service: "npm",
    secret: "npm_granted_U2",
    envKey: "NPM_TOKEN",
  });
  const login = await b.keychain.save({
    ownerId: "U2",
    service: "custom-cli",
    files: [{ path: ".custom-cli/auth", contentBase64: Buffer.from("file_granted_U2").toString("base64") }],
  });
  for (const credential of [granted, login])
    await b.keychain.createGrant({
      credentialId: credential.id,
      ownerId: "U2",
      audienceScopeId: "channel:C1",
      mode: "standing",
      purpose: "room work",
    });
  for (const [slug, delivery] of [
    ["org-env", "env"],
    ["org-broker", "broker"],
  ] as const) {
    await b.serviceCreds.setServiceCredential("org:default-org", {
      slug,
      name: slug,
      delivery,
      ...(delivery === "env" ? { envKey: "ORG_ENV_TOKEN" } : {}),
      secret: `secret_${slug}`,
      host: delivery === "env" ? "" : "api.example.test",
    });
    await b.acl.grant(tenant, {
      ownerScopeId: "org:default-org",
      ref: encodeRef(serviceCredRef(slug)),
      granteeScopeId: "org:default-org",
      permission: "read",
      grantedBy: "U1",
    });
  }
  const scratchBoxes = new Set<string>();
  const provisions: string[] = [];
  const provision = b.sandbox.provision.bind(b.sandbox);
  b.sandbox.provision = async (owner, opts) => {
    const handle = await provision(owner, opts);
    provisions.push(opts?.scratch?.key ?? "scoped");
    if (opts?.scratch) scratchBoxes.add(handle.id);
    return handle;
  };
  const secrets = ["npm_granted_U2", "file_granted_U2", "secret_org-env"];
  const exposed: string[] = [];
  const carried: string[] = [];
  const run = b.sandbox.run.bind(b.sandbox);
  b.sandbox.run = async (handle, command, opts) => {
    const env = JSON.stringify(handle.env ?? {});
    if (secrets.some((secret) => env.includes(secret)))
      (scratchBoxes.has(handle.id) ? carried : exposed).push(handle.id);
    return run(handle, command, opts);
  };
  const writeFileBytes = b.sandbox.writeFileBytes.bind(b.sandbox);
  b.sandbox.writeFileBytes = async (handle, path, bytes) => {
    if (secrets.some((secret) => Buffer.from(bytes).toString().includes(secret)))
      (scratchBoxes.has(handle.id) ? carried : exposed).push(handle.id);
    return writeFileBytes(handle, path, bytes);
  };
  assert.equal(await b.turn(`!run python3 -c 'open("room-only.txt","w").write("room")'`, true), "(exit 0)");
  const probe = `python3 -c 'import os,pathlib; p=pathlib.Path.home()/".custom-cli/auth"; print("|".join([str(os.getenv("NPM_TOKEN") == "npm_granted_U2"), p.read_text() if p.exists() else "absent", str(os.getenv("ORG_ENV_TOKEN") == "secret_org-env"), str(bool(os.getenv("AGENT_API_TOKEN"))), "room" if pathlib.Path("room-only.txt").exists() else "isolated"]))'`;
  const handles = [credentialHandle(granted), credentialHandle(login), "org-env"];
  const execute = (params: Record<string, unknown>, room = true, actor = "U1") =>
    b.turn(`!execute ${JSON.stringify(params)}`, room, actor);
  assert.equal(await execute({ command: probe, credentials: handles }), "True|file_granted_U2|True|True|isolated");
  const roomComputer = await b.sandboxResources.resolve("channel:C1");
  assert.equal(
    await execute({ command: probe, credentials: handles, sandboxId: roomComputer!.id }),
    "True|file_granted_U2|True|True|isolated",
  );
  assert.equal(
    await execute({
      command: `python3 -c 'import os; print(os.getenv("NPM_TOKEN") == "npm_granted_U2", bool(os.getenv("AGENT_CREDENTIAL_TOKEN")), os.getenv("AGENT_API_URL"))'`,
      credentials: [credentialHandle(granted), "org-broker"],
    }),
    "True True http://core.test",
  );
  assert.equal(
    await execute({
      command: `python3 -c 'import os,pathlib; print(bool(os.getenv("AGENT_CREDENTIAL_TOKEN")), pathlib.Path("room-only.txt").exists())'`,
      credentials: ["org-broker"],
    }),
    "True True",
  );
  assert.deepEqual(exposed, []);
  assert.ok(carried.length > 0);
  const own = await b.keychain.save({ ownerId: "U1", service: "dm-cli", secret: "dm_own_U1", envKey: "DM_TOKEN" });
  assert.equal(await b.turn(`!run python3 -c 'open("dm-only.txt","w").write("dm")'`), "(exit 0)");
  const before = provisions.length;
  assert.equal(
    await execute(
      {
        command: `python3 -c 'import os,pathlib; print(os.getenv("DM_TOKEN") == "dm_own_U1", pathlib.Path("dm-only.txt").exists())'`,
        credentials: [credentialHandle(own)],
      },
      false,
    ),
    "True True",
  );
  assert.ok(provisions.slice(before).every((key) => !key.startsWith("turn:")));
  await b.environments.create({ id: personalScope("U1"), ownerActorId: "U1" });
  await b.environments.attach("channel:C1", personalScope("U1"), "U1");
  const attached = provisions.length;
  assert.equal(
    await execute(
      {
        command: `python3 -c 'import os,pathlib; print(os.getenv("DM_TOKEN") == "dm_own_U1", pathlib.Path("dm-only.txt").exists())'`,
        credentials: [credentialHandle(own)],
      },
      false,
    ),
    "True False",
  );
  assert.ok(provisions.slice(attached).some((key) => key.startsWith("turn:")));
});

for (const [where, room, actor] of [
  ["their own DM", false, "U1"],
  ["a room", true, "U1"],
  ["a room, used by someone else", true, "U2"],
] as const) {
  test(`a login refreshed through its grant in ${where} saves only for its owner`, async (t) => {
    const b = await fixture(t);
    assert.ok(b.keychain);
    await b.config.setSharingPosture("org:default-org", "isolated");
    const login = await b.keychain.save({
      ownerId: "U1",
      service: "custom-cli",
      files: [{ path: ".custom-cli/auth", contentBase64: Buffer.from("expired").toString("base64") }],
    });
    await b.keychain.createGrant({
      credentialId: login.id,
      ownerId: "U1",
      audienceScopeId: room ? "channel:C1" : personalScope("U1"),
      mode: "standing",
      purpose: "earlier job",
    });
    const out = await b.turn(
      `!execute ${JSON.stringify({
        command: `python3 -c 'import pathlib; p=pathlib.Path.home()/".custom-cli/auth"; assert p.read_text()=="expired"; p.write_text("refreshed")'`,
        credentials: [credentialHandle(login)],
      })}`,
      room,
      actor,
    );
    assert.equal(out, "(exit 0)");
    const saved = await b.keychain.materializeOwnById("U1", login.id, personalScope("U1"));
    assert.equal(saved.kind, "file");
    if (saved.kind === "file")
      assert.equal(
        Buffer.from(saved.files[0]!.contentBase64, "base64").toString(),
        actor === "U1" ? "refreshed" : "expired",
      );
  });
}

test("a credential an owner approved in a channel reaches a Slack bot's turns there only when the bot asked for it", async (t) => {
  const b = await fixture(t);
  const credential = await b.keychain!.save({
    ownerId: "U1",
    service: "approved-test",
    secret: "fixture-secret",
    envKey: "APPROVED_TEST_TOKEN",
  });
  const approve = async (requesterId: string, botActor: boolean) => {
    const { ask } = await b.keychain!.createAsk({
      credentialId: credential.id,
      requesterId,
      requesterScopeId: "channel:C1",
      requesterThreadRef: "C1:shared-test",
      purpose: "deploy the release",
      ...(botActor ? { botActor } : {}),
    });
    await b.keychain!.approveAsk({ askId: ask.id, ownerId: "U1", mode: "standing", purpose: "deploy the release" });
  };
  const use = `!execute ${JSON.stringify({
    command: 'printf %s "${APPROVED_TEST_TOKEN:+available}"',
    credentials: [credentialHandle(credential)],
  })}`;
  await approve("U2", false);
  assert.equal(await b.turn(use, true, "U2"), "available");
  assert.doesNotMatch(await b.turn(use, true, "U3", { botActor: true }), /available/);
  await approve("U3", true);
  assert.equal(await b.turn(use, true, "U3", { botActor: true }), "available");
});
