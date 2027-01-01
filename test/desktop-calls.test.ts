import "./support/auto-fake-sprites.ts";
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, randomUUID } from "node:crypto";
import { exportJWK, SignJWT } from "jose";
import type { AddressInfo } from "node:net";
import { createServer } from "../src/api/server.ts";
import type { SessionStateEvent } from "../src/runs/session-state-bus.ts";
import {
  DESKTOP_CODE_REQUIRED_TEXT,
  desktopCallFor,
  desktopInstallationIdOf,
  NO_MAC_ANSWER_TEXT,
} from "../src/surfaces/desktop-calls.ts";
import { uiStateId, UI_STATE_MAX_BYTES } from "../src/surfaces/ui-state.ts";
import { personKey } from "../src/directory/person.ts";
import { currentInstaller, installerBytes } from "../src/api/routes/desktop-download.ts";
import { buildApp, stopAtEnd } from "./support/build-app.ts";
import { createMockAgent } from "./support/mock-agent.ts";
import { createAgentTools, type ToolContextRef } from "../src/agent/agent-tools.ts";
import { fullAutonomyKey } from "../src/auto-pilot/full-autonomy.ts";
import { runApprovedToolCall } from "../src/agent/turn-support.ts";
import type { Agent } from "../src/agent/agent.ts";
import { desktopComputerTool } from "../plugins/chassis/src/desktop-computer.ts";
import { call as callTool, textOut } from "./support/agent-tools-fixtures.ts";
import { browserSessionCookie, browserSessionDeps } from "./support/browser-session.ts";
import { testConfig } from "./support/test-config.ts";
import { signedHeaders } from "../plugins/chassis/src/core-client.ts";
import { typedOffDesktop } from "../src/surfaces/turn-flow.ts";
import { personalScope, type TurnResult } from "../src/types.ts";

