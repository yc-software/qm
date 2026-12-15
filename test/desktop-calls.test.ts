import "./support/auto-fake-sprites.ts";
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { createServer } from "../src/api/server.ts";
import type { SessionStateEvent } from "../src/runs/session-state-bus.ts";
import { DESKTOP_CODE_REQUIRED_TEXT, desktopCallFor, NO_DESKTOP_TEXT } from "../src/surfaces/desktop-calls.ts";
import { currentDesktopDownload } from "../src/api/routes/desktop-download.ts";
import { buildApp, stopAtEnd } from "./support/build-app.ts";
import { browserSessionCookie, browserSessionDeps } from "./support/browser-session.ts";
import { testConfig } from "./support/test-config.ts";

const config = testConfig({ signingSecret: "desktop-calls-signing-secret-0123456789" });
const built = stopAtEnd(buildApp(config));
const server = createServer(built.app, { ...built, ...browserSessionDeps });
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
after(() => new Promise<void>((resolve) => server.close(() => resolve())));
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

const events: SessionStateEvent[] = [];
built.sessionStateBus.subscribe((event) => {
  if (event.state === "ui") events.push(event);
});
const relay = { bus: built.sessionStateBus, uiState: built.uiState, signals: built.signals };
const [windowA, windowB] = [randomUUID(), randomUUID()];

const call = (opts: { clientId?: string; signal?: AbortSignal; timeoutMs?: number; args?: unknown } = {}) =>
  desktopCallFor(relay, {
    actorId: "alice",
    threadRef: "web:alice:t1",
    sessionId: "s1",
    runId: randomUUID(),
    ...(opts.clientId ? { clientId: opts.clientId } : {}),
  })!(opts.args ?? { code: "await computer.listApps()" }, opts.timeoutMs ?? 20_000, opts.signal);

