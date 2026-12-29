import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { createServer as transport } from "node:http";
import { setTimeout as wait } from "node:timers/promises";
import { createServer } from "../../src/api/server.ts";
import { buildApp } from "../../src/wiring.ts";
import { withTenant } from "../../src/tenants/context.ts";
import { testConfig } from "../../test/support/test-config.ts";
import { seedTestTenant, TEST_TENANT, appUrl } from "../../test/support/test-tenant.ts";
import { browserSessionCookie, browserSessionDeps } from "../../test/support/browser-session.ts";

const db = "postgres://postgres@127.0.0.1:55439/picker_qa";
const url = "http://127.0.0.1:18570";
const route = "/api/runtime-config?scopeId=personal%3Aalice";
const initial = ["claude-opus-5-5", "claude-sonnet-5"];
const expanded = [...initial, "claude-opus-5-6"];
const latest = [...expanded, "claude-haiku-5-5"];
const changed = Promise.withResolvers();
const sent = Promise.withResolvers();
await seedTestTenant(db);
const cfg = testConfig({
  databaseUrl: appUrl(db),
  publicWebUrl: url,
  signingSecret: randomBytes(32).toString("hex"),
  modelId: initial[0],
  anthropicApiKey: "unused-test-placeholder",
});
const built = withTenant(TEST_TENANT, () => buildApp(cfg));
const setModels = (ids) => withTenant(TEST_TENANT, () => built.config.setWebuiModels("org:default-org", ids));
await setModels(initial);
const core = createServer(built.app, { ...built, ...browserSessionDeps, portalUrl: url });
core.listen(0, "127.0.0.1");
await once(core, "listening");
const endpoint = `http://127.0.0.1:${core.address().port}${route}`;
const cookie = browserSessionCookie("alice");
const get = async (session, models) => {
  const response = await fetch(endpoint, { headers: { cookie: session, origin: url, "X-QM-Client": "ios" } });
  assert.equal(response.status, 200);
  const data = await response.text();
  const config = JSON.parse(data);
  console.log(
    "CORE",
    response.status,
    config.scopeId,
    config.effective.modelId,
    config.effective.effortLevel,
    config.models.map((id) => config.modelCatalog[id].label).join(", "),
  );
  assert.deepEqual([...config.models].sort(), [...models].sort());
  if (models === latest) {
    assert.equal(config.effective.modelId, initial[1]);
    assert.equal(config.effective.effortLevel, "high");
  } else {
    assert.equal(config.effective.modelId, initial[0]);
    assert.notEqual(config.effective.effortLevel, "high");
  }
  return data;
};
assert.equal((await fetch(endpoint)).status, 401);
await get(cookie, initial);
let calls = 0;
const network = transport(async (req, res) => {
  const path = new URL(req.url, url);
  if (
    req.method !== "GET" ||
    path.pathname !== "/api/runtime-config" ||
    path.searchParams.get("scopeId") !== "personal:alice" ||
    !req.headers.cookie
  ) {
    res.writeHead(400).end();
    return;
  }
  const index = ++calls;
  console.log(new Date().toISOString(), "iOS request", index, path.pathname);
  if (index === 6) await changed.promise;
  const body = await get(req.headers.cookie, index <= 2 ? initial : index === 6 ? latest : expanded);
  if (index === 5) {
    await setModels(latest);
    await withTenant(TEST_TENANT, () =>
      built.config.setRuntimeSelection("org:default-org", {
        modelId: initial[1],
        effortLevel: "high",
        fastMode: false,
      }),
    );
    changed.resolve();
    await sent.promise;
    await wait(4000);
  }
  if (index === 6) await wait(12000);
  if (index === 2) {
    await setModels(expanded);
    console.log("Saved expanded workspace allowlist to Postgres after first picker read");
    await get(cookie, expanded);
  }
  if (index === 3) {
    console.log("Holding unmodified live response for 18 seconds");
    await wait(18000);
  }
  if (index === 4) {
    console.log("Simulating a network outage after fourth core read");
    res.writeHead(503).end();
    return;
  }
  console.log(new Date().toISOString(), "Delivering", index);
  res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" }).end(body);
  if (index === 6) sent.resolve();
});
network.listen(18570, "127.0.0.1");
await once(network, "listening");
if (process.argv[2] === "rehearse") {
  const fetchOne = async (i) => {
    const response = await fetch(url + route, { headers: { cookie } });
    assert.equal(response.status, i === 4 ? 503 : 200);
    await response.text();
  };
  for (let i = 1; i <= 4; i++) await fetchOne(i);
  await Promise.all([fetchOne(5), fetchOne(6)]);
} else {
  assert.match(process.argv[2], /^[A-Fa-f0-9-]{36}$/);
  const test = spawn(
    "xcodebuild",
    [
      "-project",
      "QM.xcodeproj",
      "-scheme",
      "QM",
      "-destination",
      `id=${process.argv[2]}`,
      "-parallel-testing-enabled",
      "NO",
      "-only-testing:PickerUITests",
      "test",
    ],
    {
      cwd: "ios",
      stdio: "inherit",
      env: { ...process.env, TEST_RUNNER_PICKER_FIXTURE: cookie.slice("portal_session=".length) },
    },
  );
  const [status] = await once(test, "exit");
  assert.equal(status, 0);
}
assert.equal(calls, 6);
console.log("Verified six live runtime reads including overlapping chat and picker requests");
process.exit(0);
