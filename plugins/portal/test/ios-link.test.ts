import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import type { AddressInfo } from "node:net";

process.env.PUBLIC_WEB_URL = "https://qm.example.test/";
process.env.PORTAL_SESSION_SECRET = "ios-link-portal-secret";
process.env.CORE_SIGNING_SECRET = "ios-link-core-secret";
process.env.CORE_API_URL = "http://127.0.0.1:9";
process.env.PORTAL_IOS_INSTALL_URL = "https://install.example.test/join/abc";

const { server } = await import("../src/index.ts");
await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
test.after(() => server.close());

test("/ios opens the app at this deployment's public origin without signing in, whatever the Host header", async () => {
  const res = await fetch(`${base}/ios`, { headers: { host: "attacker.example" }, redirect: "manual" });
  assert.equal(res.status, 200);
  const html = await res.text();
  const link = html.match(/id="desktop-launch" class="btn primary" href="([^"]+)"/)?.[1];
  assert.equal(link, "qm://workspace?origin=https%3A%2F%2Fqm.example.test");
  assert.match(html, /href="https:\/\/install\.example\.test\/join\/abc">Get the app</);
  const script = html.match(/<script>([^<]+)<\/script>/)?.[1] ?? "";
  const hash = createHash("sha256").update(script).digest("base64");
  assert.ok(res.headers.get("content-security-policy")?.includes(`script-src 'sha256-${hash}'`));
});
