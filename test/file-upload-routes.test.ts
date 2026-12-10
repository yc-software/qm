import "./support/auto-fake-sprites.ts";
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { buildApp, testCore } from "./support/build-app.ts";
import { createServer } from "../src/api/server.ts";
import { mintCapabilityToken, CONTROL_PLANE_AUD } from "../src/auth/capability-token.ts";
import { signRequest } from "../src/auth/source-auth.ts";
import { mintPortalIdentity, PORTAL_IDENTITY_HEADER } from "../src/auth/portal-identity.ts";
import type { DirectFileUploads } from "../src/files/direct-file-upload.ts";
import type { FileArtifact } from "../src/files/file-artifact-store.ts";
import { uploadBlobKey } from "../src/files/durable-byte-store.ts";
import { FileUploadError, type FileUpload } from "../src/files/file-upload-store.ts";
import { scopeId } from "../src/types.ts";
import { testConfig } from "./support/test-config.ts";
import { createPostgresReplayDedupe } from "../src/auth/replay-dedupe.ts";
import { testDatabaseUrl } from "./support/test-database.ts";
import { TEST_TENANT } from "./support/test-tenant.ts";

const secret = "file-upload-test-secret".repeat(3);
const personal = scopeId("personal", "U1");
const channel = scopeId("channel", "C1");
const upload: FileUpload = {
  id: "a".repeat(32),
  actorId: "U1",
  scopeId: personal,
  name: "private.txt",
  mimetype: "text/plain",
  sizeBytes: 1,
  partSize: 64 * 1024 * 1024,
  checksums: [],
  uploadId: "private-upload",
  blobKey: uploadBlobKey(TEST_TENANT, "a".repeat(32)),
  state: "pending",
  expiresAt: Date.now() + 60_000,
  createdAt: Date.now(),
  lastActivityAt: Date.now(),
};
let server: Server;
let base: string;
let calls = 0;
const fake: DirectFileUploads = {
  async begin() {
    calls++;
    return upload;
  },
  async get(id) {
    return id === upload.id ? upload : null;
  },
  async list(actorId) {
    return [upload, { ...upload, id: "b".repeat(32), scopeId: channel }].filter((u) => u.actorId === actorId);
  },
  async sign() {
    calls++;
    return { url: "https://example.invalid/upload", headers: {}, expiresAt: Date.now() };
  },
  async complete() {
    calls++;
    return { id: "f".repeat(32), name: upload.name } as FileArtifact;
  },
  async abort() {
    calls++;
  },
  async sweep() {},
  start() {},
  async stop() {},
};
const token = (actorId: string, scope = personal, extra: Record<string, unknown> = {}) =>
  mintCapabilityToken(
    {
      actorId,
      scopeId: scope,
      audienceScopeId: scope,
      internalAudience: true,
      aud: CONTROL_PLANE_AUD,
      exp: Date.now() + 60_000,
      ...extra,
    },
    secret,
  );
