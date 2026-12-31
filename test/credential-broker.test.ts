import { testTenant } from "./support/test-tenant.ts";
import { mock, test } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer as createNetServer, type AddressInfo } from "node:net";
import { findingText, type ReviewRecord } from "../src/auto-pilot/review.ts";
import {
  callerHeaders,
  brokerCredentialCall,
  realBrokerFetch,
  type BrokerFetch,
} from "../src/api/credential-broker.ts";
import { brokerConnectorCall } from "../src/api/connector-broker.ts";
import type { CapabilityClaims } from "../src/auth/capability-token.ts";
import type { DecryptedServiceCredential, ServiceCredentialReader } from "../src/credentials/keychain.ts";
import { createPostgresCredentialUsageSink } from "../src/admin/postgres-credential-usage-sink.ts";
import { testDatabaseUrl, testMap } from "./support/test-database.ts";
import { createCronStore } from "../src/cron/cron-store.ts";
import { createPostgresCronFireStore } from "../src/cron/fire-store.ts";
import type { CronSchedule } from "../src/triggers/types.ts";
import { check, clearedReview, githubPull, rollup, gitlabMergeRequest } from "./support/reviewed-pull.ts";

import { installPrincipalLinks } from "../src/directory/person.ts";
import { personalScope } from "../src/types.ts";

const SECRET = "super-secret-bearer";

function reader(rec: Partial<DecryptedServiceCredential> & { slug: string }): ServiceCredentialReader {
  const full: DecryptedServiceCredential = {
    name: rec.slug,
    secret: SECRET,
    delivery: "broker",
    host: "api.x.com",
    deployments: true,
    enabled: true,
    ...rec,
  };
  return { getServiceCredentialSecret: async (_org, slug) => (slug === full.slug ? full : null) };
}

const claims = (credentials: string[]): CapabilityClaims => ({
  actorId: "U1",
  scopeId: personalScope("U1"),
  audienceScopeId: personalScope("U1"),
  aud: "credential-broker",
  credentials,
  exp: Date.now() + 60_000,
});

function captureFetch(response = '{"ok":true}'): {
  fetch: BrokerFetch;
  calls: Array<{ url: string; method: string; headers: Record<string, string>; body?: string }>;
} {
  const calls: Array<{ url: string; method: string; headers: Record<string, string>; body?: string }> = [];
  const fetch: BrokerFetch = async (url, init) => {
    calls.push({
      url,
      method: init.method,
      headers: init.headers,
      ...(init.body !== undefined ? { body: init.body } : {}),
    });
    return { status: 200, contentType: "application/json", text: async () => response };
  };
  return { fetch, calls };
}

const base = (over: Partial<Parameters<typeof brokerCredentialCall>[0]> = {}) => ({
  tenant: testTenant,
  approvalRevision: async () => "current",
  claims: claims(["x-firehose"]),
  body: { credential: "x-firehose", method: "GET", url: "https://api.x.com/2/tweets/search/recent?query=ai" },
  orgScopeId: "org:default-org",
  reader: reader({ slug: "x-firehose", allowedMethods: ["GET"], allowedPathPrefixes: ["/2/tweets/search/"] }),
  fetchImpl: captureFetch().fetch,
  appBorrows: async () => true,
  ...over,
});

test("happy path: injects the secret as Bearer, never exposes it in the result", async () => {
  const cap = captureFetch();
  const usage = createPostgresCredentialUsageSink(testDatabaseUrl());
  const r = await brokerCredentialCall(base({ fetchImpl: cap.fetch, usage }));
  assert.equal(r.status, 200);
  assert.deepEqual(r.json, { status: 200, contentType: "application/json", body: '{"ok":true}' });
  assert.doesNotMatch(JSON.stringify(r.json), new RegExp(SECRET));
  assert.equal(cap.calls.length, 1);
  assert.equal(cap.calls[0]!.headers["Authorization"], `Bearer ${SECRET}`);
  const used = await usage.list(testTenant, { slug: "x-firehose" });
  assert.equal(used.length, 1);
  assert.equal(used[0]!.host, "api.x.com");
  assert.equal(used[0]!.status, "ok");
  assert.equal(used[0]!.principalId, "U1");
  assert.doesNotMatch(JSON.stringify(used), /tweets\/search|ai|super-secret/);
});

test("an env-delivery record is refused exactly like a missing credential — the broker door does not serve sandbox-env material", async () => {
  const cap = captureFetch();
  const r = await brokerCredentialCall(
    base({
      reader: reader({
        slug: "x-firehose",
        delivery: "env",
        envKey: "X_FIREHOSE_KEY",
        allowedMethods: ["GET"],
        allowedPathPrefixes: ["/2/tweets/search/"],
      }),
      fetchImpl: cap.fetch,
    }),
  );
  assert.equal(r.status, 404);
  assert.equal(cap.calls.length, 0, "no upstream fetch happens");
  assert.doesNotMatch(JSON.stringify(r.json), new RegExp(SECRET));
});

test("WHAT scheme normalization: a scheme missing its trailing space still emits `<scheme> <secret>`", async () => {
  const cap = captureFetch();
  await brokerCredentialCall(
    base({
      reader: reader({
        slug: "x-firehose",
        injection: { scheme: "Bearer" },
        allowedMethods: ["GET"],
        allowedPathPrefixes: ["/2/tweets/search/"],
      }),
      fetchImpl: cap.fetch,
    }),
  );
  assert.equal(cap.calls[0]!.headers["Authorization"], `Bearer ${SECRET}`);

  const cap2 = captureFetch();
  await brokerCredentialCall(
    base({
      reader: reader({
        slug: "x-firehose",
        injection: { header: "X-Api-Key", scheme: "" },
        allowedMethods: ["GET"],
        allowedPathPrefixes: ["/2/tweets/search/"],
      }),
      fetchImpl: cap2.fetch,
    }),
  );
  assert.equal(cap2.calls[0]!.headers["X-Api-Key"], SECRET);
  assert.equal(cap2.calls[0]!.headers["Authorization"], undefined);
});

test("WHO: a slug NOT in the token's signed set is refused (no record read, no fetch)", async () => {
  const cap = captureFetch();
  let readCount = 0;
  const r = await brokerCredentialCall(
    base({
      claims: claims([]),
      fetchImpl: cap.fetch,
      reader: {
        getServiceCredentialSecret: async () => {
          readCount++;
          return null;
        },
      },
    }),
  );
  assert.equal(r.status, 403);
  assert.match(JSON.stringify(r.json), /not_entitled/);
  assert.equal(cap.calls.length, 0);
  assert.equal(readCount, 0, "must reject on the token alone, before touching the store");
});

test("WHAT host-pin: a different host is refused — the bearer can't be pointed at an attacker (exfil)", async () => {
  const cap = captureFetch();
  const r = await brokerCredentialCall(
    base({ body: { credential: "x-firehose", url: "https://evil.example/steal" }, fetchImpl: cap.fetch }),
  );
  assert.equal(r.status, 403);
  assert.match(JSON.stringify(r.json), /host_not_allowed/);
  assert.equal(cap.calls.length, 0, "the secret must NEVER be sent to a non-pinned host");
});

test("WHAT host-pin: a userinfo trick (https://api.x.com@evil.com) targets evil.com → refused", async () => {
  const cap = captureFetch();
  const r = await brokerCredentialCall(
    base({
      body: { credential: "x-firehose", url: "https://api.x.com@evil.com/2/tweets/search/x" },
      fetchImpl: cap.fetch,
    }),
  );
  assert.equal(r.status, 403);
  assert.match(JSON.stringify(r.json), /host_not_allowed/);
  assert.equal(cap.calls.length, 0);
});