const config = testConfig({
  signingSecret: "desktop-calls-signing-secret-0123456789",
  apiBaseUrl: "https://core.example.com",
});
const mock = createMockAgent();
const callsAfter = new Map<string, object[]>();
const agent: Agent = {
  ...mock,
  async runTurn(input) {
    const approved = input.approvedToolCalls ?? [];
    if (!approved.length && !input.input.startsWith("!desktop ")) return mock.runTurn(input);
    const ref: ToolContextRef = {
      current: input.tools,
      pendingApprovals: [],
      toolApprovalGate: input.toolApprovalGate!,
      refreshApprovals: input.refreshApprovals,
    };
    const tools = createAgentTools(ref, { clientTools: [desktopComputerTool] });
    const desktop = tools.find((t) => t.name === "desktop");
    const replies = [];
    for (const call of approved) replies.push((await runApprovedToolCall(call, ref, tools as never, {})).text);
    const calls = approved.length
      ? (callsAfter.get(input.session.id) ?? [])
      : (JSON.parse(input.input.slice(9)) as object[]);
    for (const [i, args] of calls.entries()) {
      if (ref.pendingApprovals!.length) break;
      replies.push(textOut(await callTool(desktop, args)));
      if (ref.pendingApprovals!.length) callsAfter.set(input.session.id, calls.slice(i + 1));
    }
    const reply = replies.join("\n");
    return {
      ...(await mock.runTurn({ ...input, approvedToolCalls: [], input: "done" })),
      reply,
      pendingApprovals: ref.pendingApprovals!,
    };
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
const relay = { publicWebUrl: base, bus: built.sessionStateBus, uiState: built.uiState, signals: built.signals };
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

test("with no desktop app connected the call offers a link to the installer download", async (t) => {
  const result = await call({ timeoutMs: 500 });
  const link = typeof result === "object" && result.isError ? result.content.split("](")[1]?.split(")")[0] : undefined;
  assert.equal(link, `${base}/api/desktop/download`);
  const original = globalThis.fetch;
  t.mock.method(console, "error", () => {});
  t.mock.method(globalThis, "fetch", (input: string | URL | Request, init?: RequestInit) =>
    String(input).endsWith("/RELEASES.json") ? Promise.resolve(new Response("{}")) : original(input, init),
  );
  const response = await fetch(String(link));
  assert.equal(response.status, 503);
  assert.match(await response.text(), /installer couldn't be downloaded/);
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
  assert.deepEqual(await gone, { content: NO_MAC_ANSWER_TEXT, isError: true });
  const empty = await call({ args: { list: true } });
  assert.ok(typeof empty === "object" && empty.isError && empty.content.includes(`${base}/api/desktop/download`));
  await announced();
  assert.deepEqual(await call({ args: {} }), { content: DESKTOP_CODE_REQUIRED_TEXT, isError: true });
});

type Proof = (route: string, origin?: string, issued?: number) => Promise<string>;
type App = { name: string; desktopClientId: string; proof?: Proof };
const claimRoute = (id: string) => `/api/desktop/calls/${id}/claim`;
const claimOf = async (app: App, id: string) => ({
  desktopClientId: app.desktopClientId,
  name: app.name,
  ...(app.proof ? { desktopInstallationProof: await app.proof(claimRoute(id)) } : {}),
});
async function keyedApp(name: string, desktopClientId: string) {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const jwk = await exportJWK(publicKey);
  const proof: Proof = (route, origin = browserSessionDeps.portalUrl, issued = Date.now() / 1000) =>
    new SignJWT({ htm: "POST", htu: origin + route })
      .setProtectedHeader({ alg: "EdDSA", typ: "dpop+jwt", jwk })
      .setIssuedAt(Math.floor(issued))
      .setJti(randomUUID())
      .sign(privateKey);
  const id = (await desktopInstallationIdOf(await proof("/id"), { ...built, ...browserSessionDeps }, "/id"))!;
  return { name, desktopClientId, proof, id };
}

test("Always on one Mac holds from Slack and any chat, runs only on that Mac, and lasts until revoked", async () => {
  const [laptop, studio] = [await keyedApp("Laptop", windowA), await keyedApp("Studio", windowB)];
  const [macX, macY] = [laptop.id, studio.id];
  const noKey = { name: "Old app", desktopClientId: windowA };
  const forged = (name: string, proof: Proof) => ({ ...laptop, name, proof });
  const stale = [
    forged("another call's proof", () => laptop.proof(claimRoute("another-call"))),
    forged("another instance's proof", (route) => laptop.proof(route, "https://elsewhere.test")),
    forged("an old proof", (route) => laptop.proof(route, undefined, Date.now() / 1000 - 3600)),
  ];
  const runs = async (refused: App[], winner: App) => {
    const id = await announced();
    for (const app of refused) assert.equal((await post(`${id}/claim`, await claimOf(app, id))).status, 404, app.name);
    assert.equal((await post(`${id}/claim`, await claimOf(winner, id))).status, 200);
    await post(`${id}/result`, { desktopClientId: winner.desktopClientId, result: { content: "pushed" } });
  };
  const text = (calls: object[]) =>
    `!desktop ${JSON.stringify(calls.map((args) => ({ code: "1", unsandboxed: true, purpose: "Run it?", ...args })))}`;
  const slackBody = (calls: object[], more: object, actor: string, thread: string) => ({
    surface: "slack",
    idempotencyKey: randomUUID(),
    actor: { externalId: actor },
    origin: { kind: "human" as const },
    conversation: { kind: "dm", threadRef: `slack:${thread}` },
    text: text(calls),
    ...more,
  });
  const slack = (calls: object[], more: object = {}, actor = "alice", thread = randomUUID()) => {
    const body = slackBody(calls, more, actor, thread);
    return built.slackCore.submitTurn({ ...body, ...typedOffDesktop(body.origin) } as never);
  };
  const signedApi = async (calls: object[]) => {
    const body = JSON.stringify(slackBody(calls, {}, "alice", randomUUID()));
    const headers = signedHeaders(config.signingSecret, "POST", "/v1/turns", body);
    return (await (await fetch(`${base}/v1/turns`, { method: "POST", headers, body })).json()) as TurnResult;
  };
  const offer = async (turn: Promise<TurnResult>) => {
    const card = (await turn).pendingApprovals?.[0];
    return [card?.grantCovers, card?.grantModes?.always ?? true];
  };
  const anyMac = ["Unsandboxed commands on your Mac", false];
  assert.deepEqual(await offer(slack([{}])), anyMac, "with no known Mac a card offers once or this session");

  const listing = call({ args: { list: true } });
  const listId = await announced();
  for (const app of [noKey, laptop]) await post(`${listId}/claim`, await claimOf(app, listId));
  assert.deepEqual(
    JSON.parse(((await listing) as { content: string }).content).machines,
    [
      { id: windowA, name: "Old app" },
      { id: macX, name: "Laptop" },
    ],
    "an app with a key is listed by its installation, one with none by its window",
  );
  assert.deepEqual(await offer(slack([{ machine: windowA }])), [undefined, false], "a window can be picked, once only");
  const thread = randomUUID();
  const card = (await slack([{}, { code: "2" }], {}, "alice", thread)).pendingApprovals![0]!;
  assert.deepEqual(
    [card.grantModes, card.grantCovers, card.grantCaution, card.call?.input.machine],
    [
      undefined,
      "Unsandboxed commands on Laptop",
      "These commands have full access to your files and the network.",
      macX,
    ],
    "a Slack turn is offered Always on the person's one known Mac, with its caution",
  );
  assert.deepEqual(await offer(signedApi([{}])), anyMac, "a signed API turn is nobody's typed message: no Mac");
  const approval = { requestId: card.requestId, approved: true, scope: "always" };
  const resumed = slack([{}, { code: "2" }], { approval }, "alice", thread);
  await runs([noKey, ...stale], laptop);
  await runs([], laptop);
  assert.deepEqual([(await resumed).pendingApprovals, (await resumed).reply], [undefined, "pushed\npushed"]);
  const settled = async (response: Promise<Response>) => {
    const { runId } = (await (await response).json()) as { runId: string };
    for (;;) {
      const run = await built.runs.get(runId);
      if (run?.result) return run.result;
      await new Promise((r) => setTimeout(r, 25));
    }
  };
  const typed = async (chat: string, mac: typeof laptop, proof?: string, calls: object[] = [{}]) =>
    settled(
      api("turn", {
        threadRef: `web:alice:${chat}`,
        text: text(calls),
        desktopClientId: mac.desktopClientId,
        desktopName: mac.name,
        desktopInstallationProof: proof ?? (await mac.proof("/api/turn")),
      }),
    );
  const unproven = await typed("d", laptop, "", [{}, { code: "2" }]);
  assert.deepEqual(await offer(Promise.resolve(unproven)), anyMac, "an app with no proof names no Mac, so it asks");
  const unprovenId = unproven.pendingApprovals![0]!.requestId;
  const later = settled(api(`approvals/${unprovenId}`, { approved: true, scope: "once" }));
  await runs([], laptop);
  assert.deepEqual(await offer(later), anyMac, "and its later calls still do, after the approval drops its window");
  const fresh = slack([{ code: "3" }]);
  await runs([studio], laptop);
  assert.equal((await fresh).reply, "pushed", "a new Slack conversation runs on the granted Mac without a card");
  assert.deepEqual(
    await offer(slack([{}])),
    anyMac,
    "a second Mac that answered, though refused, is known: none is picked",
  );

  const used = await laptop.proof("/api/turn");
  const inApp = typed("a", laptop, used);
  await runs([{ ...laptop, desktopClientId: windowB }], laptop);
  assert.equal((await inApp).reply, "pushed", "a chat typed in the desktop app runs in the window that asked");
  assert.deepEqual(await offer(typed("b", laptop, used)), anyMac, "a used proof names no Mac, so it asks");
  const asked = typed("c", studio);
  assert.deepEqual(await offer(asked), ["Unsandboxed commands on Studio", true], "another Mac, its own");
  const { requestId } = (await asked).pendingApprovals![0]!;
  const once = settled(api(`approvals/${requestId}`, { approved: true, scope: "once" }));
  await runs([laptop], studio);
  assert.equal((await once).reply, "pushed", "approved once in the desktop app, it runs on the Mac that asked");
  const old = (await typed("e", laptop, "")).pendingApprovals![0]!.requestId;
  const oldRun = settled(api(`approvals/${old}`, { approved: true, scope: "once" }));
  await runs([studio], noKey);
  assert.equal(
    (await oldRun).reply,
    "pushed",
    "a Mac that proves a key cannot answer for another window that proved none",
  );

  assert.deepEqual(await offer(slack([{ machine: macY }])), ["Unsandboxed commands on Studio", true]);
  const bobs = await keyedApp("Bob's Mac", randomUUID());
  const hello = {
    threadRef: "web:bob:a",
    text: "hello",
    desktopClientId: bobs.desktopClientId,
    desktopName: bobs.name,
  };
  await settled(api("turn", { ...hello, desktopInstallationProof: await bobs.proof("/api/turn") }, "bob"));
  const bobsOffer = ["Unsandboxed commands on Bob's Mac", true];
  assert.deepEqual(await offer(slack([{}], {}, "bob")), bobsOffer, "a Mac is known once a turn typed on it proves it");
  for (const [machine, who] of [
    [macX, "bob"],
    ["constructor", "alice"],
  ] as const)
    assert.deepEqual(await offer(slack([{ machine }], {}, who)), [undefined, false], "an unknown Mac asks once only");
  const named = slack([{ machine: macX }]);
  await runs([studio], laptop);
  assert.equal((await named).reply, "pushed", "naming the granted Mac runs there without a card");
  await built.approvalGrants.deleteMany((await built.approvalGrants.entries()).map(([grant]) => grant));
  assert.deepEqual(await offer(slack([{ machine: macX }])), ["Unsandboxed commands on Laptop", true], "revoked asks");

  const autonomy = (value: boolean) => built.uiState.put(fullAutonomyKey("alice"), { value, updatedAt: Date.now() });
  await built.featureFlags.setEnabled("auto_pilot", personalScope("alice"), true, "alice");
  await autonomy(true);
  const working = slack([{ machine: macX }, { machine: macX }, { machine: macX }]);
  await runs([studio], laptop);
  const second = await announced();
  await autonomy(false);
  await post(`${second}/claim`, await claimOf(laptop, second));
  await post(`${second}/result`, { desktopClientId: windowA, result: { content: "pushed" } });
  const stopped = await working;
  assert.match(stopped.reply!, /^pushed\npushed\n\[blocked: needs human approval\]/);
  assert.equal(stopped.pendingApprovals?.length, 1, "turning it off mid-turn makes the next call ask");
});

test("known Macs stay within the ui-state row bound: the earliest is forgotten and logged", async (t) => {
  const warned = t.mock.method(console, "warn", () => {});
  await built.uiState.put(uiStateId(personKey("alice"), "desktop-installations:known"), {
    value: [{ id: "earliest", name: "x".repeat(UI_STATE_MAX_BYTES) }],
    updatedAt: Date.now(),
  });
  const newest = await keyedApp("Newest", randomUUID());
  const listing = call({ args: { list: true } });
  const listId = await announced();
  await post(`${listId}/claim`, await claimOf(newest, listId));
  await listing;
  const turn = { actorId: "alice", threadRef: "web:alice:t1", sessionId: "s1", runId: randomUUID() };
  const mac = async (id?: string, typedOn?: { desktopApp: false }) =>
    (await desktopCallFor(relay, { ...turn, ...(typedOn ? { typedOn } : {}) })!.installation!(id))?.id;
  assert.deepEqual([await mac("earliest"), await mac(newest.id)], [undefined, newest.id]);
  const implied = [await mac(), await mac(undefined, { desktopApp: false })];
  assert.deepEqual(implied, [undefined, newest.id], "only a message typed on another surface means the one known Mac");
  assert.ok(warned.mock.calls.some((c) => String(c.arguments[1]).includes('"forgotten":["earliest"]')));
});

test("Download for Mac follows the desktop update feed to its installer", async () => {
  const feed =
    (body: unknown, status = 200) =>
    async () =>
      new Response(JSON.stringify(body), { status });
  const installer = "https://github.com/yc-software/qm/releases/download/desktop-v0.1.7/Install-QM.dmg";
  const sha256 = "a".repeat(64);
  assert.deepEqual(await currentInstaller(feed({ installer: { url: installer, sha256, size: 9 } })), {
    url: installer,
    sha256,
    size: 9,
  });
  for (const [other, reason] of [
    [undefined, /names no installer/],
    [{ url: "https://example.com/Install-QM.dmg", sha256, size: 9 }, /invalid installer url/],
    [{ url: installer, size: 9 }, /no sha256/],
    [{ url: installer, sha256 }, /invalid size undefined/],
  ] as const)
    await assert.rejects(currentInstaller(feed({ installer: other })), reason);
  await assert.rejects(currentInstaller(feed({}, 404)), /HTTP 404/);
});

test("every download serves the verified installer or a 503", async (t) => {
  const installer = "https://github.com/yc-software/qm/releases/download/desktop-v0.1.8/Install-QM.dmg";
  const bytes = Buffer.from("Install QM 0.1.8");
  const good = { url: installer, sha256: createHash("sha256").update(bytes).digest("hex"), size: bytes.length };
  const original = globalThis.fetch;
  const logged = t.mock.method(console, "error", () => {});
  let feedStatus = 200;
  let entry: unknown;
  let installerStatus = 404;
  t.mock.method(globalThis, "fetch", async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith("/RELEASES.json"))
      return new Response(JSON.stringify({ installer: entry }), { status: feedStatus });
    if (url === installer)
      return new Response(installerStatus === 200 ? bytes : "missing", { status: installerStatus });
    return original(input, init);
  });
  const outcome = async (path: string) => {
    const response = await fetch(`${base}${path}`, { redirect: "manual" });
    const body = await response.text();
    if (response.status === 200) return body;
    assert.equal(response.status, 503);
    assert.match(body, /installer couldn't be downloaded/);
    assert.equal(response.headers.get("retry-after"), "60");
    return 503;
  };
  const both = async () => [await outcome("/api/desktop/download?company=42"), await outcome("/api/desktop/download")];
  for (const [broken, reason] of [
    [undefined, "names no installer"],
    [{ ...good, sha256: undefined }, "no sha256"],
    [good, "HTTP 404"],
  ] as const) {
    entry = broken;
    logged.mock.resetCalls();
    assert.deepEqual(await both(), [503, 503]);
    assert.ok(logged.mock.calls.some((c) => c.arguments.map(String).join(" ").includes(reason)));
  }
  feedStatus = 500;
  logged.mock.resetCalls();
  assert.deepEqual(await both(), [503, 503]);
  assert.ok(logged.mock.calls.some((c) => c.arguments.map(String).join(" ").includes("HTTP 500")));
  feedStatus = 200;
  installerStatus = 200;
  assert.deepEqual(await both(), ["Install QM 0.1.8", "Install QM 0.1.8"]);
});

test("an installer stream past its feed size is refused without reading it all", async () => {
  const url = "https://github.com/yc-software/qm/releases/download/desktop-v0.1.7/Install-QM.dmg";
  const bytes = Buffer.from("installer");
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const once = async () => new Response(new Blob([bytes]).stream());
  assert.deepEqual(await installerBytes({ url, sha256, size: bytes.length }, once), bytes);
  await assert.rejects(installerBytes({ url, sha256: "c".repeat(64), size: 4 }, once), /larger than expected/);
  const chunk = new Uint8Array(1024 * 1024);
  let pulled = 0;
  const endless = async () =>
    new Response(
      new ReadableStream({
        pull(controller) {
          pulled++;
          controller.enqueue(chunk);
        },
      }),
    );
  await assert.rejects(
    installerBytes({ url, sha256: "b".repeat(64), size: 3 * chunk.length }, endless),
    /larger than expected/,
  );
  assert.ok(pulled <= 5);
});

test("a stalled installer download gives up within the retry window", async (t) => {
  const url = "https://github.com/yc-software/qm/releases/download/desktop-v0.1.9/Install-QM.dmg";
  const bytes = Buffer.from("installer 0.1.9");
  const exact = { url, sha256: createHash("sha256").update(bytes).digest("hex"), size: bytes.length };
  const deadlines: AbortController[] = [];
  const timeout = t.mock.method(AbortSignal, "timeout", () => {
    const deadline = new AbortController();
    deadlines.push(deadline);
    return deadline.signal;
  });
  const trickle = async (_url: string | URL | Request, init?: RequestInit) =>
    new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(bytes.subarray(0, 1));
          init?.signal?.addEventListener("abort", () => controller.error(init.signal!.reason));
        },
      }),
    );
  const stalled = installerBytes(exact, trickle);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(
    timeout.mock.calls.map((c) => c.arguments[0]),
    [60_000],
  );
  deadlines[0]!.abort(new DOMException("stalled", "TimeoutError"));
  await assert.rejects(stalled, /stalled/);
});
