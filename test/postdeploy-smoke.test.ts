import { test } from "node:test";
import assert from "node:assert/strict";
import {
  CANDIDATE_HEADER,
  checkDeployedHealth,
  checkLiveSession,
  checkSignIn,
  checkSlackCredentials,
  deployedHealthUrls,
  firstAdminPrincipal,
  INVALID_INDEX_QUERY,
  PARALLEL_EXCEPTION_QUERY,
  stagingApiHeaders,
} from "../src/deployment/postdeploy-smoke.ts";
import { PORTAL_IDENTITY_HEADER, verifyPortalIdentity } from "../src/auth/portal-identity.ts";

type Fetch = NonNullable<Parameters<typeof checkLiveSession>[2]>;

function streaming(fetchImpl: Fetch): Fetch {
  let announce: (threadRef: string) => void = () => {};
  const announced = new Promise<string>((resolve) => (announce = resolve));
  return async (input, init) => {
    const path = new URL(String(input)).pathname;
    if (path === "/v1/web/events")
      return new Response(`event: session_state\ndata: ${JSON.stringify({ threadRef: await announced })}\n\n`);
    if (path === "/v1/turns") announce(JSON.parse(String(init?.body)).conversation.threadRef);
    return fetchImpl(input, init);
  };
}

test("deployed database smoke rejects the parallel exception-handler failure class", () => {
  assert.match(PARALLEL_EXCEPTION_QUERY, /p\.proparallel = 's'/);
  assert.ok(PARALLEL_EXCEPTION_QUERY.includes("p.prosrc ~* '\\mEXCEPTION\\M'"));
  assert.match(PARALLEL_EXCEPTION_QUERY, /l\.lanname = 'plpgsql'/);
});

test("deployed database smoke rejects invalid or unready indexes", () => {
  assert.match(INVALID_INDEX_QUERY, /NOT i\.indisvalid OR NOT i\.indisready/);
});

test("deployed API smoke uses a configured real org admin", () => {
  assert.equal(firstAdminPrincipal("josh@example.com:org_admin,other@example.com:org_admin"), "josh@example.com");
  assert.throws(() => firstAdminPrincipal(undefined), /requires ADMIN_GRANTS/);
  assert.throws(() => firstAdminPrincipal("josh@example.com:viewer"), /requires ADMIN_GRANTS/);
});

test("deployed API smoke proves the production portal-identity boundary", async () => {
  const now = Date.now();
  const headers = await stagingApiHeaders(
    "josh@example.com",
    "source-secret",
    "portal-secret",
    "GET",
    "/v1/admin/sessions",
    "",
    { "x-admin-actor": "josh@example.com@acme" },
    now,
  );
  assert.equal(headers["x-admin-actor"], "josh@example.com@acme");
  const actor = await verifyPortalIdentity(headers[PORTAL_IDENTITY_HEADER]!, "portal-secret", now);
  assert.equal(actor?.p, "josh@example.com");
});

test("deployed staging smoke reaches core's API, its public front door, and the public URL", () => {
  assert.deepEqual(deployedHealthUrls(8080, 8000, "https://qm-core.fly.dev"), [
    "http://127.0.0.1:8080/healthz",
    "http://127.0.0.1:8000/healthz",
    "https://qm-core.fly.dev/healthz",
  ]);
  assert.throws(() => deployedHealthUrls(8080, undefined, "https://example.com"), /requires PUBLIC_PORT/);
});

test("deployed staging health rejects an unhealthy service", async () => {
  await assert.rejects(
    checkDeployedHealth(["http://core/healthz", "http://portal/healthz"], async (input) => {
      return new Response(null, { status: String(input).includes("portal") ? 503 : 200 });
    }),
    /http:\/\/portal\/healthz returned 503/,
  );
});

test("deployed staging smoke verifies its own Slack bot and Socket Mode credentials", async () => {
  const calls: Array<{ url: string; authorization: string | null }> = [];
  await checkSlackCredentials("xoxb-secret", "xapp-secret", "https://slack.example/api", async (input, init) => {
    calls.push({
      url: String(input),
      authorization: new Headers(init?.headers).get("authorization"),
    });
    return Response.json({ ok: true });
  });
  assert.deepEqual(calls, [
    { url: "https://slack.example/api/auth.test", authorization: "Bearer xoxb-secret" },
    { url: "https://slack.example/api/apps.connections.open", authorization: "Bearer xapp-secret" },
  ]);
  await assert.rejects(
    checkSlackCredentials("xoxb-secret", "xapp-secret", undefined, async () =>
      Response.json({ ok: false, error: "invalid_auth" }),
    ),
    /Slack auth\.test failed: invalid_auth/,
  );
});