test("WHAT path allowlist matches on a path BOUNDARY (no /a/b → /a/b-evil bypass)", async () => {
  const mk = () => reader({ slug: "x-firehose", allowedPathPrefixes: ["/2/tweets/search"] });
  const call = (url: string) =>
    brokerCredentialCall(
      base({ reader: mk(), body: { credential: "x-firehose", url }, fetchImpl: captureFetch().fetch }),
    );
  const evil = await call("https://api.x.com/2/tweets/search-evil/x");
  assert.equal(evil.status, 403);
  assert.match(JSON.stringify(evil.json), /path_not_allowed/);
  assert.equal((await call("https://api.x.com/2/tweets/search")).status, 200);
  assert.equal((await call("https://api.x.com/2/tweets/search/recent")).status, 200);
});

test("WHAT: https only — an http target is refused", async () => {
  const cap = captureFetch();
  const r = await brokerCredentialCall(
    base({ body: { credential: "x-firehose", url: "http://api.x.com/2/tweets/search/x" }, fetchImpl: cap.fetch }),
  );
  assert.equal(r.status, 403);
  assert.match(JSON.stringify(r.json), /scheme_not_allowed/);
  assert.equal(cap.calls.length, 0);
});

test("WHAT method allowlist: a read bearer can't mutate", async () => {
  const cap = captureFetch();
  const r = await brokerCredentialCall(
    base({
      body: { credential: "x-firehose", method: "POST", url: "https://api.x.com/2/tweets/search/recent" },
      fetchImpl: cap.fetch,
    }),
  );
  assert.equal(r.status, 403);
  assert.match(JSON.stringify(r.json), /method_not_allowed/);
  assert.equal(cap.calls.length, 0);
});

test("WHAT path allowlist: an out-of-allowlist path is refused", async () => {
  const cap = captureFetch();
  const r = await brokerCredentialCall(
    base({ body: { credential: "x-firehose", url: "https://api.x.com/2/dm/with/victim" }, fetchImpl: cap.fetch }),
  );
  assert.equal(r.status, 403);
  assert.match(JSON.stringify(r.json), /path_not_allowed/);
  assert.equal(cap.calls.length, 0);
});

test("WHAT path allowlist: percent-encoded parent traversal never escapes the prefix", async () => {
  const mk = () => reader({ slug: "x-firehose", allowedPathPrefixes: ["/2/tweets/search"] });
  const evil = [
    "https://api.x.com/2/tweets/search/../secrets",
    "https://api.x.com/2/tweets/search/..%2fsecrets",
    "https://api.x.com/2/tweets/search/%2e%2e/secrets",
    "https://api.x.com/2/tweets/search/%2e%2e%2fsecrets",
    "https://api.x.com/2/tweets/search/%252e%252e%252fsecrets",
    "https://api.x.com/2/tweets/search/..%5csecrets",
    "https://api.x.com/2/tweets/search/%zz",
  ];
  for (const url of evil) {
    const cap = captureFetch();
    const r = await brokerCredentialCall(
      base({ reader: mk(), body: { credential: "x-firehose", url }, fetchImpl: cap.fetch }),
    );
    assert.equal(r.status, 403, url);
    assert.match(JSON.stringify(r.json), /path_not_allowed/, url);
    assert.equal(cap.calls.length, 0, `no upstream fetch for ${url}`);
  }
  const cap = captureFetch();
  const ok = await brokerCredentialCall(
    base({
      reader: mk(),
      body: { credential: "x-firehose", url: "https://api.x.com/2/tweets/search/v1..v2/some%20file" },
      fetchImpl: cap.fetch,
    }),
  );
  assert.equal(ok.status, 200);
  assert.equal(cap.calls.length, 1);
});

test("a disabled credential is refused even when the token still names it (live re-check)", async () => {
  const cap = captureFetch();
  const r = await brokerCredentialCall(
    base({ reader: reader({ slug: "x-firehose", enabled: false }), fetchImpl: cap.fetch }),
  );
  assert.equal(r.status, 404);
  assert.match(JSON.stringify(r.json), /credential_unavailable/);
  assert.equal(cap.calls.length, 0);
});

test("caller-supplied headers cannot override the injected auth header or smuggle others", async () => {
  const cap = captureFetch();
  await brokerCredentialCall(
    base({
      body: {
        credential: "x-firehose",
        url: "https://api.x.com/2/tweets/search/recent",
        headers: { Authorization: "Bearer ATTACKER", Host: "evil.example", Cookie: "x=y", Accept: "application/json" },
      },
      fetchImpl: cap.fetch,
    }),
  );
  const h = cap.calls[0]!.headers;
  assert.equal(h["Authorization"], `Bearer ${SECRET}`);
  assert.equal(h["Host"], undefined);
  assert.equal(h["Cookie"], undefined);
  assert.equal(h["Accept"], "application/json");
});

test("an upstream fetch error is reported generically (never leaks the URL/headers) + recorded", async () => {
  const usage = createPostgresCredentialUsageSink(testDatabaseUrl());
  const r = await brokerCredentialCall(
    base({
      usage,
      fetchImpl: async () => {
        throw new Error("ECONNREFUSED https://api.x.com with Bearer super-secret-bearer");
      },
    }),
  );
  assert.equal(r.status, 502);
  assert.match(JSON.stringify(r.json), /upstream_unreachable/);
  assert.doesNotMatch(JSON.stringify(r.json), new RegExp(SECRET));
  assert.equal((await usage.list(testTenant, { slug: "x-firehose" }))[0]!.status, "error");
});

test("a missing slug or url is a 400 bad_request", async () => {
  assert.equal(
    (await brokerCredentialCall(base({ body: { url: "https://api.x.com/2/tweets/search/x" } }))).status,
    400,
  );
  assert.equal((await brokerCredentialCall(base({ body: { credential: "x-firehose" } }))).status, 400);
});

test("actor attestation is opt-in and taken from capability claims", async (t) => {
  installPrincipalLinks({
    canonical: () => undefined,
    aliases: (id) => (id === "actor-42" ? ["provider:stable-7"] : []),
    userId: () => undefined,
    claim: () => {},
  });
  t.after(() => installPrincipalLinks(null));
  for (const actor of [undefined, false, true]) {
    const cap = captureFetch();
    const result = await brokerCredentialCall(
      base({
        claims: {
          ...claims(["x-firehose"]),
          actorId: "actor-42",
          scopeId: personalScope("actor-42"),
          audienceScopeId: personalScope("actor-42"),
        },
        reader: reader({ slug: "x-firehose", injection: actor === undefined ? {} : { actor } }),
        fetchImpl: cap.fetch,
      }),
    );
    assert.equal(result.status, 200);
    assert.equal(cap.calls[0]!.headers["x-qm-actor"], actor ? "actor-42" : undefined);
    assert.equal(
      cap.calls[0]!.headers["x-qm-actor-aliases"],
      actor ? JSON.stringify(["provider:stable-7"]) : undefined,
    );
    assert.equal(cap.calls[0]!.headers.Authorization, `Bearer ${SECRET}`);
  }
});

test("callers cannot supply an actor header even when attestation is disabled", async () => {
  for (const actor of [false, true]) {
    for (const key of ["x-qm-actor", "X-QM-Actor", "x-qm-actor-aliases", "X-QM-Actor-Aliases"]) {
      const cap = captureFetch();
      const result = await brokerCredentialCall(
        base({
          body: { credential: "x-firehose", url: "https://api.x.com/", headers: { [key]: "other-actor" } },
          reader: reader({ slug: "x-firehose", injection: { actor } }),
          fetchImpl: cap.fetch,
        }),
      );
      assert.equal(result.status, 400);
      assert.deepEqual(result.json, { error: "reserved_header", message: "actor headers are set only by the broker" });
      assert.equal(cap.calls.length, 0);
    }
  }
});

