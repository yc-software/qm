import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer as createHttpServer } from "node:http";
import type { AddressInfo, Server } from "node:net";
import { createInsecureTestServer } from "../src/api/server.ts";
import { scopeId } from "../src/types.ts";
import { companyTest } from "./support/app-handle.ts";
import { testCore } from "./support/build-app.ts";
import { httpGet, testDeployApp } from "./support/deploy-service.ts";

const subdomainDeps = {
  deployAppsDomain: "apps.example.com",
  deployGateSecret: "gate-secret",
  deployAppsSessionSecret: "portal-session-secret",
  deployAppsLoginUrl: "https://portal.example.com",
};

async function fixture(
  deps: Partial<Parameters<typeof createInsecureTestServer>[1]>,
  upstreamContentType = "text/html; charset=utf-8",
  upstreamHeaders: Record<string, string> = {},
) {
  const upstream = createHttpServer((_req, res) => {
    res.writeHead(200, { "content-type": upstreamContentType, ...upstreamHeaders });
    res.end("UPSTREAM OK");
  });
  upstream.listen(0);
  const app = testDeployApp((upstream.address() as AddressInfo).port);
  await app.deploy({
    ownerScopeId: scopeId("personal", "alice@example.com"),
    createdBy: "alice@example.com",
    entrypoint: "x",
    files: [],
    name: "mysite",
  });
  const server = createInsecureTestServer(app, { ...testCore(), ...deps });
  server.listen(0);
  const port = (server.address() as AddressInfo).port;
  const close = async () => {
    await new Promise<void>((r) => (server as unknown as Server).close(() => r()));
    await new Promise<void>((r) => upstream.close(() => r()));
  };
  return { port, close };
}

test("/d/ path serving sandboxes proxied HTML so an app cannot act on the portal's origin", async () => {
  const f = await fixture({});
  try {
    const page = await httpGet(f.port, "/d/mysite/", { "x-as-principal": "alice@example.com" });
    assert.equal(page.status, 200);
    const csp = page.headers["content-security-policy"];
    assert.match(String(csp), /^sandbox /, "proxied HTML carries a sandbox CSP");
    assert.doesNotMatch(String(csp), /allow-same-origin/, "the sandbox must deny the portal origin to app code");
  } finally {
    await f.close();
  }
});

test("/d/ path serving sandboxes every response — content-type spoofing cannot dodge it", async () => {
  const f = await fixture({}, "Text/HTML; charset=utf-8");
  try {
    const data = await httpGet(f.port, "/d/mysite/api", { "x-as-principal": "alice@example.com" });
    assert.equal(data.status, 200);
    assert.match(String(data.headers["content-security-policy"]), /^sandbox /);
  } finally {
    await f.close();
  }
});

test("/d/ path serving strips clear-site-data so an app cannot log its viewers out of the portal", async () => {
  const f = await fixture({}, "text/html", { "clear-site-data": '"cookies", "storage"' });
  try {
    const page = await httpGet(f.port, "/d/mysite/", { "x-as-principal": "alice@example.com" });
    assert.equal(page.status, 200);
    assert.equal(page.headers["clear-site-data"], undefined);
  } finally {
    await f.close();
  }
});

test("subdomain serving stays unsandboxed — each app already has its own origin", async () => {
  const f = await fixture(subdomainDeps);
  try {
    const page = await httpGet(f.port, "/", { Host: "mysite.apps.example.com", Accept: "text/html" });
    assert.equal(page.status, 302, "signed-out visitors bounce to sign-in, with no sandbox header");
    assert.equal(page.headers["content-security-policy"], undefined);
  } finally {
    await f.close();
  }
});

for (const [label, deps] of [
  ["a company without an app handle keeps", subdomainDeps],
  ["without a subdomain configuration", {}],
] as const) {
  test(`${label} /d/ document navigations in place`, async () => {
    const f = await fixture(deps);
    try {
      const nav = await httpGet(f.port, "/d/mysite/", {
        "x-as-principal": "alice@example.com",
        "sec-fetch-dest": "document",
        Accept: "text/html",
      });
      assert.equal(nav.status, 200);
      assert.equal(nav.body, "UPSTREAM OK");
    } finally {
      await f.close();
    }
  });
}

companyTest("a /d/ document navigation upgrades to the app's subdomain once one is configured", async () => {
  const f = await fixture(subdomainDeps);
  try {
    const nav = await httpGet(f.port, "/d/mysite/page?a=1", {
      "x-as-principal": "alice@example.com",
      "sec-fetch-dest": "document",
      Accept: "text/html",
    });
    assert.equal(nav.status, 302);
    assert.equal(nav.headers.location, "https://acme1-mysite.apps.example.com/page?a=1");

    const sub = await httpGet(f.port, "/d/mysite/app.js", { "x-as-principal": "alice@example.com" });
    assert.equal(sub.status, 200, "subresource fetches keep proxying so open tabs never break");
  } finally {
    await f.close();
  }
});
