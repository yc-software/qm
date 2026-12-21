import "./support/auto-fake-sprites.ts";
import { selectDefaultSandbox } from "./support/default-sandbox.ts";

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { z } from "zod";
import { createInsecureTestServer } from "../src/api/server.ts";
import { type Core } from "../src/wiring.ts";
import { buildApp, testCore } from "./support/build-app.ts";
import { testConfig } from "./support/test-config.ts";
import { configureCommandRules } from "./support/command-rules.ts";
import { personalScope } from "../src/types.ts";
import { mintPortalIdentity, PORTAL_IDENTITY_HEADER } from "../src/auth/portal-identity.ts";

const ADMIN = { "content-type": "application/json", "x-admin-actor": "admin-alice@default-org" };

function start(options: Partial<Core> = {}): { base: string; built: Core; close: () => Promise<void> } {
  const built = buildApp(testConfig({ dataDir: mkdtempSync(join(tmpdir(), "policy-route-")) }));
  const server = createInsecureTestServer(built.app, { ...testCore(built), ...options });
  server.listen(0);
  const base = `http://localhost:${(server.address() as AddressInfo).port}`;
  return { base, built, close: () => new Promise<void>((r) => server.close(() => r())) };
}

const putPolicy = (base: string, b: unknown) =>
  fetch(`${base}/v1/admin/scopes/org:default-org/command-policy`, {
    method: "PUT",
    headers: ADMIN,
    body: JSON.stringify(b),
  });

const postTurn = (base: string, b: unknown) =>
  fetch(`${base}/v1/turns`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(b),
  });

test("a pending approval survives a surface restart: GET /v1/approvals/:id returns a replayable request", async () => {
  const srv = start();
  try {
    await configureCommandRules(srv.built.config);
    await selectDefaultSandbox(srv.built, "U1", personalScope("U1"));
    const command = "git push --force origin main";
    const turn = {
      surface: "slack",
      actor: { externalId: "U1", displayName: "Alice" },
      conversation: { kind: "dm", threadRef: "dm:U1:t-approval-recovery" },
      text: `!run ${command}`,
    };
    const first = await postTurn(srv.base, { ...turn, idempotencyKey: "first-ask" });
    const firstBody = (await first.json()) as {
      status: string;
      pendingApprovals?: { requestId: string; command: string }[];
    };
    assert.equal(firstBody.status, "pending_approval");
    const raised = firstBody.pendingApprovals?.[0];
    const requestId = raised?.requestId;
    assert.ok(requestId);

    const pendingByThread = await fetch(
      `${srv.base}/v1/approvals/pending?threadRef=${encodeURIComponent(turn.conversation.threadRef)}`,
    );
    assert.equal(pendingByThread.status, 200);
    const pendingBody = (await pendingByThread.json()) as {
      pending?: { status?: string; pendingApprovals?: { requestId?: string }[] } | null;
    };
    assert.equal(pendingBody.pending?.status, "pending_approval");
    assert.deepEqual(pendingBody.pending?.pendingApprovals, [raised], "listed exactly as it was raised");

    const fetched = await fetch(`${srv.base}/v1/approvals/${requestId}`);
    assert.equal(fetched.status, 200);
    const record = (await fetched.json()) as {
      requestId: string;
      command: string;
      reason?: string;
      createdAt?: number;
      request?: {
        actor: { externalId: string };
        conversation: { threadRef: string };
        text: string;
        approval?: unknown;
        idempotencyKey?: unknown;
      };
    };
    const { request: _request, createdAt, ...view } = record;
    assert.deepEqual(view, raised, "fetched as the same view, plus when it was raised and the request to replay");
    assert.equal(typeof createdAt, "number");
    assert.equal(record.command, command);
    assert.ok(record.reason);
    assert.equal(record.request?.actor.externalId, "U1");
    assert.equal(record.request?.conversation.threadRef, "dm:U1:t-approval-recovery");
    assert.equal(record.request?.text, `!run ${command}`);
    assert.equal(record.request?.approval, undefined);
    assert.equal(record.request?.idempotencyKey, undefined, "replays as stored, without the first send's key");

    const approved = await postTurn(srv.base, { ...record.request, approval: { requestId, approved: true } });
    const approvedBody = (await approved.json()) as { status: string };
    assert.equal(approvedBody.status, "ok");

    const gone = await fetch(`${srv.base}/v1/approvals/${requestId}`);
    assert.equal(gone.status, 404);
    const pendingGone = await fetch(
      `${srv.base}/v1/approvals/pending?threadRef=${encodeURIComponent(turn.conversation.threadRef)}`,
    );
    assert.equal(((await pendingGone.json()) as { pending?: unknown }).pending, null);
  } finally {
    await srv.close();
  }
});