test("actor attestation fails closed for malformed identities and injection configuration", async () => {
  for (const actorId of ["", "a\r\nb", "a b", "é", "a".repeat(257)]) {
    const cap = captureFetch();
    const result = await brokerCredentialCall(
      base({
        claims: { ...claims(["x-firehose"]), actorId },
        reader: reader({ slug: "x-firehose", injection: { actor: true } }),
        fetchImpl: cap.fetch,
      }),
    );
    assert.equal(result.status, 403);
    assert.equal(cap.calls.length, 0);
    const denial = result.json as { error: string; message: string };
    assert.equal(denial.error, "invalid_actor");
    assert.match(denial.message, /1 to 256 visible ASCII characters with POST \/v1\/admin\/principal-links/);
  }
  for (const injection of [
    { actor: "yes" },
    { header: "X-QM-Actor" },
    { header: "X-QM-Actor-Aliases" },
    { headers: { "x-qm-actor-aliases": "[]" } },
    { scheme: "Bearer\n" },
  ]) {
    const cap = captureFetch();
    const result = await brokerCredentialCall(
      base({
        reader: reader({ slug: "x-firehose", injection: injection as never }),
        fetchImpl: cap.fetch,
      }),
    );
    assert.equal(result.status, 503);
    assert.equal(cap.calls.length, 0);
  }
});

test("actor-attested credentials require exact host while legacy subdomain matching remains", async () => {
  for (const actor of [false, true]) {
    const cap = captureFetch();
    const result = await brokerCredentialCall({
      tenant: testTenant,
      claims: claims(["relay"]),
      body: { credential: "relay", url: "https://child.example.test/read" },
      orgScopeId: "org:default-org",
      reader: reader({ slug: "relay", host: "example.test", injection: { actor } }),
      fetchImpl: cap.fetch,
      appBorrows: async () => true,
    });
    assert.equal(result.status, actor ? 403 : 200);
    assert.equal(cap.calls.length, actor ? 0 : 1);
  }
  const cap = captureFetch();
  const result = await brokerCredentialCall({
    tenant: testTenant,
    claims: claims(["relay"]),
    body: { credential: "relay", url: "https://example.test/read" },
    orgScopeId: "org:default-org",
    reader: reader({ slug: "relay", host: "example.test", injection: { actor: true } }),
    fetchImpl: cap.fetch,
    appBorrows: async () => true,
  });
  assert.equal(result.status, 200);
  assert.equal(cap.calls[0]!.headers["x-qm-actor"], "U1");
});

test("actor attestation rejects alternate ports before sending credentials", async () => {
  const cap = captureFetch();
  const result = await brokerCredentialCall({
    tenant: testTenant,
    claims: claims(["relay"]),
    body: { credential: "relay", url: "https://example.test:8443/read" },
    orgScopeId: "org:default-org",
    reader: reader({ slug: "relay", host: "example.test", injection: { actor: true } }),
    fetchImpl: cap.fetch,
    appBorrows: async () => true,
  });
  assert.equal(result.status, 403);
  assert.equal(cap.calls.length, 0);
});

test("an actor-attested credential answers only to its person in their own private conversation", async () => {
  const call = async (audienceScopeId: string, extra: Partial<CapabilityClaims> = {}) => {
    const cap = captureFetch();
    const result = await brokerCredentialCall(
      base({
        claims: { ...claims(["x-firehose"]), audienceScopeId, ...extra },
        reader: reader({ slug: "x-firehose", injection: { actor: true } }),
        fetchImpl: cap.fetch,
      }),
    );
    return { result, calls: cap.calls };
  };
  const refused: Array<[string, Partial<CapabilityClaims>]> = [
    ...["channel:C1", "group:G1", "team:T1", "org:default-org", personalScope("U2")].map(
      (audienceScopeId): [string, Partial<CapabilityClaims>] => [audienceScopeId, {}],
    ),
    [personalScope("system:ambient:default-org"), { actorId: "system:ambient:default-org" }],
  ];
  for (const [audienceScopeId, extra] of refused) {
    const { result, calls } = await call(audienceScopeId, extra);
    assert.equal(result.status, 403, audienceScopeId);
    assert.equal((result.json as { error: string }).error, "private_only");
    assert.equal(calls.length, 0, "nothing reaches the upstream");
  }
  const own = await call(personalScope("U1"));
  assert.equal(own.result.status, 200);
  assert.equal(own.calls[0]!.headers["x-qm-actor"], "U1");
  const published = {
    ...claims(["x-firehose"]),
    actorId: "publisher",
    scopeId: personalScope("publisher"),
    deployment: "dpl-1",
  };
  delete published.audienceScopeId;
  const appCalls = captureFetch();
  const app = await brokerCredentialCall(
    base({
      claims: published,
      reader: reader({ slug: "x-firehose", injection: { actor: true } }),
      fetchImpl: appCalls.fetch,
    }),
  );
  assert.equal(app.status, 200, "a published app's token attests its publisher");
  assert.equal(appCalls.calls[0]!.headers["x-qm-actor"], "publisher");
  const bot = await brokerCredentialCall(
    base({
      claims: { ...published, botActor: true },
      reader: reader({ slug: "x-firehose", injection: { actor: true } }),
      fetchImpl: appCalls.fetch,
    }),
  );
  assert.equal(bot.status, 403);
  assert.equal(appCalls.calls.length, 1);
  const unaddressed = claims(["x-firehose"]);
  delete unaddressed.audienceScopeId;
  const silent = captureFetch();
  const unread = await brokerCredentialCall(
    base({
      claims: unaddressed,
      reader: reader({ slug: "x-firehose", injection: { actor: true } }),
      fetchImpl: silent.fetch,
    }),
  );
  assert.equal((unread.json as { error: string }).error, "private_only", "a token with no audience never attests");
  assert.equal(silent.calls.length, 0);
  const unattested = captureFetch();
  const plain = await brokerCredentialCall(
    base({ claims: { ...claims(["x-firehose"]), audienceScopeId: "channel:C1" }, fetchImpl: unattested.fetch }),
  );
  assert.equal(plain.status, 200);
  assert.equal(unattested.calls[0]!.headers["x-qm-actor"], undefined);
});

test("an actor-attested credential set to any audience serves the person who asked in shared conversations", async () => {
  const call = async (injection: object, extra: Partial<CapabilityClaims>) => {
    const cap = captureFetch();
    const result = await brokerCredentialCall(
      base({
        claims: { ...claims(["x-firehose"]), ...extra, audienceScopeId: extra.scopeId },
        reader: reader({ slug: "x-firehose", injection }),
        fetchImpl: cap.fetch,
      }),
    );
    return {
      status: result.status,
      error: (result.json as { error?: string }).error,
      actor: cap.calls[0]?.headers["x-qm-actor"],
    };
  };
  const any = { actor: true, audience: "any" };
  assert.deepEqual(await call(any, { scopeId: "channel:C1", actAsActor: true }), {
    status: 200,
    error: undefined,
    actor: "U1",
  });
  assert.deepEqual(await call(any, { scopeId: "group:G1", actAsActor: true }), {
    status: 200,
    error: undefined,
    actor: "U1",
  });
  for (const extra of [
    { scopeId: "channel:C1" },
    { scopeId: "channel:C1", actAsActor: false },
    { scopeId: "channel:C1", actorId: "system:channel:C1", actAsActor: true },
  ])
    assert.deepEqual(await call(any, extra), { status: 403, error: "private_only", actor: undefined });
  assert.deepEqual(await call({ actor: true }, { scopeId: "channel:C1", actAsActor: true }), {
    status: 403,
    error: "private_only",
    actor: undefined,
  });
  for (const injection of [{ audience: "any" }, { actor: true, audience: "everywhere" }])
    assert.equal((await call(injection, { scopeId: "channel:C1", actAsActor: true })).status, 503);
});