test("live session smoke proves a model turn, persistence, title, error log, and cleanup", async () => {
  const calls: Array<{ method: string; path: string; body: string; portalIdentity: string | null }> = [];
  const config = {
    adminGrants: "josh@example.com:org_admin",
    orgId: "acme",
    portalIdentitySecret: "portal-secret",
    signingSecret: "source-secret",
  };
  await checkLiveSession(
    config,
    "http://core.internal:8080",
    streaming(async (input, init) => {
      const url = new URL(String(input));
      const method = init?.method ?? "GET";
      calls.push({
        method,
        path: `${url.pathname}${url.search}`,
        body: String(init?.body ?? ""),
        portalIdentity: new Headers(init?.headers).get(PORTAL_IDENTITY_HEADER),
      });
      if (url.pathname === "/v1/turns")
        return Response.json({ status: "ok", sessionId: "sess-1", reply: "QM deployment canary passed." });
      if (url.pathname === "/v1/admin/errors") return Response.json({ errors: [] });
      if (method === "POST") return Response.json({ session: { id: "sess-1", archived: true } });
      return Response.json({
        session: { id: "sess-1", title: "Deployment canary" },
        items: [{ kind: "UserMessage" }, { kind: "AgentMessage", variant: null }],
      });
    }),
  );
  assert.deepEqual(
    calls.map(({ method, path }) => [method, path]),
    [
      ["POST", "/v1/turns"],
      ["GET", "/v1/sessions/sess-1?viewer=josh%40example.com&tailTurns=1"],
      ["GET", "/v1/admin/errors?scope=personal%3Ajosh%40example.com&sessionId=sess-1"],
      ["POST", "/v1/sessions/sess-1"],
    ],
  );
  assert.equal(JSON.parse(calls[0]!.body).readOnly, true);
  assert.equal(JSON.parse(calls[0]!.body).skipMemory, true);
  assert.deepEqual(JSON.parse(calls[3]!.body), { principalId: "josh@example.com", archived: true });
  for (const call of calls) {
    const identity = await verifyPortalIdentity(call.portalIdentity ?? "", "portal-secret", Date.now());
    assert.equal(identity?.p, "josh@example.com", `${call.method} ${call.path} carries the canary identity`);
  }

  let archivedFailedSession = false;
  let titleWait = 0;
  await assert.rejects(
    checkLiveSession(
      config,
      "http://core.internal:8080",
      streaming(async (input, init) => {
        const path = new URL(String(input)).pathname;
        if (path === "/v1/turns")
          return Response.json({ status: "ok", sessionId: "sess-2", reply: "QM deployment canary passed." });
        if (path === "/v1/sessions/sess-2" && init?.method === "POST") archivedFailedSession = true;
        return Response.json({
          session: { id: "sess-2" },
          items: [{ kind: "UserMessage" }, { kind: "AgentMessage", variant: null }],
        });
      }),
      {
        now: () => titleWait,
        sleep: async (ms) => {
          titleWait += ms;
        },
      },
    ),
    /generated title/,
  );
  assert.equal(archivedFailedSession, true);
  assert.equal(titleWait, 60_000);

  await assert.rejects(
    checkLiveSession(
      config,
      "http://core.internal:8080",
      streaming(async (input) => {
        const path = new URL(String(input)).pathname;
        if (path === "/v1/turns") return Response.json({ status: "ok", sessionId: "sess-3", reply: "Looks good" });
        return Response.json({ session: { id: "sess-3", archived: true } });
      }),
    ),
    /unexpected model reply/,
  );

  let failedThreadRef = "";
  let archivedFailedRequest = false;
  await assert.rejects(
    checkLiveSession(
      config,
      "http://core.internal:8080",
      streaming(async (input, init) => {
        const url = new URL(String(input));
        if (url.pathname === "/v1/turns") {
          failedThreadRef = JSON.parse(String(init?.body)).conversation.threadRef as string;
          return new Response("model failed", { status: 500 });
        }
        if (url.pathname === "/v1/admin/sessions") {
          return Response.json({ sessions: [{ id: "sess-500", threadRef: failedThreadRef }] });
        }
        if (url.pathname === "/v1/sessions/sess-500" && init?.method === "POST") archivedFailedRequest = true;
        return Response.json({ session: { id: "sess-500", archived: true } });
      }),
    ),
    /returned 500/,
  );
  assert.equal(archivedFailedRequest, true);
});

test("live session smoke waits for a background worker title before checking errors and archiving", async () => {
  let elapsed = 0;
  let reads = 0;
  let checkedErrors = false;
  let archived = false;
  await checkLiveSession(
    {
      adminGrants: "josh@example.com:org_admin",
      orgId: "acme",
      portalIdentitySecret: "portal-secret",
      signingSecret: "source-secret",
    },
    "http://core.internal:8080",
    streaming(async (input, init) => {
      const path = new URL(String(input)).pathname;
      if (path === "/v1/turns")
        return Response.json({ status: "ok", sessionId: "delayed-title", reply: "QM deployment canary passed." });
      if (path === "/v1/admin/errors") {
        assert.equal(reads, 3);
        checkedErrors = true;
        return Response.json({ errors: [] });
      }
      if (init?.method === "POST") {
        assert.equal(checkedErrors, true);
        archived = true;
        return Response.json({});
      }
      assert.equal(path, "/v1/sessions/delayed-title");
      reads += 1;
      return Response.json({
        session: { id: "delayed-title", ...(reads >= 3 ? { title: "Verify deployment canary" } : {}) },
        items: [{ kind: "UserMessage" }, { kind: "AgentMessage", variant: null }],
      });
    }),
    {
      now: () => elapsed,
      sleep: async (ms) => {
        elapsed += ms;
      },
    },
  );
  assert.equal(elapsed, 1000);
  assert.equal(archived, true);
});

