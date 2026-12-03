import "./support/auto-fake-sprites.ts";
import { test, mock, type TestContext } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { randomUUID } from "node:crypto";
import { createMockAgent } from "./support/mock-agent.ts";
import type { AgentTurnInput } from "../src/agent/agent.ts";
import { mintCapabilityToken, type CapabilityClaims } from "../src/auth/capability-token.ts";
import { signedHeaders } from "../plugins/chassis/src/core-client.ts";
import { credentialHandle } from "../src/credentials/keychain.ts";
import { testConfig } from "./support/test-config.ts";
import { createPostgresReplayDedupe } from "../src/auth/replay-dedupe.ts";
import { testDatabaseUrl } from "./support/test-database.ts";
import { personalScope } from "../src/types.ts";
import { settle } from "./support/settle.ts";

mock.module("./support/mock-agent.ts", {
  namedExports: {
    createMockAgent: () => {
      const h = createMockAgent();
      const run = h.runTurn;
      h.runTurn = async (turn: AgentTurnInput) => {
        const match = /!proof (\{[^\n]+\})/.exec(turn.input);
        if (!match) return run(turn);
        const command = JSON.parse(match[1]!) as {
          id?: string;
          command: string;
          credentials?: string[];
        };
        await turn.emit({ kind: "UserMessage", text: turn.input });
        let reply: string;
        try {
          const out = await turn.tools.execute(command.command, {
            ...(command.id ? { sandboxId: command.id } : {}),
            ...(command.credentials ? { credentials: command.credentials } : {}),
          });
          reply = out.stdout.trim() || out.stderr.trim();
        } catch (e) {
          reply = `DENIED: ${String(e)}`;
        }
        await turn.emit({ kind: "AgentMessage", text: reply });
        return { reply };
      };
      return h;
    },
  },
});
const { buildApp, testCore } = await import("./support/build-app.ts");
const { createServer } = await import("../src/api/server.ts");
const SECRET = "synthetic-continuity-http-signing-key";
const members = ["alice", "bob"].map((id) => ({ id, type: "internal" as const }));