test("a deployment token is refused when the credential is switched off for published apps, and audited with the app id when it is on", async () => {
  const cap = captureFetch();
  const audits: Array<{ action: string; detail?: string }> = [];
  const audit = (e: { action: string; detail?: string }) => audits.push(e);
  const asApp = { ...claims(["x-firehose"]), actorId: "publisher", deployment: "dpl-1" };
  const off = await brokerCredentialCall(
    base({
      claims: asApp,
      reader: reader({ slug: "x-firehose", deployments: false, allowedPathPrefixes: ["/2/tweets/search/"] }),
      fetchImpl: cap.fetch,
      audit,
    }),
  );
  assert.equal(off.status, 403);
  assert.equal((off.json as { error: string }).error, "not_available_to_deployments");
  assert.equal(cap.calls.length, 0, "nothing is fetched upstream");
  const on = await brokerCredentialCall(
    base({
      claims: asApp,
      reader: reader({ slug: "x-firehose", deployments: true, allowedPathPrefixes: ["/2/tweets/search/"] }),
      fetchImpl: cap.fetch,
      audit,
    }),
  );
  assert.equal(on.status, 200);
  assert.equal(cap.calls.length, 1);
  const outgrown = await brokerCredentialCall(
    base({
      claims: asApp,
      reader: reader({ slug: "x-firehose", deployments: true, allowedPathPrefixes: ["/2/tweets/search/"] }),
      fetchImpl: cap.fetch,
      audit,
      appBorrows: async (deployment, slug) => !(deployment === "dpl-1" && slug === "x-firehose"),
    }),
  );
  assert.equal(outgrown.status, 403);
  assert.equal(cap.calls.length, 1, "an app whose audience outgrew the grant fetches nothing");
  assert.deepEqual(
    audits.map((e) => [e.action, e.detail]),
    [
      ["credential.broker.denied", "not_available_to_deployments"],
      ["credential.broker.use", "deployment:dpl-1"],
      ["credential.broker.denied", "not_granted_to_app_audience"],
    ],
  );
  const agent = await brokerCredentialCall(
    base({ reader: reader({ slug: "x-firehose", deployments: false, allowedPathPrefixes: ["/2/tweets/search/"] }) }),
  );
  assert.equal(agent.status, 200, "an agent turn's token is not affected by the published-apps switch");
});

test("generic credential broker cannot bypass Composio identity binding", async () => {
  const cap = captureFetch();
  const result = await brokerCredentialCall(
    base({
      reader: reader({ slug: "x-firehose", host: "backend.composio.dev", allowedMethods: ["POST"] }),
      body: {
        credential: "x-firehose",
        method: "POST",
        url: "https://backend.composio.dev/api/v3.1/tools/execute/GMAIL_FETCH_EMAILS",
      },
      fetchImpl: cap.fetch,
    }),
  );
  assert.equal(result.status, 403);
  assert.equal(cap.calls.length, 0);
});

test("a daily cap admits that many outbound calls per UTC day, then refuses with 429 without calling out", async (t) => {
  const cap = captureFetch();
  mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 9, 16, 23, 0) });
  t.after(() => mock.timers.reset());
  const usage = createPostgresCredentialUsageSink(testDatabaseUrl());
  const capped = base({
    fetchImpl: cap.fetch,
    usage,
    reader: reader({ slug: "x-firehose", allowedPathPrefixes: ["/2/"], maxRequestsPerDay: 2 }),
  });
  assert.equal((await brokerCredentialCall(capped)).status, 200);
  assert.equal(
    (await brokerCredentialCall({ ...capped, body: { ...capped.body, url: "https://evil.example/" } })).status,
    403,
  );
  assert.equal((await brokerCredentialCall(capped)).status, 200);
  const refused = await brokerCredentialCall(capped);
  assert.equal(refused.status, 429);
  assert.equal((refused.json as { error: string }).error, "daily_cap_reached");
  assert.equal(cap.calls.length, 2);

  mock.timers.setTime(Date.UTC(2026, 9, 17, 0, 1));
  assert.equal((await brokerCredentialCall(capped)).status, 200);
  assert.equal(cap.calls.length, 3);
});

test("a capped credential refuses closed when no usage ledger can count its calls", async (t) => {
  const capped = { reader: reader({ slug: "x-firehose", allowedPathPrefixes: ["/2/"], maxRequestsPerDay: 3 }) };
  assert.equal((await brokerCredentialCall(base(capped))).status, 503);
  const log = t.mock.method(console, "error", () => {});
  const usage = createPostgresCredentialUsageSink(testDatabaseUrl());
  t.mock.method(usage, "admitDailyCall", async () => {
    throw new TypeError("private failure", { cause: new Error("private cause") });
  });
  assert.equal((await brokerCredentialCall(base({ ...capped, usage }))).status, 503);
  const output = JSON.stringify(log.mock.calls.map((c) => c.arguments));
  assert.match(output, /TypeError/);
  assert.doesNotMatch(output, /private/);
});

test("realBrokerFetch uses publicFetch and refuses private addresses before connecting", async (t) => {
  let tcpHits = 0;
  const sock = createNetServer((s) => {
    tcpHits++;
    s.destroy();
  });
  sock.listen(0, "127.0.0.1");
  await once(sock, "listening");
  t.after(() => sock.close());
  const port = (sock.address() as AddressInfo).port;
  for (const host of ["127.0.0.1", "localhost"]) {
    const res = await brokerCredentialCall(
      base({
        reader: reader({ slug: "x-firehose", host, allowedPathPrefixes: ["/"] }),
        body: { credential: "x-firehose", method: "GET", url: `https://${host}:${port}/secret` },
        fetchImpl: realBrokerFetch,
      }),
    );
    assert.equal(res.status, 403, host);
    assert.equal((res.json as { error: string }).error, "host_not_allowed");
    assert.match((res.json as { message: string }).message, /PRIVATE_NETWORK_ALLOWED_ORIGINS/);
  }
  const conn = await brokerConnectorCall({
    claims: { ...claims([]), deployment: "d1" },
    body: { connector: "localhost", method: "GET", url: "https://localhost/v1/data" },
    loadApp: async () => ({
      id: "d1",
      createdBy: "U1",
      ownerScopeId: personalScope("U1"),
      currentVersion: 1,
      versions: [],
      endpoint: null,
      status: "running",
      connectors: ["localhost"],
    }),
    tokens: { connectorAccessToken: async () => "tok" } as never,
    fetchImpl: realBrokerFetch,
  });
  assert.equal(conn.status, 403);
  assert.equal((conn.json as { error: string }).error, "host_not_allowed");
  assert.equal(tcpHits, 0);
  const withUserinfo = new URL("https://api.x.com/2/tweets/search/recent");
  withUserinfo.username = "u";
  withUserinfo.password = "p";
  const userinfo = await brokerCredentialCall(
    base({
      body: { credential: "x-firehose", method: "GET", url: withUserinfo.toString() },
      fetchImpl: captureFetch().fetch,
    }),
  );
  assert.equal(userinfo.status, 403);
  assert.equal((userinfo.json as { error: string }).error, "scheme_not_allowed");
  const multiline = ["val1", "val2", ""].join("\n");
  const audited: string[] = [];
  const badSecret = await brokerCredentialCall(
    base({
      reader: reader({
        slug: "x-firehose",
        secret: multiline,
        injection: { header: "X-Api-Key", scheme: "" },
        allowedPathPrefixes: ["/2/"],
      }),
      fetchImpl: realBrokerFetch,
      audit: (e) => audited.push(e.detail ?? ""),
    }),
  );
  assert.equal(badSecret.status, 502);
  assert.equal(audited.length, 1);
  assert.match(audited[0]!, /redacted/);
  assert.doesNotMatch(audited[0]!, /val1|val2/);
  const connAudited: string[] = [];
  const badConn = await brokerConnectorCall({
    claims: { ...claims([]), deployment: "d1" },
    body: { connector: "api.example.com", method: "GET", url: "https://api.example.com/v1/data" },
    loadApp: async () => ({
      id: "d1",
      createdBy: "U1",
      ownerScopeId: personalScope("U1"),
      currentVersion: 1,
      versions: [],
      endpoint: null,
      status: "running",
      connectors: ["api.example.com"],
    }),
    tokens: { connectorAccessToken: async () => "conn-part1\nconn-part2\n" } as never,
    fetchImpl: realBrokerFetch,
    audit: (e) => connAudited.push(e.detail ?? ""),
  });
  assert.equal(badConn.status, 502);
  assert.equal(connAudited.length, 1);
  assert.match(connAudited[0]!, /redacted/);
  assert.doesNotMatch(connAudited[0]!, /conn-part1|conn-part2/);
});

