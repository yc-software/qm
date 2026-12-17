import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import type { AddressInfo } from "node:net";

process.env.PUBLIC_WEB_URL = "https://qm.example.test/";
process.env.PORTAL_SESSION_SECRET = "ios-link-portal-secret";
process.env.CORE_SIGNING_SECRET = "ios-link-core-secret";
process.env.CORE_API_URL = "http://127.0.0.1:9";
process.env.PORTAL_IOS_INSTALL_URL = "https://install.example.test/join/abc";
process.env.PORTAL_IOS_APP_ID = "TEAM123.org.qm.example";

const { server } = await import("../src/index.ts");
await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
test.after(() => server.close());

test("the app-site association lets the iOS app open conversation links without signing in", async () => {
  const res = await fetch(`${base}/.well-known/apple-app-site-association`, { redirect: "manual" });
  assert.equal(res.status, 200);
  assert.ok(res.headers.get("content-type")?.startsWith("application/json"));
  const { details } = ((await res.json()) as { applinks: { details: unknown[] } }).applinks;
  assert.deepEqual(details, [
    { appIDs: ["TEAM123.org.qm.example"], components: [{ "/": "/s/*" }, { "/": "/c/*" }, { "/": "/sessions/*" }] },
  ]);
});

test("/ios opens the app at this deployment's public origin without signing in, whatever the Host header", async () => {
  const res = await fetch(`${base}/ios`, { headers: { host: "attacker.example" }, redirect: "manual" });
  assert.equal(res.status, 200);
  const html = await res.text();
  assert.ok(html.includes(`href="qm://workspace?origin=https%3A%2F%2Fqm.example.test">Open in QM</a>`));
  assert.ok(html.includes(`href="https://install.example.test/join/abc">Get the app</a>`));
  const script = html.split("<script>")[1]?.split("</script>")[0] ?? "";
  const hash = createHash("sha256").update(script).digest("base64");
  assert.ok(res.headers.get("content-security-policy")?.includes(`script-src 'sha256-${hash}'`));
});
