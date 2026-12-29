import { test } from "node:test";
import { gzipSync } from "node:zlib";
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer as createNetServer, type AddressInfo } from "node:net";
import { Readable, PassThrough } from "node:stream";
import { finished } from "node:stream/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { brokerGitHttp } from "../src/api/git-http-broker.ts";
import { brokerCredentialCall } from "../src/api/credential-broker.ts";
import { createPostgresCredentialUsageSink } from "../src/admin/postgres-credential-usage-sink.ts";
import { CAPABILITY_TTL_MS, CREDENTIAL_BROKER_AUD } from "../src/auth/capability-token.ts";
import type { DecryptedServiceCredential } from "../src/credentials/keychain.ts";
import type { BaseCtx } from "../src/api/routes/route.ts";
import type { ServerDeps } from "../src/api/deps.ts";
import { personalScope } from "../src/types.ts";
import { testDatabaseUrl } from "./support/test-database.ts";
import { testTenant } from "./support/test-tenant.ts";
import { testCore } from "./support/build-app.ts";

const BASIC_AUTH = Buffer.from("user:token").toString("base64");

function req(headers: Record<string, string>, body: string | Buffer = ""): IncomingMessage {
  const r = Readable.from(body ? [body] : []) as IncomingMessage;
  r.headers = headers;
  return r;
}

function res(): ServerResponse & PassThrough & { capturedHeaders?: Record<string, string> } {
  const r = new PassThrough() as ServerResponse & PassThrough & { capturedHeaders?: Record<string, string> };
  let sent = false;
  Object.defineProperty(r, "headersSent", { get: () => sent });
  r.getHeader = () => undefined;
  r.writeHead = ((statusCode: number, headers?: Record<string, string>) => {
    r.statusCode = statusCode;
    r.capturedHeaders = headers ?? {};
    sent = true;
    return r;
  }) as unknown as typeof r.writeHead;
  return r;
}

async function text(r: PassThrough): Promise<string> {
  const chunks: Buffer[] = [];
  r.on("data", (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk))));
  await finished(r);
  return Buffer.concat(chunks).toString("utf8");
}

function ctx(
  path: string,
  method: string,
  deps: ServerDeps,
  body: string | Buffer = "",
): BaseCtx & { res: ReturnType<typeof res> } {
  const url = new URL(path, "http://core.test");
  const out = res();
  return {
    req: req(
      {
        "content-type": "application/x-git-receive-pack-request",
        "git-protocol": "version=2",
      },
      body,
    ),
    res: out,
    app: {} as BaseCtx["app"],
    deps,
    signingKeys: ["git-http-broker-test"],
    capabilityKeys: ["git-http-broker-test"],
    tenant: testTenant,
    auth: null,
    allowUnsignedSourceAuth: false,
    url,
    pathname: url.pathname,
    method,
    params: {},
    capability: {
      actorId: "U1",
      scopeId: personalScope("U1"),
      audienceScopeId: personalScope("U1"),
      aud: CREDENTIAL_BROKER_AUD,
      credentials: ["gitlab"],
      exp: Date.now() + CAPABILITY_TTL_MS,
    },
  };
}

test("git HTTP broker streams a smart-HTTP request through the pinned service credential", async () => {
  let seen: { url: string; method: string; headers: Record<string, string>; body: string } | undefined;
  const deps: ServerDeps = {
    ...testCore(),
    control: {} as ServerDeps["control"],
    serviceCreds: {
      getServiceCredentialSecret: async () => ({
        slug: "gitlab",
        name: "GitLab git",
        secret: "dXNlcjp0b2tlbg==",
        host: "gitlab.example",
        injection: { scheme: "Basic " },
        allowedMethods: ["GET", "POST"],
        allowedPathPrefixes: ["/acme/repo.git"],
        enabled: true,
      }),
    } as unknown as ServerDeps["serviceCreds"],
    gitHttpFetch: async (url, init) => {
      const chunks: Buffer[] = [];
      if (init.body)
        for await (const chunk of init.body) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
      seen = { url, method: init.method, headers: init.headers, body: Buffer.concat(chunks).toString("utf8") };
      return {
        status: 200,
        headers: { "content-type": "application/x-git-receive-pack-result" },
        body: Readable.from(["0000"]),
      };
    },
  };
  const c = ctx("/v1/credentials/git/gitlab/acme/repo.git/git-receive-pack", "POST", deps, gzipSync("PACK"));
  c.req.headers["content-encoding"] = "gzip";
  await brokerGitHttp(c);

  assert.equal(await text(c.res), "0000");
  assert.equal(c.res.statusCode, 200);
  assert.equal(c.res.capturedHeaders?.["content-type"], "application/x-git-receive-pack-result");
  assert.deepEqual(seen, {
    url: "https://gitlab.example/acme/repo.git/git-receive-pack",
    method: "POST",
    headers: {
      "content-type": "application/x-git-receive-pack-request",
      "content-encoding": "gzip",
      "git-protocol": "version=2",
      Authorization: "Basic dXNlcjp0b2tlbg==",
    },
    body: gzipSync("PACK").toString("utf8"),
  });
});