test("an armed turn merges through the broker only the head core cleared", async () => {
  const cleared = "a".repeat(40);
  const from = "c".repeat(40);
  const reviews = clearedReview(cleared, from);
  const audited: (string | undefined)[] = [];
  const call = (slug: string, method: string, url: string, body: string | undefined, armed = true) => {
    const cap = captureFetch(JSON.stringify(githubPull(cleared, from)));
    return brokerCredentialCall(
      base({
        claims: { ...claims([slug]), ...(armed ? { autoPilot: true as const } : {}) },
        body: { credential: slug, method, url, ...(body ? { body } : {}) },
        reader: reader({ slug, host: new URL(url).hostname, allowedMethods: ["GET", "POST", "PUT", "DELETE"] }),
        fetchImpl: cap.fetch,
        reviews,
        audit: (e) => audited.push(e.detail),
      }),
    ).then((r) => ({ status: r.status, fetched: cap.calls.length }));
  };
  const rest = (head: string) =>
    [
      ["github", "PUT", "https://api.github.com/repos/o/r/pulls/7/merge", JSON.stringify({ sha: head })],
      ["github", "PUT", "https://api.github.com/repos/o/r/pulls/7/%6Derge", JSON.stringify({ sha: head })],
    ] as const;
  const ok = { status: 200, fetched: 1 };
  const held = { status: 403, fetched: 0 };
  for (const [slug, method, url, body] of rest(cleared)) {
    assert.deepEqual(await call(slug, method, url, body), { ...ok, fetched: 2 }, url);
  }
  for (const [slug, method, url, body] of rest("b".repeat(40))) {
    assert.deepEqual(await call(slug, method, url, body), held, url);
    assert.deepEqual(await call(slug, method, url, body, false), ok, `${url} unarmed`);
  }
  const graphql = JSON.stringify({
    query: `mutation { mergePullRequest(input: {pullRequestId: "P", expectedHeadOid: "${cleared}"}) { clientMutationId } }`,
  }).replace("mergeP", "merge\\u0050");
  for (const [method, url, body] of [
    ["PUT", "https://api.github.com/repos/o/r/pulls/7/merge", "{}"],
    ["POST", "https://api.github.com/repos/o/r/merges", JSON.stringify({ base: "main", head: "x" })],
    ["POST", "https://api.github.com/graphql", graphql],
    ["PUT", "https://api.github.com/repos/o/r/contents/a.md", JSON.stringify({ message: "m", content: "" })],
    ["POST", "https://api.github.com/repos/o/r/git/refs", JSON.stringify({ ref: "refs/heads/x", sha: cleared })],
  ] as const)
    assert.deepEqual(await call("github", method, url, body), held, `${url} ${body}`);
  const gitlab = "https://gitlab.com/api/v4/projects/1";
  for (const [method, url, body] of [
    ["PUT", `${gitlab}/merge_requests/2/merge?sha=${cleared}`, undefined],
    ["PUT", `${gitlab}/merge_requests/2/merge.json`, JSON.stringify({ sha: cleared })],
    ["POST", `${gitlab}/merge_trains/merge_requests/2`, "{}"],
    ["POST", `${gitlab}/merge_requests/2/notes`, '{"body":"done\\n/Merge "}'],
    ["PUT", `${gitlab}/issues/2`, '{"features":{"description":{"text":["/merge"]}}}'],
    ["POST", `${gitlab}/merge_requests/2/notes?body=/merge`, "{}"],
    ["POST", `${gitlab}/merge_requests/2/notes`, "body=/merge"],
    ["PUT", `${gitlab}/merge_requests/2/packages`, "body=/merge"],
    ["PUT", "https://gitlab.com/api%2Fv4/projects/g%2Fp/merge_requests/2/merge", "{}"],
    ["PUT", "https://gitlab.com/api/v4/projects%252F1/merge_requests/2/merge", "{}"],
    ["PUT", "https://gitlab.com/api/v4/projects//1/merge_requests/2/merge", "{}"],
    ["POST", "https://gitlab.com/%2F/api/v4/%2F/projects/1/repository%2Fcommits", "{}"],
    ["POST", `${gitlab}/merge_requests/2/approve`, "{}"],
    ["POST", `${gitlab}/repository/commits`, "{}"],
    ["PUT", `${gitlab}/merge_requests/2/rebase`, "{}"],
    ["POST", `${gitlab}/merge_requests/2/notes`, '{"body":"/rebase"}'],
    ["PUT", "https://gitlab.com/api/v4/suggestions/5/apply", "{}"],
    ["PUT", "https://gitlab.com/api/v4/suggestions/batch_apply", '{"ids":[5]}'],
    ["POST", `${gitlab}/releases`, '{"tag_name":"v1","ref":"main"}'],
    ["POST", `${gitlab}/repository/commits/a%2Fcomments/cherry_pick`, '{"branch":"main"}'],
    ["POST", `${gitlab}/repository/commits/a/revert?dry_run=false`, '{"branch":"main","dry_run":true}'],
    ["DELETE", `${gitlab}/repository/files/branches`, '{"branch":"main"}'],
    ["POST", `${gitlab}/repository/files/graphql`, '{"branch":"main"}'],
    ["PUT", `${gitlab}/repository/files/a%2Fgraphql.ts`, '{"branch":"main"}'],
    ["POST", `${gitlab}/repository/commits/${cleared}/comments`, '{"note":"/tag v1"}'],
    ["POST", "https://gitlab.com/api/v4/projects/user/7", '{"merge_requests_template":"/merge"}'],
    ["PUT", `${gitlab}/repository/commits/${cleared}/discussions/d1/notes/3`, '{"body":"/tag v1"}'],
    ["POST", `${gitlab}/access_tokens`, "{}"],
    ["POST", `${gitlab}/deploy_tokens`, "{}"],
    ["POST", `${gitlab}/deploy_keys.json`, "{}"],
    ["POST", "https://gitlab.com/api/v4/user/keys", "{}"],
    ["POST", "https://gitlab.com/api/v4/mcp", '{"method":"tools/call","params":{"name":"accept_merge_request"}}'],
    ["POST", "https://gitlab.com/api/v4/groups/1/service_accounts/2/personal_access_tokens/3/rotate", undefined],
    ["POST", "https://gitlab.com/api/graphql", "query=%6Dutation"],
  ] as const)
    assert.deepEqual(await call("gitlab", method, url, body), held, `${url} ${body}`);
  assert.deepEqual(await call("gitlab", "POST", `${gitlab}/merge_requests/2/notes`, '{"body":"see a/merge"}'), ok);
  assert.deepEqual(await call("gitlab", "POST", `${gitlab}/releases`, '{"tag_name":"v1"}'), ok);
  assert.deepEqual(await call("gitlab", "PUT", "https://registry.gitlab.com/v2/g/r/manifests/v1", "layers"), ok);
  assert.deepEqual(await call("gitlab", "PUT", `${gitlab}/packages/generic/app/1.0/a.txt?status=hidden`, "/merge"), ok);
  const commit = `${gitlab}/repository/commits/${cleared}`;
  for (const path of ["comments", "discussions", "discussions/d1/notes/3"])
    assert.deepEqual(await call("gitlab", "PUT", `${commit}/${path}`, '{"note":"x"}'), ok);
  for (const path of [`commits/${cleared}/discussions/d1/notes/3`, "branches/old%2Fone", "tags/v1"])
    assert.deepEqual(await call("gitlab", "DELETE", `${gitlab}/repository/${path}`, undefined), ok);
  for (const action of ["cherry_pick", "revert"])
    assert.deepEqual(await call("gitlab", "POST", `${commit}/${action}`, '{"branch":"main","dry_run":true}'), ok);
  assert.match(
    audited.findLast(Boolean)!,
    /^auto_pilot_merge_held: .* may only read GitHub and GitLab through GraphQL/,
  );
  assert.deepEqual(await call("gitlab", "DELETE", `${gitlab}/access_tokens/3`, undefined), ok);
  for (const name of ["MONKEYS", "repository"])
    assert.deepEqual(await call("gitlab", "PUT", `${gitlab}/variables/${name}`, '{"description":"/merge"}'), ok);
  assert.deepEqual(await call("github", "POST", "https://api.github.com/graphql?a=b", "{ viewer { login } }"), ok);
  assert.deepEqual(
    await call("github", "POST", "https://api.github.com/graphql", '{"query":"{ viewer { login } }"}'),
    ok,
  );
  assert.deepEqual(await call("linear", "POST", "https://api.linear.app/graphql", '{"query":"mutation { a }"}'), ok);
  assert.deepEqual(callerHeaders({ "Content-Type": "text/plain", Accept: "text/html" }, true), {
    "content-type": "application/json",
    Accept: "text/html",
  });
});