async function fixture(t: TestContext) {
  const b = buildApp(testConfig({ signingSecret: SECRET, memoryCapture: "off" }));
  await b.config.hydrate?.();
  await b.identity.refresh();
  await b.deploymentLayerReady();
  await b.app.upsertDirectory(
    ["alice", "bob", "stranger"].map((principalId) => ({
      principalId,
      displayName: principalId,
      type: "internal" as const,
    })),
  );
  const roster = (ids: string[]) =>
    b.directory.replaceChannels(
      [{ channelId: "public-room", name: "public-room", isPrivate: false }],
      ids.map((principalId) => ({ channelId: "public-room", principalId })),
    );
  await roster(["alice", "bob"]);
  await b.config.setSharingPosture("org:default-org", "open");
  const sharedSandbox = await b.sandboxResources.create("alice", "channel:public-room", "sprites", "shared-proof");
  await b.sandboxResources.setDefault("alice", "channel:public-room", sharedSandbox.id);
  const server = createServer(b.app, {
    ...testCore(b),
    replayDedupe: createPostgresReplayDedupe(testDatabaseUrl()),
    signingSecret: SECRET,
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  t.after(async () => {
    await new Promise<void>((r) => server.close(() => r()));
    b.scheduler.stop();
    await b.runtime.stop();
  });
  const cap = (actorId: string, scopeId: CapabilityClaims["scopeId"] = "channel:public-room") =>
    mintCapabilityToken(
      {
        actorId,
        scopeId,
        audienceScopeId: scopeId,
        members,
        internalAudience: true,
        personAuthority: true,
        exp: Date.now() + 600_000,
        destination: { type: "slack", target: "public-room", audienceScopeId: "channel:public-room" },
      },
      SECRET,
    );
  const request = async (method: string, path: string, token: string, body?: unknown) => {
    const response = await fetch(base + path, {
      method,
      headers: { "x-agent-capability": token, "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return {
      status: response.status,
      body: (await response.json()) as { cron: { id: string; runAs?: string }; runs?: Array<{ status: string }> },
    };
  };
  const awaitFire = async (id: string, token: string) => {
    const deadline = Date.now() + 10000;
    while (Date.now() < deadline) {
      const response = await request("GET", `/v1/crons/${id}/runs`, token);
      assert.equal(response.status, 200, JSON.stringify(response.body));
      if (response.body.runs?.some((f) => f.status !== "running")) return response.body.runs;
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.fail("HTTP scheduler fire did not finish within 10s");
  };
  const turn = async (
    text: string,
    actor = "alice",
    room = true,
    audience: { externalId: string; isExternalGuest?: boolean }[] = members.map((m) => ({ externalId: m.id })),
  ) => {
    const body = JSON.stringify({
      surface: "test",
      idempotencyKey: randomUUID(),
      actor: { externalId: actor },
      origin: { kind: "human" },
      conversation: room
        ? {
            kind: "channel",
            channelRef: "public-room",
            threadRef: `proof:${actor}`,
            audience,
            publishMembers: audience,
          }
        : { kind: "dm", threadRef: `proof-dm:${actor}` },
      text,
    });
    const response = await fetch(base + "/v1/turns", {
      method: "POST",
      headers: { ...signedHeaders(SECRET, "POST", "/v1/turns", body), "content-type": "application/json" },
      body,
    });
    const result = (await response.json()) as { status: string; reply?: string; reason?: string };
    return { ...result, http: response.status };
  };
  return { ...b, cap, request, turn, roster, awaitFire };
}

test("HTTP Open continuity: personal sandbox follows owner into shared channel and back, never another member", async (t) => {
  const b = await fixture(t);
  const resource = await b.sandboxResources.create("alice", personalScope("alice"), "sprites", "personal-proof");
  const command = (cmd: string) => `!proof ${JSON.stringify({ id: resource.id, command: cmd })}`;
  const first = await b.turn(command("printf continuity-sentinel > proof.txt; cat proof.txt"), "alice", false);
  assert.equal(first.http, 200, JSON.stringify(first));
  assert.equal(first.reply, "continuity-sentinel");
  assert.equal((await b.turn(command("cat proof.txt"))).reply, "continuity-sentinel");
  assert.match((await b.turn(command("cat proof.txt"), "bob")).reply ?? "", /DENIED/);
  assert.match((await b.turn(command("cat proof.txt"), "stranger")).reply ?? "", /DENIED/);
  await b.config.setSharingPosture(personalScope("alice"), "isolated");
  assert.match((await b.turn(command("cat proof.txt"))).reply ?? "", /DENIED/);
  assert.equal((await b.turn(command("cat proof.txt"), "alice", false)).reply, "continuity-sentinel");
  await b.config.clearSharingPosture(personalScope("alice"));
  await b.roster(["bob"]);
  assert.equal((await b.turn(command("cat proof.txt"))).reply, "continuity-sentinel");
  const guests = [{ externalId: "alice" }, { externalId: "guest", isExternalGuest: true }];
  const refused = await b.turn(command("cat proof.txt"), "alice", true, guests);
  assert.equal(refused.http, 403);
  assert.equal(refused.status, "refused");
  assert.equal(refused.reply, undefined);
});

test("HTTP Open continuity: only the owner or a write grantee edits; grantee edits keep the owner, notify privately, and fire with owner resources", async (t) => {
  const b = await fixture(t);
  const resource = await b.sandboxResources.create("alice", personalScope("alice"), "sprites", "cron-proof");
  const action = `!proof ${JSON.stringify({ id: resource.id, command: "printf cron-owner-resource" })}`;
  const owner = await b.cap("alice");
  const member = await b.cap("bob");
  const created = await b.request("POST", "/v1/crons", owner, {
    title: "Continuity proof",
    schedule: { everyMs: 3600000 },
    task: action,
  });
  assert.equal(created.status, 200, JSON.stringify(created.body));
  const id = created.body.cron.id as string;
  assert.equal((await b.request("PATCH", `/v1/crons/${id}`, member, { title: "Unshared edit" })).status, 403);
  const shared = await b.request("POST", "/v1/share", owner, {
    type: "cron",
    id,
    toScope: personalScope("bob"),
    permission: "write",
  });
  assert.equal(shared.status, 200, JSON.stringify(shared.body));
  const edit = await b.request("PATCH", `/v1/crons/${id}`, member, { title: "Member edited proof" });
  assert.equal(edit.status, 200, JSON.stringify(edit.body));
  assert.equal((await b.crons.get(id))?.owner, "alice");
  await settle(async () => (await b.deliveries.pending("principal")).length > 0);
  const notices = await b.deliveries.pending("principal");
  assert.equal(notices.length, 1);
  assert.equal(notices[0]!.destination.target, "alice");
  assert.match(notices[0]!.text, /bob.*renamed/);
  assert.equal(
    (await b.request("PATCH", `/v1/crons/${id}`, await b.cap("stranger"), { title: "hijacked" })).status,
    403,
  );
  const fired = await b.request("POST", `/v1/crons/${id}/run`, owner, {});
  assert.equal(fired.status, 200, JSON.stringify(fired.body));
  const log = await b.awaitFire(id, owner);
  assert.ok(log?.length, "HTTP scheduler created a fire log");
  assert.ok(
    (await b.deliveries.pending("slack")).some((d) => d.text.includes("cron-owner-resource")),
    JSON.stringify(log),
  );
  assert.equal(
    (
      await b.request("PATCH", `/v1/crons/${id}`, await b.cap("alice", personalScope("alice")), {
        title: "Back in personal",
      })
    ).status,
    200,
  );
  assert.equal((await b.deliveries.pending("principal")).length, 1, "owner edits do not notify themselves");
});

test("HTTP Open shared cron isolates synthetic owner credential and revokes resource access", async (t) => {
  const b = await fixture(t);
  assert.ok(b.keychain);
  const credential = await b.keychain.save({
    ownerId: "alice",
    service: "continuity-synthetic",
    envKey: "CONTINUITY_PROOF_TOKEN",
    secret: "synthetic-owner-sentinel",
  });
  const owner = await b.cap("alice");
  const created = await b.request("POST", "/v1/crons", owner, {
    title: "Owner keychain proof",
    schedule: { everyMs: 3600000 },
    task: `!proof ${JSON.stringify({ credentials: [credentialHandle(credential)], command: 'test "$CONTINUITY_PROOF_TOKEN" = "synthetic-owner-sentinel" && printf owner-credential-present' })}`,
  });
  assert.equal(created.status, 200, JSON.stringify(created.body));
  const id = created.body.cron.id;
  assert.equal((await b.request("POST", `/v1/crons/${id}/run`, owner, {})).status, 200);
  const log = await b.awaitFire(id, owner);
  assert.ok(
    (await b.deliveries.pending("slack")).some((d) => d.text.includes("owner-credential-present")),
    JSON.stringify(log),
  );
  assert.equal(
    (await b.turn('!run printf "%s" "${CONTINUITY_PROOF_TOKEN-unset}"', "bob")).reply,
    "unset",
    "owner secret is not resident on the shared computer",
  );
  await b.roster(["bob"]);
  const result = await b.scheduler.runNow(id);
  if (result.started) await result.settled;
  assert.equal(
    (await b.deliveries.pending("slack")).filter((d) => d.text.includes("owner-credential-present")).length,
    1,
    "once the owner leaves, the public-channel cron no longer gets their keychain",
  );
});

test("HTTP an owner's cron fire and their own turn both write back changes to their saved login", async (t) => {
  const b = await fixture(t);
  const keychain = b.keychain!;
  const encode = (text: string) => Buffer.from(text).toString("base64");
  const token = (startUrl: string, accessToken: string) => JSON.stringify({ startUrl, accessToken });
  const credential = await keychain.save({
    ownerId: "alice",
    service: "aws",
    files: [
      { path: ".aws/sso/cache/session.json", contentBase64: encode(token("https://alice.example", "t0")) },
      { path: ".aws/config", contentBase64: encode("[profile alice]") },
    ],
  });
  const proof = (session: string, config: string) =>
    `!proof ${JSON.stringify({ credentials: [credentialHandle(credential)], command: `printf %s '${session}' | tee "$HOME/.aws/sso/cache/session.json"; printf %s '${config}' | tee "$HOME/.aws/config"` })}`;
  const saved = async () =>
    Object.fromEntries(
      (await keychain.materializeOwnFiles("alice"))[0]!.files.map((f) => [
        f.path,
        Buffer.from(f.contentBase64, "base64").toString(),
      ]),
    );
  const owner = await b.cap("alice");
  for (const [session, config] of [
    [token("https://alice.example", "t1"), "[profile cron]"],
    [token("https://other.example", "t2"), "[profile cron2]"],
  ]) {
    const created = await b.request("POST", "/v1/crons", owner, {
      title: "Refresh proof",
      schedule: { everyMs: 3600000 },
      task: proof(session!, config!),
    });
    assert.equal((await b.request("POST", `/v1/crons/${created.body.cron.id}/run`, owner, {})).status, 200);
    await b.awaitFire(created.body.cron.id, owner);
    assert.deepEqual(await saved(), { ".aws/config": config, ".aws/sso/cache/session.json": session });
  }
  await b.turn(proof(token("https://other.example", "t3"), "[profile typed]"), "alice");
  assert.deepEqual(await saved(), {
    ".aws/config": "[profile typed]",
    ".aws/sso/cache/session.json": token("https://other.example", "t3"),
  });
});

for (const isPrivate of [false, true]) {
  for (const veto of ["org:default-org", personalScope("alice"), "channel:public-room"]) {
    test(`HTTP Open cron opt-out stops owner credentials before materialization (${isPrivate ? "private" : "public"}, ${veto})`, async (t) => {
      const b = await fixture(t);
      assert.ok(b.keychain);
      await b.directory.replaceChannels(
        [{ channelId: "public-room", name: "public-room", isPrivate }],
        ["alice", "bob"].map((principalId) => ({ channelId: "public-room", principalId })),
      );
      const credential = await b.keychain.save({
        ownerId: "alice",
        service: "continuity-veto",
        envKey: "CONTINUITY_VETO_TOKEN",
        secret: "synthetic-veto-sentinel",
      });
      const response = await b.request("POST", "/v1/crons", await b.cap("alice"), {
        title: "Opt-out proof",
        schedule: { everyMs: 3600000 },
        task: `!proof ${JSON.stringify({ credentials: [credentialHandle(credential)], command: 'test "$CONTINUITY_VETO_TOKEN" = "synthetic-veto-sentinel" && printf veto-credential-present' })}`,
      });
      assert.equal(response.status, 200, JSON.stringify(response.body));
      const id = response.body.cron.id;
      const initial = await b.scheduler.runNow(id);
      assert.equal(initial.started, true);
      if (initial.started) await initial.settled;
      assert.ok((await b.deliveries.pending("slack")).some((d) => d.text.includes("veto-credential-present")));
      const original = b.keychain.materializeOwnById.bind(b.keychain);
      let materializations = 0;
      b.keychain.materializeOwnById = async (...args: Parameters<typeof original>) => {
        materializations++;
        return original(...args);
      };
      await b.config.setSharingPosture(veto, "isolated");
      const revoked = await b.scheduler.runNow(id);
      if (revoked.started) await revoked.settled;
      assert.equal(materializations, 0);
      assert.equal(
        (await b.deliveries.pending("slack")).filter((d) => d.text.includes("veto-credential-present")).length,
        1,
      );
      assert.equal((await b.turn('!run printf "%s" "${CONTINUITY_VETO_TOKEN-unset}"', "bob")).reply, "unset");
    });
  }
}

test("HTTP private channel cron runs without its owner's keychain once the conversation isn't Open", async (t) => {
  const b = await fixture(t);
  assert.ok(b.keychain);
  await b.directory.replaceChannels(
    [{ channelId: "public-room", name: "private-room", isPrivate: true }],
    ["alice", "bob"].map((principalId) => ({ channelId: "public-room", principalId })),
  );
  await b.config.setSharingPosture("org:default-org", "isolated");
  const credential = await b.keychain.save({
    ownerId: "alice",
    service: "continuity-isolated",
    envKey: "CONTINUITY_ISOLATED_TOKEN",
    secret: "synthetic-isolated-sentinel",
  });
  const cron = await b.crons.create({
    owner: "alice",
    createdBy: "alice",
    ownerScopeId: "channel:public-room",
    schedule: { everyMs: 3600000 },
    action: `!proof ${JSON.stringify({ credentials: [credentialHandle(credential)], command: 'test "$CONTINUITY_ISOLATED_TOKEN" = "synthetic-isolated-sentinel" && printf isolated-credential-present' })}`,
    destination: { type: "slack", target: "public-room", audienceScopeId: "channel:public-room" },
  });
  const fired = await b.scheduler.runNow(cron.id);
  assert.equal(fired.started, true);
  if (fired.started) await fired.settled;
  const { runs } = await b.crons.listFires(cron.id);
  assert.equal(runs.at(-1)?.status, "ok", "the fire still runs");
  assert.ok(!(await b.deliveries.pending("slack")).some((d) => d.text.includes("isolated-credential-present")));
  assert.equal((await b.crons.get(cron.id))?.enabled, true);
});