const call = async (path: string, cap?: string, method = "GET", body?: unknown) =>
  fetch(base + path, {
    method,
    headers: { ...(cap ? { "x-agent-capability": cap } : {}), "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
before(async () => {
  const built = buildApp(testConfig({ signingSecret: secret }));
  built.app.belongsToScope = async () => true;
  built.app.authorizesCapabilityScope = async () => true;
  server = createServer(built.app, {
    ...testCore(built),
    replayDedupe: createPostgresReplayDedupe(testDatabaseUrl()),
    signingSecret: secret,
    fileUploads: fake,
    portalUrl: "https://qm.example/ui/",
  });
  await new Promise<void>((resolve) => server.listen(0, resolve));
  base = `http://localhost:${(server.address() as AddressInfo).port}`;
});
after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

test("direct upload routes require authenticated actor", async () => {
  assert.equal((await call("/v1/files/uploads", undefined, "POST", {})).status, 401);
});
test("an agent can initiate only inside the token scope even when actor belongs elsewhere", async () => {
  const result = await call("/v1/files/uploads", await token("U1", channel), "POST", {
    name: "file",
    scopeId: personal,
  });
  assert.equal(result.status, 403);
  assert.equal(calls, 0);
});
test("shared-scope tokens cannot read, sign, finish or abort the actor's personal uploads", async () => {
  const cap = await token("U1", channel);
  for (const [method, suffix] of [
    ["GET", ""],
    ["POST", "/parts/1"],
    ["POST", "/complete"],
    ["DELETE", ""],
  ]) {
    const result = await call(
      `/v1/files/uploads/${upload.id}${suffix}`,
      cap,
      method,
      method === "GET" ? undefined : {},
    );
    assert.equal(result.status, 404);
  }
  assert.equal(calls, 0);
});
test("another actor cannot discover an upload or obtain its signed URLs", async () => {
  const result = await call(`/v1/files/uploads/${upload.id}`, await token("U2", scopeId("personal", "U2")));
  assert.equal(result.status, 404);
});
test("owner can retrieve status and executable publisher with no credentials embedded", async () => {
  const cap = await token("U1");
  assert.equal((await call(`/v1/files/uploads/${upload.id}`, cap)).status, 200);
  const client = await call("/v1/files/upload-client", cap);
  assert.equal(client.status, 200);
  const text = await client.text();
  assert.ok(text.includes("def main():"));
  assert.ok(text.includes('os.environ["AGENT_API_TOKEN"]'));
  assert.ok(!text.includes(cap));
});

test("listing shows only the caller's unfinished uploads in the token scope and counts the rest", async () => {
  type Listing = { uploads: FileUpload[]; elsewhere: number };
  const body = async (cap: string) => (await (await call("/v1/files/uploads", cap)).json()) as Listing;
  assert.deepEqual(await body(await token("U1")), {
    uploads: [
      {
        id: upload.id,
        name: upload.name,
        sizeBytes: 1,
        state: "pending",
        createdAt: upload.createdAt,
        lastActivityAt: upload.lastActivityAt,
        expiresAt: upload.expiresAt,
      },
    ],
    elsewhere: 1,
  });
  assert.deepEqual(
    (await body(await token("U1", channel))).uploads.map((u) => u.id),
    ["b".repeat(32)],
  );
  assert.deepEqual(await body(await token("U2", scopeId("personal", "U2"))), { uploads: [], elsewhere: 0 });
});

test("a quota refusal tells the caller which of its uploads hold the quota", async () => {
  const built = buildApp(testConfig({ signingSecret: secret }));
  built.app.belongsToScope = async () => true;
  built.app.authorizesCapabilityScope = async () => true;
  const full = createServer(built.app, {
    ...testCore(built),
    replayDedupe: createPostgresReplayDedupe(testDatabaseUrl()),
    signingSecret: secret,
    fileUploads: {
      ...fake,
      async begin() {
        throw new FileUploadError("quota", 429, "upload_quota");
      },
    },
  });
  await new Promise<void>((resolve) => full.listen(0, resolve));
  try {
    const response = await fetch(`http://localhost:${(full.address() as AddressInfo).port}/v1/files/uploads`, {
      method: "POST",
      headers: { "x-agent-capability": await token("U1"), "content-type": "application/json" },
      body: JSON.stringify({ name: "next.txt" }),
    });
    assert.equal(response.status, 429);
    const result = (await response.json()) as { error: string; uploads: FileUpload[]; elsewhere: number };
    assert.equal(result.error, "upload_quota");
    assert.deepEqual(
      result.uploads.map((u) => u.name),
      ["private.txt"],
    );
    assert.equal(result.elsewhere, 1);
  } finally {
    await new Promise<void>((resolve) => full.close(() => resolve()));
  }
});

test("an unrouted method gets a 404 pointing at the catalog, not a capability refusal", async () => {
  const res = await fetch(`${base}/v1/files/uploads/${upload.id}/parts/1`, {
    method: "PUT",
    headers: { "x-agent-capability": await token("U1") },
    body: new Uint8Array([0xff]),
  });
  assert.equal(res.status, 404);
  assert.match(((await res.json()) as { message: string }).message, /^no route PUT .+; GET \/v1\/apis lists/);
});

test("completing an upload returns a web link that opens the file", async () => {
  const result = await call(`/v1/files/uploads/${upload.id}/complete`, await token("U1"), "POST", {});
  assert.equal(result.status, 200);
  assert.equal(((await result.json()) as { url: string }).url, `https://qm.example/ui/files/${"f".repeat(32)}`);
});

test("cross-scope and unattested tokens cannot view or start personal uploads", async () => {
  const dest = { type: "slack", target: "C1", audienceScopeId: channel };
  const cross = await token("U1", personal, { audienceScopeId: undefined, origin: "cron", destination: dest });
  const unattested = await token("U1", personal, { audienceScopeId: undefined, internalAudience: false });
  const list = async (tok: string) =>
    ((await (await call("/v1/files/uploads", tok)).json()) as { uploads: FileUpload[] }).uploads.map((u) => u.id);
  assert.deepEqual(await list(cross), ["b".repeat(32)]);
  assert.equal((await call(`/v1/files/uploads/${upload.id}`, cross)).status, 404);
  assert.equal((await call("/v1/files/uploads", cross, "POST", { name: "x.txt", scopeId: personal })).status, 403);
  assert.deepEqual(await list(unattested), []);
  assert.equal((await call("/v1/files/uploads", unattested, "POST", { name: "x.txt" })).status, 403);
  const personaActor = "system:persona:p1";
  const personaHome = scopeId("personal", personaActor);
  const personaTidy = await token(personaActor, personaHome);
  assert.equal((await call("/v1/files/uploads", personaTidy, "POST", { name: "tidy.txt" })).status, 201);
  assert.equal(
    (await call("/v1/files/uploads", personaTidy, "POST", { name: "leak.txt", scopeId: personal })).status,
    403,
  );
  assert.equal((await call(`/v1/files/uploads/${upload.id}`, personaTidy)).status, 404);
  const ts = Math.floor(Date.now() / 1000);
  const path = "/v1/files/uploads?viewer=U1";
  const srcRes = await fetch(base + path, {
    headers: {
      "x-timestamp": String(ts),
      "x-signature": signRequest(secret, ts, `GET\n${path}\n`),
      [PORTAL_IDENTITY_HEADER]: await mintPortalIdentity({ p: "U1", exp: Date.now() + 60_000 }, secret),
    },
  });
  assert.equal(srcRes.status, 200);
  const srcBody = (await srcRes.json()) as { uploads: FileUpload[]; elsewhere: number };
  assert.deepEqual(
    srcBody.uploads.map((u) => u.id),
    [upload.id],
  );
  assert.equal(srcBody.elsewhere, 1);
});