const pendingCheck = { ...check(), status: "IN_PROGRESS", conclusion: null };

test("full autonomy mode merges a needs-human or waived review, but not open findings, no review or failing checks", async () => {
  const [sha, from] = ["a".repeat(40), "c".repeat(40)];
  const accepted = (await clearedReview(sha, from).get(sha))!;
  const finding = { where: "a.ts:1", guardrail: "SC", severity: "high", why: "w", fix: "f" };
  const flagged = { ...accepted, verdict: "request-changes" as const, findings: [finding] };
  const waived = { ...flagged, waivers: [{ finding: findingText(finding), reason: "wrong", by: "U1", at: 0 }] };
  const merge = async (record: ReviewRecord | null, fullAutonomy: boolean, conclusion?: string) => {
    const pull = githubPull(sha, from);
    if (conclusion) pull.data.repository.pullRequest.statusCheckRollup = rollup(sha, check(conclusion));
    const fetchImpl = captureFetch(JSON.stringify(pull)).fetch;
    return (
      await brokerCredentialCall(
        base({
          ...reviewedMerge(sha, from),
          reviews: { get: async () => record },
          fullAutonomy: async () => fullAutonomy,
          fetchImpl,
        }),
      )
    ).status;
  };
  const sensitive = { ...accepted, tier: { decision: "needs-human" as const, reason: "login" } };
  for (const record of [sensitive, waived]) {
    assert.equal(await merge(record, true), 200);
    assert.equal(await merge(record, false), 403);
    assert.equal(await merge(record, true, "FAILURE"), 403);
  }
  assert.equal(await merge(flagged, true), 403);
  assert.equal(await merge(null, true), 403);
});
const reviewedMerge = (sha: string, from: string, threadRef?: string) => ({
  claims: { ...claims(["github"]), autoPilot: true as const, threadRef },
  body: {
    credential: "github",
    method: "PUT",
    url: "https://api.github.com/repos/o/r/pulls/7/merge",
    body: JSON.stringify({ sha }),
  },
  reader: reader({ slug: "github", host: "api.github.com", allowedMethods: ["GET", "POST", "PUT"] }),
  reviews: clearedReview(sha, from),
});

async function scheduledWatch(watchSubmitSha?: string, schedule: CronSchedule = { firstFireAt: Date.now() }) {
  const store = createCronStore(testMap(), { fires: createPostgresCronFireStore(testDatabaseUrl()) });
  const watch = await store.create({
    action: "Check",
    owner: "U1",
    createdBy: "U1",
    ownerScopeId: personalScope("U1"),
    sessionRef: "chat",
    watchKey: "github.com/o/r#7",
    watchSubmitSha,
    schedule,
  });
  return { store, watch };
}

test("a scheduled merge waits for green CI and writes once even on concurrent retries or timeout", async () => {
  const sha = "a".repeat(40),
    from = "c".repeat(40);
  const first = await scheduledWatch(sha);
  const run = async ({ store, watch }: typeof first, state?: "pending" | "queue" | "timeout") => {
    const pull = githubPull(sha, from, state === "queue");
    if (state === "pending") pull.data.repository.pullRequest.statusCheckRollup = rollup(sha, pendingCheck);
    const cap = captureFetch(JSON.stringify(pull));
    const result = await brokerCredentialCall(
      base({
        ...reviewedMerge(sha, from, `cron:${watch.id}:fire:${watch.nextFireAt}`),
        fetchImpl: async (url, init) => {
          const result = await cap.fetch(url, init);
          if (state === "timeout" && init.method === "PUT") throw new Error("timeout");
          return result;
        },
        scheduledSubmission: async (id, target, mode) => {
          assert.equal(id, watch.id);
          assert.equal(target.number, 7);
          return (await store.admitWatchWrite(watch, mode)) || "held";
        },
      }),
    );
    if (state === "pending") assert.match(JSON.stringify(result.json), /IN_PROGRESS/);
    return [result.status, cap.calls.map((call) => call.method)];
  };
  const held = [403, ["POST"]];
  assert.deepEqual(await run(await scheduledWatch()), held);
  const stopped = await scheduledWatch(sha);
  await stopped.store.setEnabled(stopped.watch.id, false);
  assert.deepEqual(await run(stopped), held);
  assert.deepEqual(await run(first, "queue"), held);
  assert.equal((await first.store.get(first.watch.id))?.directMergeClaimed, undefined);
  const raced = await Promise.all([run(first, "timeout"), run(first, "timeout")]);
  assert.deepEqual(raced.sort(), [held, [502, ["POST", "PUT"]]]);
  assert.deepEqual(await run(first), held);
  const { store, watch } = await scheduledWatch(sha, { everyMs: 60_000, until: Date.now() + 180_000 });
  assert.deepEqual(await run({ store, watch }, "pending"), held);
  await store.markFired(watch, watch.nextFireAt!);
  const next = async () => run({ store, watch: (await store.get(watch.id))! });
  assert.deepEqual(await next(), [200, ["POST", "PUT"]]);
  assert.deepEqual(await next(), held);
});

test("an armed merge is held with GitHub's reason unless the pull request is open at the reviewed head and base", async () => {
  const head = "a".repeat(40);
  const from = "c".repeat(40);
  const merge = async (pull: Record<string, unknown> | number, mergeBase = from, revision = "current") => {
    const urls: string[] = [];
    const fetchImpl: BrokerFetch = async (url) => {
      urls.push(url);
      const reply = (status: number, body: unknown) => ({
        status,
        contentType: "application/json",
        text: async () => JSON.stringify(body),
      });
      if (typeof pull === "number" && !url.endsWith("/merge")) return reply(pull, { message: "Not Found" });
      return reply(200, url.includes("/compare/") ? { merge_base_commit: { sha: mergeBase } } : pull);
    };
    const result = await brokerCredentialCall(
      base({ ...reviewedMerge(head, from), fetchImpl, approvalRevision: async () => revision }),
    );
    return {
      merged: urls.some((url) => url.endsWith("/merge")),
      message: String((result.json as { message?: string }).message ?? ""),
    };
  };
  const pr = githubPull(head, from);
  const advanced = githubPull(head, "d".repeat(40));
  assert.equal((await merge(pr)).merged, true);
  assert.equal((await merge(advanced)).merged, true);
  assert.equal((await merge(pr, from, "changed")).merged, false);
  const withFields = (fields: object) => ({
    data: { repository: { pullRequest: { ...pr.data.repository.pullRequest, ...fields } } },
  });
  const checks = (...nodes: object[]) => withFields({ statusCheckRollup: rollup(head, ...nodes) });
  const failure = check("FAILURE");
  assert.equal((await merge(checks(failure, check("SUCCESS", 2)))).merged, true);
  assert.equal((await merge(checks(check("SUCCESS", 1, "build", 2), failure))).merged, true);
  const holds: Array<[Record<string, unknown> | number, RegExp, string?]> = [
    [checks(pendingCheck), /IN_PROGRESS/],
    [checks(check(), check("FAILURE", 2)), /FAILURE/],
    [checks(failure, check("SUCCESS", 2, "other")), /FAILURE/],
    [
      checks(
        check("FAILURE", 1, "build", 1, "workflow_dispatch"),
        check("SUCCESS", 2, "build", 1, "workflow_dispatch"),
      ),
      /FAILURE/,
    ],
    [checks(failure, check("SKIPPED", 2), check("SUCCESS", 2, "other")), /FAILURE/],
    [checks(check(), { __typename: "StatusContext", state: "PENDING", context: "external" }), /PENDING/],
    [checks(check("SKIPPED")), /no passing checks/],
    [checks(), /no passing checks/],
    [withFields({ statusCheckRollup: rollup(from, check()) }), /c{40}/],
    [withFields({ statusCheckRollup: null }), /unavailable/],
    [withFields({ mergeStateStatus: "BLOCKED" }), /BLOCKED/],
    [withFields({ reviewThreads: null }), /review threads/],
    [withFields({ reviewThreads: { nodes: [{ isResolved: false }], pageInfo: { hasNextPage: false } } }), /unresolved/],
    [advanced, /diverges from e{40}, but QM reviewed the diff from c{40}/, "e".repeat(40)],
    [{ ...pr, errors: [{ message: "queue unavailable" }] }, /queue unavailable/],
    [githubPull("f".repeat(40), from), /got OPEN at f{40}/],
    [404, /could not read pull request 7: HTTP 404: .*Not Found/],
  ];
  for (const [pull, why, mergeBase] of holds) {
    const held = await merge(pull, mergeBase);
    assert.equal(held.merged, false, String(why));
    assert.match(held.message, why);
  }
});

