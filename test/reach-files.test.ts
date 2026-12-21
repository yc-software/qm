import { channelPair, privateRoom, seedChannels, seedMembers, testMember } from "./support/directory-fixtures.ts";
import { installGlobalFakeSprites } from "./support/fake-sprites.ts";

const fakeSprites = installGlobalFakeSprites();
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { type Core } from "../src/wiring.ts";
import { buildApp, testCore } from "./support/build-app.ts";
import { createServer } from "../src/api/server.ts";
import { createMemoryDeliveryStore } from "../src/delivery/delivery-store.ts";
import { reachEnqueue } from "../src/reach/reach.ts";
import { scopeId } from "../src/types.ts";
import { mintCapabilityToken, CAPABILITY_TTL_MS } from "../src/auth/capability-token.ts";
import { testConfig } from "./support/test-config.ts";
import { selectDefaultSandbox } from "./support/default-sandbox.ts";
import { createPostgresReplayDedupe } from "../src/auth/replay-dedupe.ts";
import { testDatabaseUrl } from "./support/test-database.ts";

const SECRET = "reach-files-secret".repeat(3);

describe("POST /v1/reach with files", () => {
  let server: Server;
  let base: string;
  let built: Core;

  const capDm = (actorId: string, extra: Record<string, unknown> = {}) =>
    mintCapabilityToken(
      {
        actorId,
        scopeId: scopeId("personal", actorId),
        audienceScopeId: scopeId("personal", actorId),
        internalAudience: true,
        exp: Date.now() + CAPABILITY_TTL_MS,
        ...extra,
      },
      SECRET,
    );

  const post = (b: string, path: string, body: unknown, headers: Record<string, string> = {}) =>
    fetch(`${b}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify(body),
    });

  const seedFile = async (actorId: string, relPath: string, data: string) => {
    const handle = await built.sandbox.provision(scopeId("personal", actorId));
    await built.sandbox.writeFile(handle, relPath, data);
    await built.sandbox.teardown(handle, { keepWarm: true });
  };

  before(async () => {
    void fakeSprites;
    built = buildApp(testConfig({ signingSecret: SECRET }));
    await seedMembers(built.app, [testMember("U-carol", "Carol"), testMember("U-alice", "Alice")]);
    await selectDefaultSandbox(built, "U-carol", scopeId("personal", "U-carol"));
    server = createServer(built.app, {
      ...testCore(built),
      replayDedupe: createPostgresReplayDedupe(testDatabaseUrl()),
      signingSecret: SECRET,
    });
    await new Promise<void>((resolve) => server.listen(0, resolve));
    base = `http://localhost:${(server.address() as AddressInfo).port}`;
  });

  after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  const storeFile = async (owner: string, name: string, data: string, ownerScopeId = scopeId("personal", owner)) => {
    const id = `file-${owner}-${name}-${Math.random().toString(36).slice(2)}`;
    await built.files.put({
      id,
      ownerScopeId,
      createdBy: owner,
      name,
      path: `artifacts/${id}/${name}`,
      mimetype: "text/plain",
      data: Buffer.from(data),
      direction: "out",
    });
    return id;
  };

  const secondSandbox = async (actorId: string) => {
    const scope = scopeId("personal", actorId);
    const resources = built.sandboxResources.forTurn({ actorId, scopeId: scope, isCurrent: async () => true });
    return resources.create(actorId, scope, await resources.defaultBackend());
  };

  const readDelivered = async (deliveryId: string) => {
    const d = (await built.app.pendingDeliveries("principal")).find((x) => x.id === deliveryId);
    assert.ok(d?.attachments?.length);
    const out: string[] = [];
    for (const a of d!.attachments!) {
      const opened = await built.blobTransfer.open(a.blobId);
      const chunks: Buffer[] = [];
      for await (const c of opened!.stream) chunks.push(c as Buffer);
      out.push(`${a.name}:${Buffer.concat(chunks).toString()}`);
    }
    return out;
  };

  it("attaches a stored Files ID the sender can view", async () => {
    const id = await storeFile("U-carol", "stored.txt", "from Files\n");
    const res = await post(
      base,
      "/v1/reach",
      { text: "stored", recipient: "Alice", files: [{ file_id: id }] },
      { "x-agent-capability": await capDm("U-carol") },
    );
    assert.equal(res.status, 200);
    assert.deepEqual(await readDelivered(((await res.json()) as any).deliveryId), ["stored.txt:from Files\n"]);
  });

  it("refuses a stored Files ID the sender cannot view, without revealing it", async () => {
    const id = await storeFile("U-alice", "private.txt", "alice only\n");
    const res = await post(
      base,
      "/v1/reach",
      { text: "steal", recipient: "Alice", files: [{ file_id: id }] },
      { "x-agent-capability": await capDm("U-carol") },
    );
    assert.equal(res.status, 400);
    const body = (await res.json()) as any;
    assert.equal(body.error, "attach_failed");
    assert.doesNotMatch(body.message, /alice only/);
  });

  it("blocks personal stored file_id from guest or cross-scope turns while allowing current room files", async () => {
    const room = scopeId("channel", "C-REACH");
    await seedChannels(built.app, [privateRoom("C-REACH", "reach")], [channelPair("C-REACH", "U-carol")]);
    const [personalId, roomId, roomId2] = await Promise.all([
      storeFile("U-carol", "dm-secret.txt", "carol dm\n"),
      storeFile("U-carol", "room-file.txt", "room ok\n", room),
      storeFile("U-carol", "room-file-2.txt", "room 2\n", room),
    ]);
    const guestTok = await capDm("U-carol", { scopeId: room, audienceScopeId: room, internalAudience: false });
    const dest = { type: "slack", target: "C-REACH", audienceScopeId: room };
    const crossTok = await capDm("U-carol", { audienceScopeId: undefined, origin: "cron", destination: dest });
    const send = (file_id: string, tok: string) =>
      post(base, "/v1/reach", { text: "f", recipient: "Alice", files: [{ file_id }] }, { "x-agent-capability": tok });
    for (const tok of [guestTok, crossTok]) {
      const res = await send(personalId, tok);
      assert.deepEqual([res.status, ((await res.json()) as any).error], [400, "attach_failed"]);
    }
    const ok = await post(
      base,
      "/v1/reach",
      { text: "f", recipient: "Alice", files: [{ file_id: roomId }, { file_id: roomId2 }] },
      { "x-agent-capability": guestTok },
    );
    assert.equal(ok.status, 200);
    assert.deepEqual(await readDelivered(((await ok.json()) as any).deliveryId), [
      "room-file.txt:room ok\n",
      "room-file-2.txt:room 2\n",
    ]);
  });

  it("rolls back a staged stored file when a later workspace path in the batch is missing", async () => {
    const id = await storeFile("U-carol", "staged.txt", "staged\n");
    await built.blobTransfer.sweep?.(0);
    const before = (await built.files.listOwnedByScopes([scopeId("personal", "U-carol")])).files.length;
    const res = await post(
      base,
      "/v1/reach",
      { text: "mixed", recipient: "Alice", files: [{ file_id: id }, "reports/absent.md"] },
      { "x-agent-capability": await capDm("U-carol") },
    );
    assert.equal(res.status, 400);
    assert.match(((await res.json()) as any).message, /reports\/absent\.md \(not found\)/);
    assert.equal(await built.blobTransfer.sweep?.(0), 0, "no orphaned transfer blob");
    assert.equal(
      (await built.files.listOwnedByScopes([scopeId("personal", "U-carol")])).files.length,
      before,
      "no orphaned outbound artifact",
    );
  });

  it("reads workspace paths from an explicitly named sandbox_id instead of the default", async () => {
    const extra = await secondSandbox("U-carol");
    const handle = await built.sandbox.provision(scopeId("personal", "U-carol"), { sandboxId: extra.id });
    await built.sandbox.writeFile(handle, "only-here.md", "second box\n");
    await built.sandbox.teardown(handle, { keepWarm: true });
    const viaDefault = await post(
      base,
      "/v1/reach",
      { text: "default", recipient: "Alice", files: ["only-here.md"] },
      { "x-agent-capability": await capDm("U-carol") },
    );
    assert.equal(viaDefault.status, 400, "the default box doesn't have it");
    const res = await post(
      base,
      "/v1/reach",
      { text: "named", recipient: "Alice", files: ["only-here.md"], sandbox_id: extra.id },
      { "x-agent-capability": await capDm("U-carol") },
    );
    assert.equal(res.status, 200);
    assert.deepEqual(await readDelivered(((await res.json()) as any).deliveryId), ["only-here.md:second box\n"]);
    const access = built.sandboxResources.access;
    built.sandboxResources.access = async (...args) => ({ ...(await access(...args)), internalOnly: true });
    const body = { text: "named", recipient: "Alice", files: ["only-here.md"], sandbox_id: extra.id };
    const send = async (actAsActor: boolean) =>
      (await post(base, "/v1/reach", body, { "x-agent-capability": await capDm("U-carol", { actAsActor }) })).status;
    assert.deepEqual([await send(true), await send(false)], [200, 403]);
    built.sandboxResources.access = access;
  });

  it("refuses an unauthorized, unknown, or retired sandbox_id instead of falling back to the default", async () => {
    await seedFile("U-carol", "reports/fallback.md", "default box\n");
    const alices = await secondSandbox("U-alice");
    const retired = await secondSandbox("U-carol");
    await built.sandboxResources.retire("U-carol", retired.id);
    for (const sandbox_id of [alices.id, "no-such-sandbox", retired.id]) {
      const res = await post(
        base,
        "/v1/reach",
        { text: "x", recipient: "Alice", files: ["reports/fallback.md"], sandbox_id },
        { "x-agent-capability": await capDm("U-carol") },
      );
      assert.equal(res.status, 403, sandbox_id);
      assert.equal(((await res.json()) as any).error, "forbidden");
    }
    const access = built.sandboxResources.access;
    built.sandboxResources.access = async () => {
      throw new Error("record store unavailable");
    };
    try {
      const failed = await post(
        base,
        "/v1/reach",
        { text: "x", recipient: "Alice", files: ["reports/fallback.md"], sandbox_id: alices.id },
        { "x-agent-capability": await capDm("U-carol") },
      );
      assert.equal(failed.status, 500, "a store failure is not reported as an access denial");
    } finally {
      built.sandboxResources.access = access;
    }
    const malformed = await post(
      base,
      "/v1/reach",
      { text: "x", recipient: "Alice", files: ["reports/fallback.md"], sandbox_id: 7 },
      { "x-agent-capability": await capDm("U-carol") },
    );
    assert.equal(malformed.status, 400);
  });

  it("refuses a Slack bot's turn a swarm computer it may not use, named by sandbox_id or as the default", async (t) => {
    const scope = scopeId("personal", "U-carol");
    const resources = built.sandboxResources.forTurn({
      actorId: "U-carol",
      scopeId: scope,
      isCurrent: async () => true,
    });
    const worker = await resources.create(
      "U-carol",
      scope,
      await resources.defaultBackend(),
      "Swarm worker",
      undefined,
      undefined,
      undefined,
      "no-such-swarm",
    );
    const handle = await built.sandbox.provision(scope, { sandboxId: worker.id });
    await built.sandbox.writeFile(handle, "plan.md", "carol's plan\n");
    await built.sandbox.teardown(handle, { keepWarm: true });
    const send = async (botActor: boolean, sandboxId?: string, files: unknown[] = ["plan.md"]) =>
      post(
        base,
        "/v1/reach",
        { text: "plan", recipient: "Alice", files, ...(sandboxId ? { sandbox_id: sandboxId } : {}) },
        {
          "x-agent-capability": await mintCapabilityToken(
            {
              actorId: "U-carol",
              scopeId: scope,
              audienceScopeId: scope,
              internalAudience: true,
              exp: Date.now() + CAPABILITY_TTL_MS,
              ...(botActor ? { botActor } : {}),
            },
            SECRET,
          ),
        },
      );
    const bot = await send(true, worker.id);
    assert.equal(bot.status, 403);
    assert.deepEqual(await bot.json(), {
      error: "forbidden",
      message: "a Slack bot's turn can use only a computer it made that no person has used",
    });
    const person = await send(false, worker.id);
    assert.equal(person.status, 200);
    assert.deepEqual(await readDelivered(((await person.json()) as any).deliveryId), ["plan.md:carol's plan\n"]);
    const previousDefault = (await resources.resolve(scope))?.id ?? null;
    const provision = built.sandbox.provision.bind(built.sandbox);
    t.mock
      .method(built.sandbox, "provision")
      .mock.mockImplementationOnce((...args) =>
        resources.setDefault("U-carol", scope, worker.id).then(() => provision(...args)),
      );
    try {
      assert.match(((await (await send(true)).json()) as any).message, /plan\.md \(not found\)/);
      const botDefault = await send(true);
      assert.equal(botDefault.status, 403);
      assert.equal(((await botDefault.json()) as any).error, "forbidden");
      const ownFile = await send(true, undefined, [{ file_id: await storeFile("U-carol", "own.txt", "hers\n") }]);
      assert.match(((await ownFile.json()) as any).message, /\(not found\)/);
      const botStored = await send(true, undefined, [
        { file_id: await storeFile("U-carol", "stored.txt", "from Files\n", scopeId("org", "default-org")) },
      ]);
      assert.equal(botStored.status, 200);
      assert.deepEqual(await readDelivered(((await botStored.json()) as any).deliveryId), ["stored.txt:from Files\n"]);
      const personDefault = await send(false);
      assert.equal(personDefault.status, 200);
      assert.deepEqual(await readDelivered(((await personDefault.json()) as any).deliveryId), [
        "plan.md:carol's plan\n",
      ]);
    } finally {
      await resources.setDefault("U-carol", scope, previousDefault);
    }
  });

  it("composes named workspace files into the delivery as attachments (the silent-drop bug)", async () => {
    await seedFile("U-carol", "reports/report.md", "# hello Alice\n");
    const res = await post(
      base,
      "/v1/reach",
      { text: "here's the report", recipient: "Alice", files: ["reports/report.md"] },
      { "x-agent-capability": await capDm("U-carol") },
    );
    assert.equal(res.status, 200);
    const body = (await res.json()) as any;
    const d = (await built.app.pendingDeliveries("principal")).find((x) => x.id === body.deliveryId);
    assert.ok(d, "delivery is in the principal queue");
    assert.equal(d!.attachments?.length, 1, "the named file rides the delivery as an attachment");
    const a = d!.attachments![0]!;
    assert.equal(a.name, "report.md");
    assert.ok(a.blobId, "attachment is blob-backed");
    assert.equal(a.sizeBytes, "# hello Alice\n".length);
    assert.ok(a.artifactId, "attachment is registered as a durable file artifact (blobs are TTL-swept)");
    const opened = await built.blobTransfer.open(a.blobId);
    assert.ok(opened);
    const chunks: Buffer[] = [];
    for await (const c of opened!.stream) chunks.push(c as Buffer);
    assert.equal(Buffer.concat(chunks).toString(), "# hello Alice\n");
  });

  it("is all-or-nothing: a missing path refuses the WHOLE call and enqueues nothing", async () => {
    const beforeCount = (await built.app.pendingDeliveries("principal")).length;
    const res = await post(
      base,
      "/v1/reach",
      { text: "doomed", recipient: "Alice", files: ["reports/nope.md"] },
      { "x-agent-capability": await capDm("U-carol") },
    );
    assert.equal(res.status, 400);
    const body = (await res.json()) as any;
    assert.equal(body.error, "attach_failed");
    assert.match(body.message, /reports\/nope\.md \(not found\)/);
    assert.match(body.message, /nothing was sent/);
    assert.equal(
      (await built.app.pendingDeliveries("principal")).length,
      beforeCount,
      "no text-only delivery leaked out",
    );
  });

  it("rolls back the good file's staging when a mixed list fails — no orphaned blob or artifact behind the 400", async () => {
    await seedFile("U-carol", "reports/kept.md", "the good file\n");
    await built.blobTransfer.sweep?.(0);
    const res = await post(
      base,
      "/v1/reach",
      { text: "mixed", recipient: "Alice", files: ["reports/kept.md", "reports/gone.md"] },
      { "x-agent-capability": await capDm("U-carol") },
    );
    assert.equal(res.status, 400);
    const body = (await res.json()) as any;
    assert.equal(body.error, "attach_failed");
    assert.match(body.message, /reports\/gone\.md \(not found\)/);
    assert.equal(await built.blobTransfer.sweep?.(0), 0, "no orphaned transfer blob for the good file");
    const owned = await built.files.listOwnedByScopes([scopeId("personal", "U-carol")]);
    assert.ok(!owned.files.some((f) => f.name === "kept.md"), "no orphaned artifact for the good file");
    await seedFile("U-carol", "reports/kept2.md", "also good\n");
    const res2 = await post(
      base,
      "/v1/reach",
      { text: "mixed2", recipient: "Alice", files: ["reports/gone.md", "reports/kept2.md"] },
      { "x-agent-capability": await capDm("U-carol") },
    );
    assert.equal(res2.status, 400);
    assert.equal(await built.blobTransfer.sweep?.(0), 0, "no orphaned transfer blob when the bad path comes first");
    const owned2 = await built.files.listOwnedByScopes([scopeId("personal", "U-carol")]);
    assert.ok(!owned2.files.some((f) => f.name === "kept2.md"), "no orphaned artifact when the bad path comes first");
  });

  it("resolves the target BEFORE staging files: a bad recipient refuses with nothing created", async () => {
    await seedFile("U-carol", "reports/orphan.md", "would leak\n");
    const res = await post(
      base,
      "/v1/reach",
      { text: "to no one", recipient: "Nobody Realname", files: ["reports/orphan.md"] },
      { "x-agent-capability": await capDm("U-carol") },
    );
    assert.equal(res.status, 404);
    assert.equal(((await res.json()) as any).error, "recipient_not_found");
    const owned = await built.files.listOwnedByScopes([scopeId("personal", "U-carol")]);
    assert.ok(
      !owned.files.some((f) => f.name === "orphan.md"),
      "no artifact registered for a failed target resolution",
    );
  });

  it("rejects a malformed files field instead of ignoring it", async () => {
    const res = await post(
      base,
      "/v1/reach",
      { text: "x", recipient: "Alice", files: "reports/report.md" },
      { "x-agent-capability": await capDm("U-carol") },
    );
    assert.equal(res.status, 400);
    assert.match(((await res.json()) as any).message, /files must be/);
    const res2 = await post(
      base,
      "/v1/reach",
      { text: "x", recipient: "Alice", files: [42] },
      { "x-agent-capability": await capDm("U-carol") },
    );
    assert.equal(res2.status, 400);
  });

  it("rejects a path that climbs out of the workspace (.. segments)", async () => {
    const res = await post(
      base,
      "/v1/reach",
      { text: "x", recipient: "Alice", files: ["../home-secret.txt"] },
      { "x-agent-capability": await capDm("U-carol") },
    );
    assert.equal(res.status, 400);
    assert.match(((await res.json()) as any).message, /no \.\. path segments/);
    const res2 = await post(
      base,
      "/v1/reach",
      { text: "x", recipient: "Alice", files: ["reports/../../etc/passwd"] },
      { "x-agent-capability": await capDm("U-carol") },
    );
    assert.equal(res2.status, 400);
  });

  it("rejects files on a react/delete (attachments compose into a text post only)", async () => {
    const res = await post(
      base,
      "/v1/reach",
      { react: { ts: "123.456", emoji: "tada" }, channel: "eng", files: ["reports/report.md"] },
      { "x-agent-capability": await capDm("U-carol") },
    );
    assert.equal(res.status, 400);
    assert.match(((await res.json()) as any).message, /files compose into a text post/);
  });

  it("a plain text-only reach still works unchanged", async () => {
    const res = await post(
      base,
      "/v1/reach",
      { text: "no files here", recipient: "Alice" },
      { "x-agent-capability": await capDm("U-carol") },
    );
    assert.equal(res.status, 200);
    const body = (await res.json()) as any;
    const d = (await built.app.pendingDeliveries("principal")).find((x) => x.id === body.deliveryId);
    assert.ok(d);
    assert.equal(d!.attachments, undefined);
  });
});

describe("reachEnqueue cross-scope delivery", () => {
  it("a delivery composed in one scope carries text AND attachments into another (person-keyed parity, §10)", async () => {
    const deliveries = createMemoryDeliveryStore();
    const d = await reachEnqueue({
      deliveries,
      destination: { type: "channel", target: "C-eng", audienceScopeId: scopeId("channel", "C-eng") },
      text: "composed output",
      attachments: [{ name: "report.txt", mimetype: "text/plain", sizeBytes: 6, blobId: "b1" }],
      idempotencyKey: "k-cross-scope",
    });
    assert.equal(d.text, "composed output");
    assert.equal(d.attachments?.length, 1, "attachments ride the delivery");
  });
});
