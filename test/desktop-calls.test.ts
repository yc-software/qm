import "./support/auto-fake-sprites.ts";
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { createServer } from "../src/api/server.ts";
import type { SessionStateEvent } from "../src/runs/session-state-bus.ts";
import {
  DESKTOP_CODE_REQUIRED_TEXT,
  desktopCallFor,
  desktopInstallationIdOf,
  NO_DESKTOP_TEXT,
} from "../src/surfaces/desktop-calls.ts";
import { currentDesktopDownload } from "../src/api/routes/desktop-download.ts";
import { buildApp, stopAtEnd } from "./support/build-app.ts";
import { createMockAgent } from "./support/mock-agent.ts";
import { createAgentTools, type ToolContextRef } from "../src/agent/agent-tools.ts";
import type { Agent } from "../src/agent/agent.ts";
import { desktopComputerTool } from "../plugins/chassis/src/desktop-computer.ts";
import { call as callTool, textOut } from "./support/agent-tools-fixtures.ts";
import { browserSessionCookie, browserSessionDeps } from "./support/browser-session.ts";
import { testConfig } from "./support/test-config.ts";

const config = testConfig({ signingSecret: "desktop-calls-signing-secret-0123456789" });
const mock = createMockAgent();
const agent: Agent = {
  ...mock,
  async runTurn(input) {
    if (!input.input.startsWith("!desktop ")) return mock.runTurn(input);
    const ref: ToolContextRef = {
      current: input.tools,
      pendingApprovals: [],
      toolApprovalGate: input.toolApprovalGate!,
    };
    const desktop = createAgentTools(ref, { clientTools: [desktopComputerTool] }).find((t) => t.name === "desktop");
    const replies = [];
    for (const args of JSON.parse(input.input.slice(9)) as object[])
      if (!ref.pendingApprovals!.length) replies.push(textOut(await callTool(desktop, args)));
    const reply = replies.join("\n");
    return { ...(await mock.runTurn({ ...input, input: "done" })), reply, pendingApprovals: ref.pendingApprovals! };
  },
};
const built = stopAtEnd(buildApp(config, { agent }));
built.runtime.start();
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