test("a reviewed GitLab merge request merges or joins the train only when every gate passes", async () => {
  const sha = "a".repeat(40);
  const from = "c".repeat(40);
  const project = "https://gitlab.com/api/v4/projects/g%2Fsub%2Fr";
  const merge = async (
    fields: object,
    {
      trains = false,
      mergeBase = from,
      url = `${project}/merge_requests/7/merge`,
      status = "mergeable",
      reviewed = "gitlab.com/g/sub/r",
      reviews = clearedReview(sha, from, reviewed),
      asked = {},
    },
  ) => {
    const writes: string[] = [];
    const result = await brokerCredentialCall(
      base({
        ...reviewedMerge(sha, from),
        body: { credential: "github", method: "PUT", url, body: JSON.stringify({ sha, ...asked }) },
        reader: reader({ slug: "github", host: "gitlab.com", allowedMethods: ["GET", "POST", "PUT"] }),
        reviews,
        fetchImpl: async (path, init) => {
          let answer: object = { merge_method: "ff", merge_trains_enabled: trains };
          if (path === `${project}/merge_requests/7`) answer = { detailed_merge_status: status };
          else if (path.endsWith("/graphql")) answer = gitlabMergeRequest(sha, fields);
          else if (path.includes("/commits/"))
            answer = {
              parent_ids: { 1: [from, sha], 2: [from, from], 3: [sha], 4: ["b".repeat(40), sha] }[path.at(-1)!],
            };
          else if (path.includes("/merge_base?")) answer = { id: mergeBase };
          else if (path.includes("/compare?")) answer = { diffs: [], compare_timeout: true };
          else if (init.method !== "GET") writes.push(`${init.method} ${path.slice(project.length)} ${init.body}`);
          return {
            status: init.method === "POST" && trains && writes.length ? 201 : 200,
            text: async () => JSON.stringify(answer),
          };
        },
      }),
    );
    return { writes, answer: JSON.stringify(result.json), result };
  };
  assert.deepEqual((await merge({}, {})).writes, [`PUT /merge_requests/7/merge {"sha":"${sha}"}`]);
  const ran = (digit: string, mergeRequestEventType = "MERGED_RESULT") => ({
    headPipeline: { status: "SUCCESS", sha: digit.repeat(40), mergeRequestEventType },
  });
  const train = await merge({ detailedMergeStatus: "NEED_REBASE", ...ran("1") }, { trains: true });
  assert.deepEqual(train.writes, [`POST /merge_trains/merge_requests/7 {"sha":"${sha}"}`]);
  assert.match(train.answer, /"status":202.*queued/);
  const untiered = async (id: string) => ({
    ...(await clearedReview(sha, from, "gitlab.com/g/sub/r").get(id))!,
    tier: undefined,
  });
  const { result } = await merge({}, { reviews: { get: untiered } as never });
  assert.match(
    JSON.stringify(await result.changesAt!({ ...result.mergeConsent!, sha, from })),
    /compare_timeout: true/,
  );
  const discussions = (node: object, hasNextPage = false) => ({
    discussions: { nodes: [node], pageInfo: { hasNextPage } },
  });
  for (const [fields, why, options] of [
    [{ diffHeadSha: "f".repeat(40) }, /got opened at f{40}/],
    [{ state: "merged" }, /got merged/],
    [{ draft: true }, /draft/],
    [{ headPipeline: { status: "FAILED" } }, /pipeline .* is FAILED/],
    [{ headPipeline: { status: "RUNNING" } }, /pipeline .* is RUNNING/],
    [{ headPipeline: null }, /pipeline .* is missing/],
    [ran("1", "DETACHED"), /pipeline ran on 1{40}, not on/],
    [ran("2"), /pipeline ran on 2{40}, not on/],
    [ran("3"), /pipeline ran on 3{40}, not on/],
    [ran("4"), /merge into b{40}, which is not on main/],
    [{ approvalsLeft: 1 }, /approvals are missing/],
    [{ approvalsLeft: null }, /approvals are missing/],
    [discussions({ resolvable: true, resolved: false }), /unresolved discussions/],
    [discussions({ resolvable: false }, true), /incomplete discussions/],
    [{ detailedMergeStatus: "NEED_REBASE" }, /NEED_REBASE/],
    [{}, /still working out whether it can merge \(checking\).*send the merge again/, { status: "checking" }],
    [{ mergeTrainCar: { id: "car" } }, /already on a merge train/],
    [{ autoMergeEnabled: true }, /already on a merge train/],
    [{}, /diverges from e{40}/, { mergeBase: "e".repeat(40) }],
    [{}, /not gitlab.com\/g\/other/, { url: `${project.replace("sub%2Fr", "other")}/merge_requests/7/merge` }],
    [{}, /URL-encoded project path/, { url: "https://gitlab.com/api/v4/projects/12/merge_requests/7/merge" }],
    [{}, /for g\/sub\/r, not gitlab.com\/g\/sub\/r/, { reviewed: "g/sub/r" }],
    [{}, /only the reviewed sha/, { asked: { auto_merge: true } }],
  ] as [object, RegExp, Parameters<typeof merge>[1]?][]) {
    const held = await merge(fields, options ?? {});
    assert.deepEqual(held.writes, [], String(why));
    assert.match(held.answer, why);
  }
});