test("POST /v1/web/approvals/:id replays the stored request for the asker and for nobody else", async () => {
  const portalIdentitySecret = "portal-identity-secret".repeat(2);
  const srv = start({ portalIdentitySecret });
  try {
    await configureCommandRules(srv.built.config);
    await selectDefaultSandbox(srv.built, "U1", personalScope("U1"));
    const threadRef = "web:U1:t-web-approval";
    const asked = await postTurn(srv.base, {
      surface: "web",
      actor: { externalId: "U1", displayName: "Alice" },
      conversation: { kind: "dm", threadRef },
      text: "!run git push --force origin main",
      idempotencyKey: "first-ask",
    });
    const {
      pendingApprovals: [{ requestId }],
    } = z.object({ pendingApprovals: z.tuple([z.object({ requestId: z.string() })]) }).parse(await asked.json());
    const answer = async (person: string) =>
      fetch(`${srv.base}/v1/web/approvals/${requestId}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          [PORTAL_IDENTITY_HEADER]: await mintPortalIdentity(
            { p: person, exp: Date.now() + 60_000 },
            portalIdentitySecret,
          ),
        },
        body: JSON.stringify({ approved: true }),
      });
    assert.equal((await answer("U2")).status, 404);
    const answered = await answer("U1");
    assert.equal(answered.status, 202);
    const { runId } = z.object({ runId: z.string() }).parse(await answered.json());
    const replayed = (await srv.built.runs.get(runId))?.request;
    assert.deepEqual(replayed?.approval, { requestId, approved: true });
    assert.equal(replayed?.conversation.threadRef, threadRef);
    assert.equal(replayed?.idempotencyKey, undefined);
  } finally {
    await srv.close();
  }
});

test("a subagent approval already carded to the person's home DM is listed there once", async () => {
  const srv = start();
  try {
    const { sessions, approvals } = srv.built;
    const home = await sessions.getOrCreateByThread("web:U2:direct", "dm", personalScope("U2"));
    const child = await sessions.getOrCreateByThread("agent:main:subagent:homed", "dm", personalScope("U2"));
    await sessions.setParentSession(child.id, home.id);
    for (const { id } of [home, child]) await sessions.addParticipant(id, "U2");
    const request = {
      surface: "monitor",
      actor: { externalId: "U2" },
      conversation: { kind: "dm" as const, threadRef: home.threadRef },
      text: "deploy",
    };
    await approvals.put("homed", { sessionId: child.id, command: "deploy", cardTo: "U2", createdAt: 1, request });
    const listed = await fetch(`${srv.base}/v1/sessions/${home.id}/approvals?viewer=U2`);
    const body = (await listed.json()) as { approvals: { requestId: string; subagent?: string }[] };
    assert.deepEqual(
      body.approvals.map((a) => [a.requestId, a.subagent ?? null]),
      [["homed", null]],
    );
  } finally {
    await srv.close();
  }
});

test("GET /v1/sessions/:id/approvals lists the commands the session is still paused on", async () => {
  const srv = start();
  try {
    await configureCommandRules(srv.built.config);
    const command = "git push --force origin main";
    const turn = {
      surface: "slack",
      actor: { externalId: "U2", displayName: "Bob" },
      conversation: { kind: "dm", threadRef: "dm:U2:t-approvals-list" },
      text: `!run ${command}`,
    };
    const first = await postTurn(srv.base, turn);
    const firstBody = (await first.json()) as {
      status: string;
      sessionId: string;
      pendingApprovals?: { requestId: string }[];
    };
    assert.equal(firstBody.status, "pending_approval");
    const requestId = firstBody.pendingApprovals?.[0]?.requestId;
    assert.ok(requestId);

    const listed = await fetch(
      `${srv.base}/v1/sessions/${encodeURIComponent(firstBody.sessionId)}/approvals?viewer=U2`,
    );
    assert.equal(listed.status, 200);
    const body = (await listed.json()) as { approvals: { requestId: string; command: string; reason: string }[] };
    assert.equal(body.approvals.length, 1);
    assert.equal(body.approvals[0]?.requestId, requestId);
    assert.equal(body.approvals[0]?.command, command);
    assert.ok(body.approvals[0]?.reason);

    const otherViewer = await fetch(
      `${srv.base}/v1/sessions/${encodeURIComponent(firstBody.sessionId)}/approvals?viewer=U999`,
    );
    assert.equal(otherViewer.status, 200);
    assert.deepEqual(((await otherViewer.json()) as { approvals: unknown[] }).approvals, []);

    const noViewer = await fetch(`${srv.base}/v1/sessions/${encodeURIComponent(firstBody.sessionId)}/approvals`);
    assert.equal(noViewer.status, 400);

    const empty = await fetch(`${srv.base}/v1/sessions/some-other-session/approvals?viewer=U2`);
    assert.equal(empty.status, 200);
    assert.deepEqual(((await empty.json()) as { approvals: unknown[] }).approvals, []);
  } finally {
    await srv.close();
  }
});

test("admin command-policy write validates the body and rejects invalid regexes", async () => {
  const srv = start();
  try {
    const ok = await putPolicy(srv.base, {
      mode: "denylist",
      rules: [{ pattern: "^curl\\b", decision: "require_approval", reason: "network" }],
    });
    assert.equal(ok.status, 200);

    const badRegex = await putPolicy(srv.base, {
      mode: "denylist",
      rules: [{ pattern: "(", decision: "deny" }],
    });
    assert.equal(badRegex.status, 400);
    const body = (await badRegex.json()) as { message: string };
    assert.match(body.message, /not a valid regex/);

    const badMode = await putPolicy(srv.base, { mode: "blocklist", rules: [] });
    assert.equal(badMode.status, 400);

    const badShape = await putPolicy(srv.base, { mode: "denylist" });
    assert.equal(badShape.status, 400);
  } finally {
    await srv.close();
  }
});

test("no command rules ship by default; an admin-configured rule gates the same command", async () => {
  const srv = start();
  try {
    await selectDefaultSandbox(srv.built, "U3", personalScope("U3"));
    const turn = (threadRef: string) =>
      postTurn(srv.base, {
        surface: "slack",
        actor: { externalId: "U3", displayName: "Carol" },
        conversation: { kind: "dm", threadRef },
        text: "!run rm -rf build",
      }).then((r) => r.json() as Promise<{ status: string; pendingApprovals?: { reason: string }[] }>);

    const unconfigured = await turn("dm:U3:t-default");
    assert.equal(unconfigured.status, "ok");
    assert.equal(unconfigured.pendingApprovals, undefined);

    const configured = await putPolicy(srv.base, {
      mode: "denylist",
      rules: [{ pattern: "\\brm\\b[^\\n]*-[a-zA-Z]*r", decision: "require_approval", reason: "recursive delete" }],
    });
    assert.equal(configured.status, 200);
    const gated = await turn("dm:U3:t-configured");
    assert.equal(gated.status, "pending_approval");
    assert.equal(gated.pendingApprovals?.[0]?.reason, "recursive delete");
  } finally {
    await srv.close();
  }
});