test("git HTTP broker sends a credential's fixed headers over a caller's case variant", async () => {
  const seen: Array<{ url: string; headers: Record<string, string> }> = [];
  const deps = gitDeps(
    {
      secret: BASIC_AUTH,
      injection: { scheme: "Basic ", headers: { "Git-Protocol": "version=1", "x-tenant": "acme" } },
      allowedPathPrefixes: ["/acme/repo.git"],
    },
    seen,
  );
  const c = ctx("/v1/credentials/git/gitlab/acme/repo.git/git-receive-pack", "POST", deps, "PACK");
  await brokerGitHttp(c);
  await text(c.res);
  assert.deepEqual(seen[0]?.headers, {
    "content-type": "application/x-git-receive-pack-request",
    "Git-Protocol": "version=1",
    "x-tenant": "acme",
    Authorization: "Basic dXNlcjp0b2tlbg==",
  });
});

test("git HTTP broker refuses an env-delivery record like a missing credential", async () => {
  const seen: Array<{ url: string; headers: Record<string, string> }> = [];
  const deps = gitDeps({ secret: BASIC_AUTH, delivery: "env", envKey: "GITLAB_TOKEN" }, seen);
  const c = ctx("/v1/credentials/git/gitlab/acme/repo.git/info/refs?service=git-upload-pack", "GET", deps);
  await brokerGitHttp(c);
  assert.equal(c.res.statusCode, 404);
  assert.equal(seen.length, 0, "no upstream git fetch happens");
});

test("git HTTP broker refuses encoded parent traversal past the repo path", async () => {
  for (const path of [
    "/v1/credentials/git/gitlab/acme/repo.git/..%2fother-repo.git/info/refs",
    "/v1/credentials/git/gitlab/acme/repo.git/%2e%2e%2fother-repo.git/info/refs",
    "/v1/credentials/git/gitlab/acme/repo.git/%252e%252e%252fother/info/refs",
  ]) {
    const seen: Array<{ url: string; headers: Record<string, string> }> = [];
    const deps = gitDeps(
      { secret: BASIC_AUTH, injection: { scheme: "Basic " }, allowedPathPrefixes: ["/acme/repo.git"] },
      seen,
    );
    const c = ctx(path, "GET", deps);
    await brokerGitHttp(c);
    assert.equal(c.res.statusCode, 403, path);
    assert.match(await text(c.res), /path_not_allowed/);
    assert.equal(seen.length, 0, "no upstream git fetch happens");
  }
});

test("an armed push to GitLab reaches it whole, but never with push options", async () => {
  const push = async (capabilities: string, autoPilot: true | undefined, refs = 1, end = "0000PACK") => {
    const line = `${"a".repeat(40)} ${"b".repeat(40)} refs/heads/x\0 report-status ${capabilities}`;
    const sent = `${(line.length + 4).toString(16).padStart(4, "0")}${line}`.repeat(refs) + end;
    let received = "";
    let audited: string | undefined;
    const deps = gitDeps({ host: "gitlab.com" }, [], {
      auditLog: { record: (_t: unknown, e: { detail?: string }) => (audited = e.detail) } as never,
      gitHttpFetch: async (_url, init) => {
        for await (const chunk of init.body!) received += chunk;
        return { status: 200, headers: {}, body: null };
      },
    });
    const c = ctx("/v1/credentials/git/gitlab/acme/repo.git/git-receive-pack", "POST", deps, Buffer.from(sent));
    Object.assign(c.capability!, { autoPilot });
    c.req = Object.assign(Readable.from([Buffer.from(sent.slice(0, 9)), Buffer.from(sent.slice(9))]), {
      headers: c.req.headers,
    }) as IncomingMessage;
    await brokerGitHttp(c);
    const { error, message } = JSON.parse((await text(c.res)) || "{}");
    assert.equal(audited, error && `${error}: ${message}`);
    return [c.res.statusCode, received === sent, error];
  };
  assert.deepEqual(await push("agent=git/2", true), [200, true, undefined]);
  assert.deepEqual(await push("agent=git/2", true, 9000), [200, true, undefined]);
  assert.deepEqual(await push("push-options", true), [403, false, "push_options_not_allowed"]);
  assert.deepEqual(await push("agent=git/2", true, 1, "zzzz"), [403, false, "push_unreadable"]);
  assert.deepEqual(await push("push-options", undefined), [200, true, undefined]);
});