test("marking a reviewed draft ready is a separate GitHub write, not a merge or enqueue", async () => {
  const sha = "a".repeat(40);
  const from = "b".repeat(40);
  const pull = githubPull(sha, from, true);
  const pr = Object.assign(pull.data.repository.pullRequest, {
    isDraft: true,
    autoMergeRequest: null,
    mergeStateStatus: "DRAFT",
  });
  const writes: unknown[] = [];
  let returnedHead = sha;
  const ready = () =>
    brokerCredentialCall(
      base({
        body: {
          credential: "github",
          method: "POST",
          url: "https://api.github.com/repos/o/r/pulls/7/ready",
          body: JSON.stringify({ sha, pullRequestId: "ignored" }),
        },
        claims: { ...claims(["github"]), autoPilot: true },
        reader: reader({ slug: "github", host: "api.github.com", allowedMethods: ["POST"] }),
        reviews: clearedReview(sha, from),
        fetchImpl: async (url, init) => {
          assert.equal(url, "https://api.github.com/graphql");
          const { query, variables } = JSON.parse(init.body!);
          if (query.startsWith("query")) return { status: 200, text: async () => JSON.stringify(pull) };
          writes.push(variables.input);
          const pullRequest = { id: pr.id, isDraft: false, headRefOid: returnedHead };
          return {
            status: 200,
            text: async () => JSON.stringify({ data: { markPullRequestReadyForReview: { pullRequest } } }),
          };
        },
      }),
    );
  const held = async (reason: RegExp) => {
    const result = await ready();
    assert.equal(result.status, 403);
    assert.match((result.json as { message: string }).message, reason);
  };
  pr.headRefOid = from;
  await held(/expected open draft/);
  pr.headRefOid = sha;
  pr.isInMergeQueue = true;
  await held(/while queued/);
  pr.isInMergeQueue = false;
  Object.assign(pr, { autoMergeRequest: { enabledAt: "2026-01-01T00:00:00Z" } });
  await held(/auto-merge enabled/);
  Object.assign(pr, { autoMergeRequest: undefined });
  await held(/did not confirm/);
  pr.autoMergeRequest = null;
  assert.deepEqual(writes, []);
  assert.equal((await ready()).status, 200);
  assert.deepEqual(writes, [{ pullRequestId: pr.id }]);
  returnedHead = from;
  assert.equal((await ready()).status, 502);
});

test("the broker queues a reviewed PR on a required queue without issuing a direct merge or accepting caller GraphQL", async () => {
  const sha = "a".repeat(40);
  const from = "b".repeat(40);
  const url = "https://api.github.com/repos/o/r/pulls/7/merge";
  const graphql = "https://api.github.com/graphql";
  const writes: string[] = [];
  const errors = [{ message: "The pull request head changed before it could be enqueued." }];
  let currentHead = sha;
  let state = "OPEN";
  let isInMergeQueue = false;
  let pending = false;
  let secondPage = false;
  let queueAnswer: unknown = { data: { enqueuePullRequest: { mergeQueueEntry: { id: "entry" } } } };
  const fetchImpl: BrokerFetch = async (target, init) => {
    const reply = (status: number, data: unknown) => ({ status, text: async () => JSON.stringify(data) });
    assert.equal(target, graphql);
    assert.equal(init.method, "POST");
    const sent = JSON.parse(init.body!);
    if (sent.query.startsWith("query")) {
      const { after, checksAfter, gate, ...target } = sent.variables;
      assert.deepEqual(target, { owner: "o", repo: "r", number: 7 });
      if (after) assert.equal(after, "next");
      assert.ok(sent.query.includes("isMergeQueueEnabled"));
      const response = githubPull(currentHead, from, true);
      const pr = response.data.repository.pullRequest;
      Object.assign(pr, { state, isInMergeQueue });
      if (pending && gate) {
        if (checksAfter) pr.statusCheckRollup = rollup(currentHead, check("FAILURE", 2));
        else Object.assign(pr.statusCheckRollup.contexts.pageInfo, { hasNextPage: true, endCursor: "checks" });
      }
      if (secondPage && gate) {
        if (after) Object.assign(pr.reviewThreads, { nodes: [{ isResolved: false }] });
        else Object.assign(pr.reviewThreads.pageInfo, { hasNextPage: true, endCursor: "next" });
      }
      return reply(200, response);
    }
    writes.push(target);
    assert.ok(sent.query.includes("enqueuePullRequest(input: $input)"));
    assert.deepEqual(sent.variables, { input: { pullRequestId: "pr-from-github", expectedHeadOid: sha } });
    return reply(200, queueAnswer);
  };
  const merge = reviewedMerge(sha, from);
  const options = base({
    ...merge,
    body: { ...merge.body, body: JSON.stringify({ sha, jump: true, pullRequestId: "fake" }) },
    fetchImpl,
  });
  for (const approvalRevision of [
    async () => "different",
    async () => {
      throw new Error("offline");
    },
  ]) {
    const result = await brokerCredentialCall({ ...options, approvalRevision });
    assert.equal(result.status, 403);
    assert.match(JSON.stringify(result.json), /approval policy/);
    assert.equal(result.mergeConsent, undefined);
  }
  assert.equal(writes.length, 0);
  const requiresConsent = {
    get: async (head: string) => {
      const review = await options.reviews!.get(head);
      return review ? { ...review, tier: undefined } : review;
    },
  };
  const held = await brokerCredentialCall({ ...options, reviews: requiresConsent });
  assert.deepEqual(held.mergeConsent, { host: "github.com", owner: "o", repo: "r", number: 7, sha, from });
  const queue = (current = true) =>
    brokerCredentialCall({
      ...options,
      reviews: requiresConsent,
      approvedMerge: async () =>
        current ? true : { refusal: { error: "auto_pilot_merge_held", message: "withdrawn" } },
    });
  const upstream = async () => {
    const result = (await queue()).json as { status: number; body: string };
    return { status: result.status, body: JSON.parse(result.body) };
  };
  pending = true;
  assert.equal((await queue()).status, 403);
  pending = false;
  secondPage = true;
  assert.match(JSON.stringify((await queue()).json), /unresolved/);
  secondPage = false;
  currentHead = "c".repeat(40);
  assert.equal((await queue()).status, 403);
  currentHead = sha;
  assert.equal((await brokerCredentialCall({ ...options, reviews: undefined })).status, 403);
  for (const body of [
    {
      ...options.body,
      method: "POST",
      url: graphql,
      body: JSON.stringify({ query: "mutation { enqueuePullRequest }" }),
    },
    { ...options.body, url: url.replace("/o/", "/other/") },
  ]) {
    assert.equal((await brokerCredentialCall({ ...options, body })).status, 403);
  }
  const restricted = reader({
    slug: "github",
    host: "api.github.com",
    allowedMethods: ["GET", "PUT", "POST"],
    allowedPathPrefixes: ["/repos/o/r"],
  });
  assert.equal((await brokerCredentialCall({ ...options, reader: restricted })).status, 403);
  assert.equal((await queue(false)).status, 403);
  const scheduled = async (until: number) => {
    const { store, watch } = await scheduledWatch(sha, { firstFireAt: Date.now(), everyMs: 60000, until });
    const result = await brokerCredentialCall({
      ...options,
      claims: { ...options.claims, threadRef: `cron:${watch.id}:fire:123` },
      scheduledSubmission: async (_id, _target, mode) => (await store.admitWatchWrite(watch, mode)) || "held",
    });
    assert.equal((await store.get(watch.id))?.directMergeClaimed, undefined);
    return result;
  };
  assert.equal((await scheduled(Date.now() + 30000)).status, 403);
  assert.deepEqual(writes, []);
  assert.equal(((await scheduled(Date.now() + 120000)).json as { status: number }).status, 202);
  assert.deepEqual(writes.splice(0), [graphql]);
  assert.deepEqual(await upstream(), { status: 202, body: { merged: false, state: "queued", entryId: "entry" } });
  const status = async () => {
    const result = await brokerCredentialCall({
      ...options,
      body: { credential: "github", method: "GET", url, mergeStatusFor: sha },
    });
    return JSON.parse((result.json as { body: string }).body);
  };
  isInMergeQueue = true;
  assert.deepEqual(await status(), { merged: false, state: "queued", head: sha });
  isInMergeQueue = false;
  assert.equal((await status()).state, "not_queued");
  state = "MERGED";
  assert.deepEqual(await status(), { merged: true, state: "merged", head: sha });
  currentHead = "c".repeat(40);
  assert.deepEqual(await status(), { merged: false, state: "head_changed", head: currentHead });
  currentHead = sha;
  state = "OPEN";
  queueAnswer = { errors };
  assert.deepEqual(await upstream(), { status: 422, body: queueAnswer });
  queueAnswer = { data: { enqueuePullRequest: { mergeQueueEntry: null } } };
  assert.deepEqual(await upstream(), { status: 502, body: queueAnswer });
  assert.deepEqual(writes, [graphql, graphql, graphql]);
});
