import { test } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { seal } from "../plugins/chassis/src/sealed.ts";
import { deriveKey } from "../plugins/portal/src/session.ts";
import { createServer as createHttpServer, type IncomingMessage } from "node:http";
import { WebSocket, WebSocketServer } from "ws";
import type { AddressInfo } from "node:net";
import type { Duplex } from "node:stream";
import { createApp } from "../src/api/app.ts";
import { createInsecureTestServer } from "../src/api/server.ts";
import { createDeployStore } from "../src/deploy/deploy-store.ts";
import { createDeployService } from "../src/deploy/deploy-service.ts";
import type { DeployEndpoint } from "../src/deploy/deploy-provider.ts";
import { createAclStore } from "../src/acl/acl-store.ts";
import { createIdentityService } from "../src/identity/identity-service.ts";
import { scopeId } from "../src/types.ts";
import { singleProcessDeps } from "./support/single-process.ts";
import { createPostgresDirectoryStore } from "../src/directory/postgres-directory-store.ts";
import { createPostgresSessionStore } from "../src/sessions/postgres-session-store.ts";
import { testDatabaseUrl, testDeployBackings, testMap } from "./support/test-database.ts";
import { createPostgresGrantStore } from "../src/acl/postgres-grant-store.ts";
import { orgId } from "../src/config.ts";
import { testCore } from "./support/build-app.ts";

const SESSION_SECRET = "portal-session-secret";
const HOST = "live.apps.example.com";
const auditLog = {
  record() {},
  async recordOnce() {},
  events: async () => [],
  tail: async () => [],
};

function mintPortalSession(sub: string): string {
  const now = Math.floor(Date.now() / 1000);
  return seal(
    { k: "session", sub, org: orgId(), iat: now, exp: now + 3600 },
    deriveKey(SESSION_SECRET, "portal.session.v1"),
  );
}

interface Upgraded {
  status: number;
  socket?: WebSocket;
}

function openSocket(port: number, headers: Record<string, string>, protocols: string[] = []): Promise<Upgraded> {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?room=1`, protocols, { headers: { Host: HOST, ...headers } });
  return new Promise((resolve, reject) => {
    ws.once("open", () => resolve({ status: 101, socket: ws }));
    ws.once("unexpected-response", (req, res) => {
      resolve({ status: res.statusCode ?? 0 });
      req.destroy();
    });
    ws.once("error", reject);
  });
}

async function roundTrip(ws: WebSocket, text: string): Promise<string> {
  ws.send(text);
  const [data] = await once(ws, "message");
  return String(data);
}

function echoServer(seen: IncomingMessage[] = [], appSockets: WebSocket[] = []) {
  const upstream = createHttpServer((_req, res) => res.end("plain"));
  new WebSocketServer({ server: upstream }).on("connection", (socket, req) => {
    seen.push(req);
    appSockets.push(socket);
    socket.on("message", (data) => socket.send(`echo:${String(data)}`));
  });
  upstream.listen(0);
  return upstream;
}

async function gateway(endpoint: DeployEndpoint) {
  const backings = testDeployBackings();
  const deployStore = createDeployStore(backings);
  const deploy = createDeployService({
    ...singleProcessDeps(),
    deployStore,
    provider: { profile: { managedScaleToZero: false }, apply: async () => endpoint, destroy: async () => {} },
    auditLog,
    acl: createAclStore(createPostgresGrantStore(testDatabaseUrl())),
    deployDir: mkdtempSync(join(tmpdir(), "websocket-")),
  });
  const app = createApp({
    deploy,
    acl: createAclStore(createPostgresGrantStore(testDatabaseUrl())),
    directory: createPostgresDirectoryStore(testDatabaseUrl()),
    sessions: createPostgresSessionStore(backings.databaseUrl),
    identity: createIdentityService(testMap(), { externalMembers: testMap() }),
  } as unknown as Parameters<typeof createApp>[0]);
  await app.deploy({
    ownerScopeId: scopeId("personal", "U1"),
    createdBy: "U1",
    entrypoint: "x",
    files: [],
    name: "live",
  });
  const server = createInsecureTestServer(app, {
    ...testCore(),
    deployAppsDomain: "apps.example.com",
    deployGateSecret: "gate-secret",
    deployAppsSessionSecret: SESSION_SECRET,
    deployAppsLoginUrl: "https://portal.example.com",
    auditLog,
  });
  server.listen(0);
  return { server, port: (server.address() as AddressInfo).port };
}

function connections(server: {
  getConnections(cb: (error: Error | null, count: number) => void): unknown;
}): Promise<number> {
  return new Promise((resolve) => server.getConnections((_error, count) => resolve(count)));
}

function close(server: { close(cb: () => void): unknown }): Promise<void> {
  return new Promise((resolve) => server.close(() => resolve()));
}

test("app WebSocket: a signed-in owner's upgrade is proxied to the app and frames flow both ways", async () => {
  const seen: IncomingMessage[] = [];
  const appSockets: WebSocket[] = [];
  const upstream = echoServer(seen, appSockets);
  const { server, port } = await gateway({ host: "127.0.0.1", port: (upstream.address() as AddressInfo).port });
  try {
    const ws = await openSocket(
      port,
      { Cookie: `portal_session=${mintPortalSession("U1")}; theme=dark`, Origin: `https://${HOST}` },
      ["vite-hmr"],
    );
    assert.equal(ws.status, 101);
    assert.equal(ws.socket!.protocol, "vite-hmr");
    assert.equal(await roundTrip(ws.socket!, "hello"), "echo:hello");
    const req = seen[0]!;
    assert.equal(req.url, "/ws?room=1");
    assert.equal(req.headers["sec-websocket-protocol"], "vite-hmr");
    assert.equal(req.headers.cookie, "theme=dark", "the portal session cookie never reaches the app");
    const appClosed = once(appSockets[0]!, "close");
    ws.socket!.terminate();
    await appClosed;
    assert.equal(await connections(upstream), 0, "closing the browser side tears down the app side");
  } finally {
    await close(server);
    await close(upstream);
  }
});

test("app WebSocket: anonymous, unshared and cross-origin upgrades are refused before reaching the app", async () => {
  let upgrades = 0;
  const upstream = createHttpServer();
  upstream.on("upgrade", (_req, socket: Duplex) => {
    upgrades++;
    socket.destroy();
  });
  upstream.listen(0);
  const { server, port } = await gateway({ host: "127.0.0.1", port: (upstream.address() as AddressInfo).port });
  try {
    assert.equal((await openSocket(port, {})).status, 401);
    assert.equal((await openSocket(port, { Cookie: `portal_session=${mintPortalSession("U9")}` })).status, 403);
    const crossSite = await openSocket(port, {
      Cookie: `portal_session=${mintPortalSession("U1")}`,
      Origin: "https://other.apps.example.com",
    });
    assert.equal(crossSite.status, 403, "another app on the same site cannot ride the viewer's session");
    assert.equal(upgrades, 0);
  } finally {
    await close(server);
    await close(upstream);
  }
});

test("app WebSocket: an endpoint served over HTTP/2 is still upgraded over HTTP/1.1", async () => {
  const upstream = echoServer();
  const { server, port } = await gateway({
    host: "127.0.0.1",
    port: (upstream.address() as AddressInfo).port,
    httpVersion: "2",
  });
  try {
    const ws = await openSocket(port, { Cookie: `portal_session=${mintPortalSession("U1")}` });
    assert.equal(ws.status, 101);
    assert.equal(await roundTrip(ws.socket!, "via h1"), "echo:via h1");
    ws.socket!.terminate();
  } finally {
    await close(server);
    await close(upstream);
  }
});