test("live session smoke aborts a hung first title read and still archives", async () => {
  const controller = new AbortController();
  let archived = false;
  await assert.rejects(
    checkLiveSession(
      {
        adminGrants: "josh@example.com:org_admin",
        orgId: "acme",
        portalIdentitySecret: "portal-secret",
        signingSecret: "source-secret",
      },
      "http://core.internal:8080",
      streaming(async (input, init) => {
        const path = new URL(String(input)).pathname;
        if (path === "/v1/turns") {
          assert.equal(init?.signal, undefined);
          return Response.json({ status: "ok", sessionId: "hung-title", reply: "QM deployment canary passed." });
        }
        if (init?.method === "POST") {
          assert.equal(init.signal, undefined);
          archived = true;
          return Response.json({});
        }
        assert.equal(path, "/v1/sessions/hung-title");
        assert.equal(init?.signal, controller.signal);
        return new Promise((_resolve, reject) => {
          controller.signal.addEventListener("abort", () => reject(controller.signal.reason), { once: true });
          queueMicrotask(() => controller.abort(new DOMException("Title deadline", "TimeoutError")));
        });
      }),
      {
        now: Date.now,
        sleep: async () => {
          throw new Error("Unexpected sleep");
        },
        timeout: (ms) => {
          assert.equal(ms, 60_000);
          return controller.signal;
        },
      },
    ),
    { name: "TimeoutError" },
  );
  assert.equal(archived, true);
});

test("live session smoke rejects a title returned after the deadline", async () => {
  let elapsed = 0;
  let archived = false;
  await assert.rejects(
    checkLiveSession(
      {
        adminGrants: "josh@example.com:org_admin",
        orgId: "acme",
        portalIdentitySecret: "portal-secret",
        signingSecret: "source-secret",
      },
      "http://core.internal:8080",
      streaming(async (input, init) => {
        const path = new URL(String(input)).pathname;
        if (path === "/v1/turns")
          return Response.json({ status: "ok", sessionId: "late-title", reply: "QM deployment canary passed." });
        if (init?.method === "POST") {
          archived = true;
          return Response.json({});
        }
        assert.equal(path, "/v1/sessions/late-title");
        elapsed = 60_001;
        return Response.json({
          session: { title: "Late title" },
          items: [{ kind: "UserMessage" }, { kind: "AgentMessage", variant: null }],
        });
      }),
      {
        now: () => elapsed,
        sleep: async () => {
          throw new Error("Unexpected sleep");
        },
      },
    ),
    /generated title/,
  );
  assert.equal(archived, true);
});

test("live session smoke fails when the event stream never carries the canary turn", async () => {
  const title = new AbortController();
  let archived = false;
  await assert.rejects(
    checkLiveSession(
      {
        adminGrants: "josh@example.com:org_admin",
        orgId: "acme",
        portalIdentitySecret: "portal-secret",
        signingSecret: "source-secret",
      },
      "http://core.internal:8080",
      async (input, init) => {
        const path = new URL(String(input)).pathname;
        if (path === "/v1/web/events") return new Response("event: session_state\ndata: {}\n\n: open\n\n");
        if (path === "/v1/turns")
          return Response.json({ status: "ok", sessionId: "quiet", reply: "QM deployment canary passed." });
        if (init?.method === "POST") archived = true;
        return Response.json({
          session: { title: "Quiet stream" },
          items: [{ kind: "UserMessage" }, { kind: "AgentMessage", variant: null }],
        });
      },
      { now: Date.now, sleep: async () => {}, timeout: () => title.signal },
    ),
    /event stream closed before streaming the canary turn/,
  );
  assert.equal(archived, true);
});

test("sign-in smoke reaches the candidate's portal through its test route", async () => {
  const requests: Array<[string, string | null]> = [];
  await checkSignIn("https://qm.example.com", async (input, init) => {
    requests.push([String(input), new Headers(init?.headers).get(CANDIDATE_HEADER)]);
    return new Response(null, { status: 302, headers: { location: "https://idp.example.com/authorize" } });
  });
  assert.deepEqual(requests, [["https://qm.example.com/auth/login", "1"]]);
  await assert.rejects(
    checkSignIn("https://qm.example.com", async () => new Response("down", { status: 503 })),
    /returned 503 without a redirect/,
  );
});