const api = (path: string, body: unknown, user = "alice") =>
  fetch(`${base}/api/${path}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      origin: browserSessionDeps.portalUrl,
      cookie: browserSessionCookie(user),
    },
    body: JSON.stringify(body),
  });
const post = (path: string, body: unknown, user = "alice") => api(`desktop/calls/${path}`, body, user);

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

test("a call pinned to a machine that is gone fails without running elsewhere, as does an empty list", async () => {
  const gone = call({ timeoutMs: 1_000, args: { code: "1", machine: randomUUID() } });
  const id = await announced();
  assert.equal((await post(`${id}/claim`, { desktopClientId: windowA })).status, 404);
  assert.deepEqual(await gone, { content: NO_DESKTOP_TEXT, isError: true });
  assert.deepEqual(await call({ args: { list: true } }), { content: NO_DESKTOP_TEXT, isError: true });
  await announced();
  assert.deepEqual(await call({ args: {} }), { content: DESKTOP_CODE_REQUIRED_TEXT, isError: true });
});

test("Always on one Mac runs its unsandboxed calls in any chat, only in the window that asked, until revoked", async () => {
  const [keyX, keyY] = [randomBytes(32).toString("base64url"), randomBytes(32).toString("base64url")];
  const [macX, macY] = [desktopInstallationIdOf(keyX)!, desktopInstallationIdOf(keyY)!];
  const listing = call({ args: { list: true } });
  const listId = await announced();
  assert.equal((await post(`${listId}/claim`, { desktopClientId: windowA, name: "Old app" })).status, 404);
  await post(`${listId}/claim`, { desktopClientId: windowA, desktopInstallationKey: keyX, name: "Laptop" });
  await post(`${listId}/claim`, { desktopClientId: windowB, desktopInstallationKey: keyY, name: "Studio" });
  assert.deepEqual(JSON.parse(((await listing) as { content: string }).content).machines, [
    { id: macX, name: "Laptop" },
    { id: macY, name: "Studio" },
  ]);
  const runs = async (claims: object[], winner: object) => {
    const id = await announced();
    for (const claim of claims) assert.equal((await post(`${id}/claim`, claim)).status, 404, JSON.stringify(claim));
    assert.equal((await post(`${id}/claim`, winner)).status, 200);
    await post(`${id}/result`, { ...winner, result: { content: "pushed" } });
  };
  const pinned = call({ clientId: windowA, args: { code: "1", machine: macY } });
  await runs([{ desktopClientId: windowA, desktopInstallationKey: keyX }], {
    desktopClientId: windowB,
    desktopInstallationKey: keyY,
  });
  assert.deepEqual(await pinned, { content: "pushed" }, "a named Mac runs in any of its windows");

  const settled = async (response: Promise<Response>) => {
    const { runId } = (await (await response).json()) as { runId: string };
    for (;;) {
      const run = await built.runs.get(runId);
      if (run?.result) return run.result;
      await new Promise((r) => setTimeout(r, 25));
    }
  };
  const send = (chat: string, calls: object[], window = windowA, key = keyX, name = "Laptop") =>
    api("turn", {
      threadRef: `web:alice:${chat}`,
      text: `!desktop ${JSON.stringify(calls.map((args) => ({ code: "1", unsandboxed: true, ...args })))}`,
      desktopClientId: window,
      desktopName: name,
      ...(key ? { desktopInstallationKey: key } : {}),
    });
  const card = (await settled(send("a", [{}, { code: "2" }]))).pendingApprovals![0]!;
  assert.deepEqual([card.grantModes, card.grantCovers], [undefined, "Unsandboxed commands on Laptop"]);
  const resumed = settled(api(`approvals/${card.requestId}`, { approved: true, scope: "always" }));
  await runs([{ desktopClientId: windowA, desktopInstallationKey: keyY }], {
    desktopClientId: windowB,
    desktopInstallationKey: keyX,
  });
  await runs([], { desktopClientId: windowA, desktopInstallationKey: keyX });
  assert.deepEqual([(await resumed).pendingApprovals, (await resumed).reply], [undefined, "pushed\npushed"]);

  const fresh = settled(send("b", [{ code: "2" }]));
  const elsewhere = [{ desktopClientId: windowB, desktopInstallationKey: keyX }, { desktopClientId: windowA }];
  await runs(elsewhere, { desktopClientId: windowA, desktopInstallationKey: keyX });
  assert.equal((await fresh).reply, "pushed", "a new chat typed on the granted Mac runs without a card");

  const asks = async (...args: Parameters<typeof send>) => {
    const card = (await settled(send(...args))).pendingApprovals?.[0];
    return [card?.grantCovers, card?.grantModes?.always ?? true];
  };
  const studio = ["Unsandboxed commands on Studio", true];
  assert.deepEqual(await asks("c1", [{}], windowB, keyY, "Studio"), studio, "another Mac offers its own Always");
  assert.deepEqual(await asks("c2", [{ machine: macY }]), ["Unsandboxed commands on your Mac", false], "only its own");
  assert.deepEqual(await asks("d", [{}], windowA, ""), ["Unsandboxed commands on your Mac", false]);
  await built.approvalGrants.deleteMany((await built.approvalGrants.entries()).map(([grant]) => grant));
  assert.deepEqual(await asks("e", [{}]), ["Unsandboxed commands on Laptop", true], "revoked asks again");
});

test("Download for Mac follows the desktop update feed to its current release", async () => {
  const zip = "https://github.com/yc-software/qm/releases/download/desktop-v0.1.7/QM-mac-arm64.zip";
  const feed =
    (body: unknown, status = 200) =>
    async () =>
      new Response(JSON.stringify(body), { status });
  const current = { currentRelease: "0.1.7", releases: [{ version: "0.1.7", updateTo: { url: zip } }] };
  assert.equal(await currentDesktopDownload(feed(current)), zip);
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