test("git HTTP broker cannot use a Composio key for project-wide discovery or execution", async () => {
  for (const method of ["GET", "POST"]) {
    const seen: Array<{ url: string; headers: Record<string, string> }> = [];
    const deps = gitDeps(
      { name: "legacy", secret: "project-key", delivery: "broker", host: "backend.composio.dev" },
      seen,
    );
    const c = ctx("/v1/credentials/git/gitlab/api/v3.1/connected_accounts", method, deps);
    await brokerGitHttp(c);
    await text(c.res);
    assert.equal(c.res.statusCode, 403);
    assert.equal(seen.length, 0);
  }
});

function gitDeps(
  rec: Partial<DecryptedServiceCredential>,
  seen: Array<{ url: string; headers: Record<string, string> }> = [],
  extra: Partial<ServerDeps> = {},
): ServerDeps {
  return {
    ...testCore(),
    control: {} as ServerDeps["control"],
    serviceCreds: {
      getServiceCredentialSecret: async () => ({
        slug: "gitlab",
        name: "GitLab git",
        secret: "tok",
        host: "gitlab.example",
        allowedMethods: ["GET", "POST"],
        enabled: true,
        ...rec,
      }),
    } as unknown as ServerDeps["serviceCreds"],
    gitHttpFetch: async (url, init) => {
      seen.push({ url, headers: init.headers });
      return { status: 200, headers: {}, body: Readable.from(["0000"]) };
    },
    ...extra,
  };
}

test("git HTTP broker allows only valid git smart-HTTP endpoints and query parameters", async () => {
  const rejected: Array<[string, string]> = [
    ["GET", "/v1/credentials/git/gitlab/v1/secrets"],
    ["POST", "/v1/credentials/git/gitlab/graphql"],
    ["GET", "/v1/credentials/git/gitlab/info/refs?service=git-upload-pack"],
    ["GET", "/v1/credentials/git/gitlab//info/refs?service=git-upload-pack"],
    ["GET", "/v1/credentials/git/gitlab/acme/repo.git/info/refs?service=evil"],
    ["GET", "/v1/credentials/git/gitlab/acme/repo.git/git-upload-pack"],
    ["POST", "/v1/credentials/git/gitlab/acme/repo.git/info/refs"],
    ["POST", "/v1/credentials/git/gitlab/acme/repo.git/git-upload-pack?extra=1"],
    ["GET", "/v1/credentials/git/gitlab/%2F/info/refs?service=git-upload-pack"],
    ["GET", "/v1/credentials/git/gitlab/acme/repo%3Ffoo=1/info/refs?service=git-upload-pack"],
    ["GET", "/v1/credentials/git/gitlab/acme/repo%00/info/refs?service=git-upload-pack"],
  ];
  for (const [method, path] of rejected) {
    const seen: Array<{ url: string; headers: Record<string, string> }> = [];
    const c = ctx(path, method, gitDeps({}, seen));
    await brokerGitHttp(c);
    assert.equal(c.res.statusCode, 403, `${method} ${path}`);
    assert.match(await text(c.res), /path_not_allowed/);
    assert.equal(seen.length, 0);
  }
  for (const [method, path] of [
    ["GET", "/v1/credentials/git/gitlab/acme/repo.git/info/refs?service=git-upload-pack"],
    ["POST", "/v1/credentials/git/gitlab/acme/repo.git/git-upload-pack"],
  ] as const) {
    const seen: Array<{ url: string; headers: Record<string, string> }> = [];
    const c = ctx(path, method, gitDeps({}, seen));
    await brokerGitHttp(c);
    await text(c.res);
    assert.equal(c.res.statusCode, 200, `${method} ${path}`);
    assert.equal(seen.length, 1);
  }
});

