import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { test } from "node:test";
import { loadConfigAt } from "../src/config.ts";
import { renderInternalUrl } from "../src/render-domains.ts";
import { fakeRender, writes, type Call } from "./render-fixture.ts";

test("Render binds operator custom domains and checks their verification live", async (t) => {
  const { d, c } = fakeRender(t, true);
  mkdirSync(d.ctx.sandboxDir);
  const raw = JSON.parse(readFileSync(d.ctx.configPath, "utf8"));
  Object.assign(raw, { publicUrl: "https://acme.example", apiUrl: "https://api.acme.example" });
  writeFileSync(d.ctx.configPath, JSON.stringify(raw));
  Object.assign(d.ctx.config, { publicUrl: raw.publicUrl, apiUrl: raw.apiUrl });
  const domainWrites = (calls: Call[]) =>
    writes(calls)
      .filter((call) => call.path.includes("/custom-domains"))
      .map((call) => [call.method, call.path.replace(/cd-\d+/, "cd"), call.body]);
  const application = (calls: Call[], path: string) =>
    calls
      .filter((call) => call.url.origin !== "https://api.render.com" && call.path === path)
      .map((call) => call.url.origin);
  await d.backend.up({ dryRun: false });
  assert.deepEqual(domainWrites(c.calls), [
    ["POST", "/services/srv-acme-core/custom-domains", { name: "api.acme.example" }],
    ["POST", "/services/srv-acme-core/custom-domains", { name: "acme.example" }],
  ]);
  assert.equal(readFileSync(d.ctx.configPath, "utf8"), JSON.stringify(raw));
  assert.equal(d.ctx.config.apiUrl, "https://api.acme.example");
  assert.equal(c.envs.get("srv-acme-core")!.PUBLIC_API_URL, "https://api.acme.example");
  assert.equal(c.envs.get("srv-acme-core")!.PUBLIC_WEB_URL, "https://acme.example");
  assert.equal(c.envs.get("srv-acme-minio")!.MINIO_API_CORS_ALLOW_ORIGIN, "https://acme.example");
  assert.deepEqual([...new Set(application(c.calls, "/healthz"))], ["https://acme-core-assigned.onrender.com"]);
  assert.deepEqual(application(c.calls, "/v1/deployment-layer"), ["https://acme-core-assigned.onrender.com"]);
  assert.deepEqual(
    c.customDomains.get("srv-acme-core")!.map((domain) => [domain.name, domain.redirectForName]),
    [
      ["api.acme.example", ""],
      ["acme.example", ""],
      ["www.acme.example", "acme.example"],
    ],
  );
  let mark = c.calls.length;
  await d.backend.up({ dryRun: false });
  assert.deepEqual(domainWrites(c.calls.slice(mark)), [
    ["POST", "/services/srv-acme-core/custom-domains/cd/verify", undefined],
    ["POST", "/services/srv-acme-core/custom-domains/cd/verify", undefined],
  ]);
  d.ctx.config.publicUrl = "https://www.acme.example";
  const redirected =
    /acme-core: www\.acme\.example redirects to acme\.example on Render; configure https:\/\/acme\.example/;
  await assert.rejects(d.backend.up({ dryRun: false }), redirected);
  d.ctx.config.publicUrl = "https://acme.example";
  await assert.rejects(
    async () => d.backend.checkLive!(),
    /acme-core: custom domain api\.acme\.example is unverified; point api\.acme\.example at acme-core-assigned\.onrender\.com with a CNAME record/,
  );
  c.customDomains.get("srv-acme-core")![0]!.verificationStatus = "verified";
  d.ctx.config.publicUrl = "https://www.acme.example";
  await assert.rejects(async () => d.backend.checkLive!(), redirected);
  d.ctx.config.publicUrl = "https://acme.example";
  await assert.rejects(
    async () => d.backend.checkLive!(),
    /acme-core: custom domain acme\.example is unverified; point acme\.example at acme-core-assigned\.onrender\.com with an ALIAS or ANAME record/,
  );
  c.customDomains.get("srv-acme-core")![1]!.verificationStatus = "verified";
  mark = c.calls.length;
  await d.backend.checkLive!();
  assert.deepEqual(application(c.calls.slice(mark), "/healthz"), ["https://api.acme.example", "https://acme.example"]);
  assert.deepEqual(application(c.calls.slice(mark), "/v1/deployment-layer"), ["https://api.acme.example"]);
  await d.backend.status();
  c.customDomains.set(
    "srv-acme-core",
    c.customDomains.get("srv-acme-core")!.filter((domain) => domain.name === "api.acme.example"),
  );
  await assert.rejects(async () => d.backend.checkLive!(), /acme-core has no custom domain acme\.example; run qm up/);
  mark = c.calls.length;
  await d.backend.up({ dryRun: false });
  assert.deepEqual(domainWrites(c.calls.slice(mark)), [
    ["POST", "/services/srv-acme-core/custom-domains", { name: "acme.example" }],
  ]);
  Object.assign(raw, { publicUrl: "https://acme-core.onrender.com", apiUrl: "https://acme-core.onrender.com" });
  writeFileSync(d.ctx.configPath, JSON.stringify(raw));
  Object.assign(d.ctx.config, { publicUrl: raw.publicUrl, apiUrl: raw.apiUrl });
  mark = c.calls.length;
  await d.backend.up({ dryRun: false });
  assert.deepEqual(domainWrites(c.calls.slice(mark)), []);
  assert.equal(d.ctx.config.publicUrl, "https://acme-core-assigned.onrender.com");
  assert.equal(loadConfigAt(d.ctx.configPath).config.apiUrl, "https://acme-core-assigned.onrender.com");
});

test("private Render addresses use the workload port", () => {
  assert.equal(
    renderInternalUrl({
      name: "reports",
      slug: "qm-web-abcd",
    }),
    "http://qm-web-abcd:8080",
  );
  for (const slug of ["", "web.onrender.com", "web:8080", "web/path", "web; command"])
    assert.throws(() => renderInternalUrl({ name: "reports", slug }), /invalid private hostname/);
});
