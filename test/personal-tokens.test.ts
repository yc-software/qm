import "./support/auto-fake-sprites.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createMockAgent } from "./support/mock-agent.ts";
import { answersPersonInChat, mayDriveDesktop, sessionTurnOrigin } from "../src/core/turn-origin.ts";
import { API_ALIASES } from "../src/api/browser-session.ts";
import { startQm } from "../src/start.ts";
import { freePort } from "../scripts/dev/lib/proc.ts";
import { browserSessionCookie, browserSessionDeps } from "./support/browser-session.ts";
import { testConfig } from "./support/test-config.ts";

const cli = promisify(execFile);

test("a personal token starts, reads and continues its owner's web sessions, and nothing else", async (t) => {
  const [port, publicPort] = await Promise.all([freePort(), freePort()]);
  const url = `http://127.0.0.1:${publicPort}`;
  const secrets = { signingSecret: "s".repeat(40), portalIdentitySecret: "i".repeat(40) };
  Object.assign(process.env, {
    PUBLIC_WEB_URL: url,
    PORTAL_SESSION_SECRET: browserSessionDeps.portalSession.secret,
    CORE_SIGNING_SECRET: secrets.signingSecret,
    PORTAL_IDENTITY_SECRET: secrets.portalIdentitySecret,
  });
  const qm = await startQm(
    testConfig({ port, publicPort, publicWebUrl: url, anthropicApiKey: "test-key", ...secrets }),
    { agent: createMockAgent(), env: process.env },
  );
  t.after(() => qm.stop());
  const signedIn = (user: string, method: string, path: string, body?: object) =>
    fetch(url + path, {
      method,
      headers: { cookie: browserSessionCookie(user), origin: url, "content-type": "application/json" },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
  const issue = async (expiresAt: number, user = "alice") =>
    signedIn(user, "POST", "/api/personal-tokens", {
      name: "Laptop",
      expiresAt: new Date(expiresAt).toISOString(),
    });
  assert.equal((await issue(Date.now() - 1)).status, 400);
  const { id, token } = (await (await issue(Date.now() + 86_400_000)).json()) as { id: string; token: string };
  const call = async (method: string, path: string, body?: object, bearer = token) =>
    (
      await fetch(url + path, {
        method,
        headers: { authorization: `Bearer ${bearer}`, "content-type": "application/json" },
        ...(body ? { body: JSON.stringify(body) } : {}),
      })
    ).status;

  const chat = (...args: string[]) =>
    cli(process.execPath, ["cli/bin/qm.ts", "chat", ...args], {
      env: { ...process.env, QM_URL: url, QM_TOKEN: token },
    });
  const first = await chat("Hello");
  assert.match(first.stdout, /Hello/);
  const session = /session (\S+)/.exec(first.stderr)![1]!;
  assert.match((await chat("Again", "--session", session)).stdout, /Again/);
  const seen = await (await signedIn("alice", "GET", `/api/sessions/${session}`)).text();
  assert.ok(seen.includes("Hello") && seen.includes("Again"));

  const allowed = [
    "GET /api/sessions",
    "GET /api/sessions/:id",
    "GET /api/sessions/:id/items/:seq",
    "POST /api/sessions",
    "GET /api/runs/:id",
    "GET /api/runs/:id/events",
    "POST /api/turn",
  ];
  for (const route of API_ALIASES.keys()) {
    if (allowed.includes(route)) continue;
    const [method, path] = route.split(" ") as [string, string];
    const status = await call(method, path.replaceAll(":", ""), method === "GET" ? undefined : {});
    assert.ok(status === 403 || status === 401, `${route} answered ${status}`);
  }
  assert.equal(await call("GET", "/api/sessions?principalId=bob"), 403);
  const { threadRef } = (JSON.parse(seen) as { session: { threadRef: string } }).session;
  for (const extra of [
    { threadRef: "slack:C1:1.2" },
    { threadRef: undefined },
    { approval: { requestId: "any", approved: true } },
    { declinePendingApprovals: true },
    { midTurn: "steer" },
    { clientTools: [] },
  ])
    assert.equal(await call("POST", "/api/turn", { text: "Hi", threadRef, ...extra }), 403, JSON.stringify(extra));

  const admin = ((await (await issue(Date.now() + 86_400_000, "admin-alice")).json()) as { token: string }).token;
  assert.equal(await call("GET", "/api/sessions", undefined, admin), 200);
  assert.equal(await call("POST", "/api/sessions", {}, admin), 403);
  assert.equal(await call("POST", "/api/turn", { text: "Hi", threadRef: "web:admin-alice:a" }, admin), 403);
  assert.equal(await call("GET", `/api/sessions/${session}`, undefined, admin), 404);

  assert.equal(await call("GET", "/api/sessions", undefined, "qm_pat_forged.token"), 401);
  const viaToken = { kind: "human", viaToken: true } as const;
  assert.equal(mayDriveDesktop({ origin: sessionTurnOrigin(viaToken, "") }), false);
  assert.equal(answersPersonInChat({ origin: viaToken, surface: "web" }, "dm"), false);

  assert.equal((await signedIn("bob", "DELETE", `/api/personal-tokens/${id}`)).status, 404);
  assert.equal((await signedIn("alice", "DELETE", `/api/personal-tokens/${id}`)).status, 200);
  assert.equal(await call("GET", "/api/sessions"), 401);
});