test("git HTTP broker shares daily quota, injection validation, and actor attestation with the JSON broker", async () => {
  const usage = createPostgresCredentialUsageSink(testDatabaseUrl());
  const capped = gitDeps({ maxRequestsPerDay: 2 }, [], { credentialUsage: usage });
  const jsonRes = await brokerCredentialCall({
    tenant: testTenant,
    claims: ctx("/v1/credentials/git/gitlab/acme/repo.git/info/refs", "GET", capped).capability!,
    body: { credential: "gitlab", method: "GET", url: "https://gitlab.example/acme/repo.git/info/refs" },
    orgScopeId: "org:default-org",
    reader: capped.serviceCreds,
    appBorrows: async () => true,
    fetchImpl: async () => ({ status: 200, text: async () => "ok" }),
    usage,
  });
  assert.equal(jsonRes.status, 200);
  const g1 = ctx("/v1/credentials/git/gitlab/acme/repo.git/info/refs?service=git-upload-pack", "GET", capped);
  await brokerGitHttp(g1);
  await text(g1.res);
  assert.equal(g1.res.statusCode, 200);
  const g2 = ctx("/v1/credentials/git/gitlab/acme/repo.git/info/refs?service=git-upload-pack", "GET", capped);
  await brokerGitHttp(g2);
  assert.equal(g2.res.statusCode, 429);
  assert.match(await text(g2.res), /daily_cap_reached/);
  const noLedger = ctx("/v1/credentials/git/gitlab/acme/repo.git/info/refs", "GET", gitDeps({ maxRequestsPerDay: 1 }));
  await brokerGitHttp(noLedger);
  assert.equal(noLedger.res.statusCode, 503);

  const badInj = ctx(
    "/v1/credentials/git/gitlab/acme/repo.git/info/refs",
    "GET",
    gitDeps({ injection: { actor: "yes" } as never }),
  );
  await brokerGitHttp(badInj);
  assert.equal(badInj.res.statusCode, 503);

  const seen: Array<{ url: string; headers: Record<string, string> }> = [];
  const actorDeps = gitDeps({ injection: { actor: true } }, seen);
  const badActor = ctx("/v1/credentials/git/gitlab/acme/repo.git/info/refs", "GET", actorDeps);
  badActor.capability = { ...badActor.capability!, actorId: "bad actor" };
  await brokerGitHttp(badActor);
  assert.equal(badActor.res.statusCode, 403);
  const shared = ctx("/v1/credentials/git/gitlab/acme/repo.git/info/refs", "GET", actorDeps);
  shared.capability = { ...shared.capability!, scopeId: "channel:C1", audienceScopeId: "channel:C1" };
  await brokerGitHttp(shared);
  assert.equal(shared.res.statusCode, 403);
  assert.match(await text(shared.res), /private_only/);
  const reserved = ctx("/v1/credentials/git/gitlab/acme/repo.git/info/refs", "GET", actorDeps);
  reserved.req.headers["x-qm-actor"] = "spoof";
  await brokerGitHttp(reserved);
  assert.equal(reserved.res.statusCode, 400);
  assert.equal(seen.length, 0);
  const okActor = ctx("/v1/credentials/git/gitlab/acme/repo.git/info/refs?service=git-upload-pack", "GET", actorDeps);
  await brokerGitHttp(okActor);
  await text(okActor.res);
  assert.equal(okActor.res.statusCode, 200);
  assert.equal(seen[0]?.headers["x-qm-actor"], "U1");
});

test("git HTTP broker uses publicFetch and refuses private-network hosts before connecting", async (t) => {
  let tcpHits = 0;
  const sock = createNetServer((s) => {
    tcpHits++;
    s.destroy();
  });
  sock.listen(0, "127.0.0.1");
  await once(sock, "listening");
  t.after(() => sock.close());
  const port = (sock.address() as AddressInfo).port;
  for (const [method, path, host] of [
    ["GET", "/v1/credentials/git/gitlab/acme/repo.git/info/refs?service=git-upload-pack", `127.0.0.1:${port}`],
    ["POST", "/v1/credentials/git/gitlab/acme/repo.git/git-receive-pack", `localhost:${port}`],
  ] as const) {
    const deps = gitDeps({ host }, [], { gitHttpFetch: undefined });
    const c = ctx(path, method, deps, method === "POST" ? "PACK" : "");
    await brokerGitHttp(c);
    assert.equal(c.res.statusCode, 403, host);
    const body = await text(c.res);
    assert.match(body, /host_not_allowed/);
    assert.match(body, /PRIVATE_NETWORK_ALLOWED_ORIGINS/);
  }
  assert.equal(tcpHits, 0);
  for (const host of ["", "bad host"]) {
    const c = ctx(
      "/v1/credentials/git/gitlab/acme/repo.git/info/refs?service=git-upload-pack",
      "GET",
      gitDeps({ host }),
    );
    await brokerGitHttp(c);
    assert.equal(c.res.statusCode, 403, host);
    assert.match(await text(c.res), /host_not_allowed/);
  }
  const audited: string[] = [];
  const bad = ctx(
    "/v1/credentials/git/gitlab/acme/repo.git/info/refs?service=git-upload-pack",
    "GET",
    gitDeps({ secret: "tok-newline\npart2\n" }, [], {
      gitHttpFetch: undefined,
      auditLog: { record: (_t: unknown, e: { detail?: string }) => audited.push(e.detail ?? "") } as never,
    }),
  );
  await brokerGitHttp(bad);
  assert.equal(bad.res.statusCode, 502);
  assert.equal(audited.length, 1);
  assert.match(audited[0]!, /redacted/);
  assert.doesNotMatch(audited[0]!, /tok-newline|part2/);
});