const post = (path: string, body: unknown, user = "alice") =>
  fetch(`${base}/api/desktop/calls/${path}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      origin: browserSessionDeps.portalUrl,
      cookie: browserSessionCookie(user),
    },
    body: JSON.stringify(body),
  });

async function announced(stop?: boolean): Promise<string> {
  for (let i = 0; i < 100; i++) {
    const idx = events.findIndex((e) => e.ui?.kind === "desktop" && e.ui.stop === stop);
    if (idx >= 0) {
      const event = events.splice(idx, 1)[0]!;
      assert.deepEqual(event.participants, ["alice"]);
      if (event.ui?.kind === "desktop") return event.ui.callId;
    }
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.fail("no desktop call announced");
}

test("a call from any turn reaches the person's open desktop app, which claims and answers it once", async () => {
  const pending = call();
  const id = await announced();
  assert.equal((await post(`${id}/claim`, { desktopClientId: windowA }, "bob")).status, 404);
  const claim = await post(`${id}/claim`, { desktopClientId: windowA });
  assert.equal(claim.status, 200);
  assert.deepEqual(((await claim.json()) as { args: unknown }).args, { code: "await computer.listApps()" });
  assert.equal((await post(`${id}/claim`, { desktopClientId: windowB })).status, 404, "a second window loses");
  assert.equal(
    (await post(`${id}/claim`, { desktopClientId: windowA })).status,
    404,
    "a duplicate announcement cannot run the call twice in the same window",
  );
  const forged = await post(`${id}/result`, { desktopClientId: windowB, result: { content: "forged" } });
  assert.equal(forged.status, 404);
  const answered = await post(`${id}/result`, { desktopClientId: windowA, result: { content: "Calculator" } });
  assert.equal(answered.status, 200);
  assert.deepEqual(await pending, { content: "Calculator" });
});

test("a call from a desktop app turn is claimable only by the window that sent it", async () => {
  const pending = call({ clientId: windowA });
  const id = await announced();
  assert.equal((await post(`${id}/claim`, { desktopClientId: windowB })).status, 404);
  assert.equal((await post(`${id}/claim`, { desktopClientId: windowA })).status, 200);
  await post(`${id}/result`, { desktopClientId: windowA, result: { content: "ok" } });
  assert.deepEqual(await pending, { content: "ok" });
});

test("with no desktop app connected the call ends with a clear error", async () => {
  assert.deepEqual(await call({ timeoutMs: 500 }), { content: NO_DESKTOP_TEXT, isError: true });
  const id = await announced();
  assert.equal((await post(`${id}/claim`, { desktopClientId: windowA })).status, 404);
});

test("stopping the turn tells the desktop app to stop the running call", async () => {
  const turn = new AbortController();
  const pending = call({ signal: turn.signal });
  const id = await announced();
  assert.equal((await post(`${id}/claim`, { desktopClientId: windowA })).status, 200);
  turn.abort();
  assert.equal(await pending, "cancelled");
  assert.equal(await announced(true), id);
});

test("list collects every open desktop app's id and Mac name, and machine pins a call to one of them", async () => {
  const listing = call({ args: { list: true } });
  const id = await announced();
  assert.deepEqual(await (await post(`${id}/claim`, { desktopClientId: windowA, name: "Laptop" })).json(), {
    list: true,
  });
  assert.equal((await post(`${id}/claim`, { desktopClientId: windowB, name: "Mac Studio" })).status, 200);
  assert.equal((await post(`${id}/result`, { desktopClientId: windowA, result: { content: "x" } })).status, 404);
  assert.deepEqual(JSON.parse(((await listing) as { content: string }).content), {
    machines: [
      { id: windowA, name: "Laptop" },
      { id: windowB, name: "Mac Studio" },
    ],
  });
  assert.equal((await post(`${id}/claim`, { desktopClientId: windowA, name: "Laptop" })).status, 404);

  const pinned = call({ clientId: windowA, args: { code: "1", machine: windowB } });
  const pinnedId = await announced();
  assert.equal((await post(`${pinnedId}/claim`, { desktopClientId: windowA })).status, 404);
  const claim = await post(`${pinnedId}/claim`, { desktopClientId: windowB });
  assert.deepEqual(((await claim.json()) as { args: unknown }).args, { code: "1" });
  await post(`${pinnedId}/result`, { desktopClientId: windowB, result: { content: "studio" } });
  assert.deepEqual(await pinned, { content: "studio" });

  const unnamed = call({ clientId: windowA, args: { code: "1", machine: "" } });
  const unnamedId = await announced();
  assert.equal((await post(`${unnamedId}/claim`, { desktopClientId: windowB })).status, 404, "stays on its own Mac");
  await post(`${unnamedId}/claim`, { desktopClientId: windowA });
  await post(`${unnamedId}/result`, { desktopClientId: windowA, result: { content: "laptop" } });
  assert.deepEqual(await unnamed, { content: "laptop" });
});

test("a turn knows its own Mac's name and the names its list returned", async () => {
  const turn = { actorId: "alice", threadRef: "web:alice:t1", sessionId: "s1", runId: randomUUID() };
  const desk = desktopCallFor(relay, { ...turn, clientId: windowA, clientName: "Laptop" })!;
  const listing = desk({ list: true }, 20_000);
  const id = await announced();
  await post(`${id}/claim`, { desktopClientId: windowB, name: "Mac Studio" });
  await listing;
  assert.deepEqual([windowA, windowB, randomUUID()].map(desk.machineName!), ["Laptop", "Mac Studio", undefined]);
});

test("a call pinned to a machine that is gone fails without running elsewhere, as does an empty list", async () => {
  const gone = call({ timeoutMs: 1_000, args: { code: "1", machine: randomUUID() } });
  const id = await announced();
  assert.equal((await post(`${id}/claim`, { desktopClientId: windowA })).status, 404);
  assert.deepEqual(await gone, { content: NO_DESKTOP_TEXT, isError: true });
  assert.deepEqual(await call({ args: { list: true } }), { content: NO_DESKTOP_TEXT, isError: true });
  await announced();
  assert.deepEqual(await call({ args: {} }), { content: DESKTOP_CODE_REQUIRED_TEXT, isError: true });
});

test("Download for Mac follows the desktop update feed to its current release and installer", async () => {
  const zip = "https://github.com/yc-software/qm/releases/download/desktop-v0.1.7/QM-mac-arm64.zip";
  const feed =
    (body: unknown, status = 200) =>
    async () =>
      new Response(JSON.stringify(body), { status });
  const current = { currentRelease: "0.1.7", releases: [{ version: "0.1.7", updateTo: { url: zip } }] };
  assert.deepEqual(await currentDesktopDownload(feed(current)), { download: zip });
  const installer = "https://github.com/yc-software/qm/releases/download/desktop-v0.1.7/Install-QM.dmg";
  const sha256 = "a".repeat(64);
  assert.deepEqual(await currentDesktopDownload(feed({ ...current, installer: { url: installer, sha256 } })), {
    download: zip,
    installer: { url: installer, sha256 },
  });
  for (const other of [{ url: "https://example.com/Install-QM.dmg", sha256 }, { url: installer }])
    assert.deepEqual(await currentDesktopDownload(feed({ ...current, installer: other })), { download: zip });
  await assert.rejects(currentDesktopDownload(feed(current, 404)), /HTTP 404/);
  await assert.rejects(
    currentDesktopDownload(
      feed({ ...current, releases: [{ version: "0.1.7", updateTo: { url: "https://example.com/x.zip" } }] }),
    ),
    /no download for 0.1.7/,
  );
  const response = await fetch(`${base}/api/desktop/download`, { redirect: "manual" });
  assert.equal(response.status, 302);
  assert.ok(response.headers.get("location")?.startsWith("https://github.com/yc-software/qm/releases"));
});
