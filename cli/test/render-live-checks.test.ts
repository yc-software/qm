import assert from "node:assert/strict";
import { test } from "node:test";
import { deployedRender } from "./render-fixture.ts";

test("Render live checks reject foreign resources and stale URLs before starting a canary", async (t) => {
  const { d, c } = await deployedRender(t);
  const core = c.services.get("srv-acme-core")!;
  core.ownerId = "tea-other";
  await assert.rejects(async () => d.backend.checkLive!(), /does not match/);
  core.ownerId = "tea-acme";
  d.ctx.config.apiUrl = "https://other-core.onrender.com";
  await assert.rejects(async () => d.backend.checkLive!(), /URLs do not match/);
  d.ctx.config.apiUrl = core.serviceDetails.url;
  core.slug = "core; unexpected-command";
  await assert.rejects(async () => d.backend.checkLive!(), /invalid private hostname/);
  assert.equal(
    c.calls.some((call) => call.path === "/services/srv-acme-core/jobs"),
    false,
  );
});

test("Render live checks fail on failed and canceled canaries and identify their logs", async (t) => {
  const { d, c } = await deployedRender(t);
  for (const status of ["failed", "canceled"]) {
    c.nextJobStatus = status;
    await assert.rejects(
      async () => d.backend.checkLive!({ report: false }),
      (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.match(error.message, new RegExp(`job-acmecanary ended with ${status}`));
        assert.match(error.message, /GET \/v1\/logs\?ownerId=tea-acme&resource=job-acmecanary/);
        return true;
      },
    );
  }
  assert.equal(
    c.calls.some((call) => call.path.includes("/jobs/") && call.path.endsWith("/cancel")),
    false,
  );
});

test("Render live checks cancel a job that exceeds the deadline", async (t) => {
  const { d, c } = await deployedRender(t);
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  c.nextJobStatus = "running";
  c.intercept = (call) => {
    if (call.path === "/services/srv-acme-core/jobs/job-acmecanary") now += 21 * 60_000;
    return undefined;
  };
  await assert.rejects(
    async () => d.backend.checkLive!({ report: false }),
    /job-acmecanary .+ did not become ready in 20 minutes/,
  );
  assert.equal(
    c.calls.filter((call) => call.path.includes("/jobs/") && call.path.endsWith("/cancel") && call.method === "POST")
      .length,
    1,
  );
});

test("Render live checks cancel after a polling failure and report cleanup failures", async (t) => {
  const { d, c } = await deployedRender(t);
  c.intercept = (call) =>
    call.path === "/services/srv-acme-core/jobs/job-acmecanary" || call.path.endsWith("/cancel")
      ? new Response(null, { status: 503 })
      : undefined;
  await assert.rejects(
    async () => d.backend.checkLive!({ report: false }),
    /job-acmecanary.*HTTP 503.*cancellation failed/,
  );
  assert.equal(
    c.calls.filter((call) => call.path.includes("/jobs/") && call.path.endsWith("/cancel") && call.method === "POST")
      .length,
    1,
  );
});
