import assert from "node:assert/strict";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { hostingProvider } from "../src/backends/registry.ts";
import { renderClient } from "../src/render-api.ts";
import { addReportsPlugin, deployedCommits, deployedRender, fakeRender, writes } from "./render-fixture.ts";

test("Render retries after env write failure after a preceding service update succeeds", async (t) => {
  const { d, c } = await deployedRender(t);
  d.ctx.config.render!.corePlan = "4c-8g";
  d.ctx.config.env.core!.FEATURE = "new";
  c.intercept = (call) =>
    call.path === "/services/srv-acme-core/env-vars" && call.method === "PUT"
      ? new Response(null, { status: 500, headers: { "retry-after": "0" } })
      : undefined;
  await assert.rejects(d.backend.up({ dryRun: false }), /HTTP 500/);
  c.intercept = undefined;
  await d.backend.up({ dryRun: false });
  assert.equal(c.envs.get("srv-acme-core")!.FEATURE, "new");
});

test("Render retains completed resource IDs after a later create fails", async (t) => {
  const { d, c } = fakeRender(t);
  c.intercept = (call) =>
    call.path === "/services" && call.method === "POST" && (call.body as { name: string }).name === "acme-core"
      ? Response.json(
          { message: "plan is not available" },
          { status: 400, headers: { "render-request-id": "req-core" } },
        )
      : undefined;
  await assert.rejects(
    d.backend.up({ dryRun: false }),
    /POST \/services failed \(HTTP 400\): \{"message":"plan is not available"\} \[request id req-core\]/,
  );
  assert.equal(Object.keys(d.saved().services).length, 1);
  assert.equal(d.saved().pendingCreate, undefined);
  c.intercept = undefined;
  await d.backend.up({ dryRun: false });
  assert.equal(c.projects.size, 1);
  assert.equal(c.services.size, 2);
});

for (const status of ["live", "update_failed"]) {
  test(`Render follows an empty accepted deploy response until the new deploy is ${status}`, async (t) => {
    const { d, c } = await deployedRender(t);
    const previous = c.deploys.get("srv-acme-core")!;
    const mark = c.calls.length;
    let queued = false;
    let listReads = 0;
    c.intercept = ({ path, method }) => {
      if (path === "/services/srv-acme-core/deploys" && method === "POST") {
        queued = true;
        return new Response(null, { status: 202 });
      }
      if (path === "/services/srv-acme-core/deploys" && queued) {
        const deploy =
          ++listReads === 1
            ? previous
            : { id: "dep-queued", status: listReads === 2 ? "queued" : status, commit: { id: "a".repeat(40) } };
        return Response.json([{ deploy }]);
      }
      if (path === "/services/srv-acme-core/deploys/dep-queued")
        return Response.json({ id: "dep-queued", status, commit: { id: "a".repeat(40) } });
      return undefined;
    };
    d.ctx.config.render!.corePlan = "4c-8g";
    if (status === "live") {
      await d.backend.up({ dryRun: false });
    } else {
      await assert.rejects(d.backend.up({ dryRun: false }), /dep-queued ended with update_failed/);
    }
    assert.equal(listReads, status === "live" ? 3 : 2);
    assert.equal(
      c.calls.slice(mark).filter((call) => call.path === "/services/srv-acme-core/deploys" && call.method === "POST")
        .length,
      1,
    );
    assert.equal(
      c.calls.slice(mark).some((call) => call.path === `/services/srv-acme-core/deploys/${previous.id}`),
      false,
    );
  });
}

test("Render cancels an active deploy before it submits an update", async (t) => {
  const { d, c } = await deployedRender(t);
  const previous = c.deploys.get("srv-acme-core")!;
  let canceled = false;
  let triggered = false;
  let readsAfterCancel = 0;
  c.intercept = ({ path, method }) => {
    if (path === "/services/srv-acme-core/deploys" && method === "GET" && !triggered)
      return Response.json([
        { deploy: previous },
        {
          deploy: { id: "dep-active", status: "update_in_progress" },
        },
      ]);
    if (path === "/services/srv-acme-core/deploys/dep-active" && method === "GET")
      return Response.json({
        id: "dep-active",
        status: canceled && ++readsAfterCancel > 1 ? "canceled" : "update_in_progress",
      });
    if (path === "/services/srv-acme-core/deploys/dep-active/cancel" && method === "POST") {
      canceled = true;
      return new Response(null, { status: 204 });
    }
    if (path === "/services/srv-acme-core/deploys" && method === "POST") {
      assert.equal(canceled, true);
      triggered = true;
    }
    return undefined;
  };
  d.ctx.config.render!.corePlan = "4c-8g";
  await d.backend.up({ dryRun: false });
  assert.equal(triggered, true);
  assert.ok(readsAfterCancel >= 2);
  assert.equal(
    c.calls.filter(
      ({ path, method, url }) =>
        path === "/services/srv-acme-core/deploys" && method === "GET" && url.searchParams.get("limit") === "100",
    ).length,
    2,
  );
});

test("Render waits for an uncertain service creation before retry or purge", async (t) => {
  const { d, c } = fakeRender(t);
  c.intercept = (call) => {
    if (call.path !== "/services" || call.method !== "POST") return undefined;
    throw new TypeError("connection closed");
  };
  await assert.rejects(d.backend.up({ dryRun: false }), /connection closed/);
  assert.equal(d.saved().pendingCreate.collection, "services");
  c.intercept = undefined;
  const backend = hostingProvider("render").createBackend(d.ctx);
  const mark = c.calls.length;
  await assert.rejects(backend.up({ dryRun: false }), /creation of acme-minio is unresolved/);
  await assert.rejects(async () => backend.down({ purge: true }), /creation of acme-minio is unresolved/);
  assert.equal(d.saved().pendingCreate.collection, "services");
  assert.deepEqual(writes(c.calls.slice(mark)), []);
  assert.equal(c.projects.size, 1);
  assert.equal(c.services.size, 0);
  assert.ok(c.database);
});

test("Render permits cleanup after a rejected service creation", async (t) => {
  const { d, c } = fakeRender(t);
  c.intercept = ({ path, method }) =>
    path === "/services" && method === "POST" ? new Response(null, { status: 400 }) : undefined;
  await assert.rejects(d.backend.up({ dryRun: false }), /HTTP 400/);
  c.intercept = undefined;
  await hostingProvider("render").createBackend(d.ctx).down({ purge: true });
  assert.equal(d.saved().pendingCreate, undefined);
  assert.equal(c.services.size, 0);
  assert.equal(c.database, undefined);
  d.setCommit("b".repeat(40));
  await hostingProvider("render").createBackend(d.ctx).up({ dryRun: false });
  assert.equal(d.saved().releases[0].commit, "b".repeat(40));
});

test("Render retains the creation request when its recovery lookup fails", async (t) => {
  const { d, c } = fakeRender(t);
  c.intercept = ({ path, method }) => {
    if (path === "/projects" && method === "POST") throw new TypeError("connection closed");
    return undefined;
  };
  await assert.rejects(d.backend.up({ dryRun: false }), /connection closed/);
  c.intercept = ({ path, method }) =>
    path === "/projects" && method === "GET" ? new Response(null, { status: 503 }) : undefined;
  const mark = c.calls.length;
  await assert.rejects(d.backend.up({ dryRun: false }), /HTTP 503/);
  assert.deepEqual(d.saved().pendingCreate, { collection: "projects", name: "acme-qm" });
  assert.deepEqual(writes(c.calls.slice(mark)), []);
  c.intercept = undefined;
  await assert.rejects(d.backend.up({ dryRun: false }), /creation of acme-qm is unresolved/);
  assert.deepEqual(d.saved().pendingCreate, { collection: "projects", name: "acme-qm" });
});

test("Render retains the creation request when its recovery lookup returns an empty body", async (t) => {
  const { d, c } = fakeRender(t);
  c.intercept = ({ path, method }) => {
    if (path === "/projects" && method === "POST") throw new TypeError("connection closed");
    return undefined;
  };
  await assert.rejects(d.backend.up({ dryRun: false }), /connection closed/);
  c.intercept = ({ path, method }) =>
    path === "/projects" && method === "GET" ? new Response(null, { status: 200 }) : undefined;
  const mark = c.calls.length;
  await assert.rejects(d.backend.up({ dryRun: false }), /invalid list response/);
  await assert.rejects(async () => d.backend.down({ purge: true }), /invalid list response/);
  assert.deepEqual(d.saved().pendingCreate, { collection: "projects", name: "acme-qm" });
  assert.deepEqual(writes(c.calls.slice(mark)), []);
});

test("Render records a resource after its accepted creation response is lost", async (t) => {
  const { d, c } = fakeRender(t);
  c.intercept = ({ path, method }) => {
    if (path !== "/projects" || method !== "POST") return undefined;
    c.projects.set("prj-acme", {
      id: "prj-acme",
      name: "acme-qm",
      owner: { id: "tea-acme" },
      environmentIds: ["evm-acme"],
    });
    throw new TypeError("connection closed");
  };
  await assert.rejects(d.backend.up({ dryRun: false }), /connection closed/);
  assert.deepEqual(d.saved().pendingCreate, { collection: "projects", name: "acme-qm" });
  c.intercept = undefined;
  const mark = c.calls.length;
  await d.backend.up({ dryRun: false });
  assert.equal(d.saved().pendingCreate, undefined);
  assert.equal(d.saved().projectId, "prj-acme");
  assert.equal(c.projects.size, 1);
  assert.equal(c.calls.slice(mark).filter((call) => call.method === "POST" && call.path === "/projects").length, 0);
});

test("Render retries a resource creation rejected by rate limiting", async (t) => {
  const { d, c } = fakeRender(t);
  c.intercept = (call) =>
    call.path === "/services" && call.method === "POST" ? new Response(null, { status: 429 }) : undefined;
  await assert.rejects(d.backend.up({ dryRun: false }), /HTTP 429/);
  assert.equal(d.saved().pendingCreate, undefined);
  c.intercept = undefined;
  await d.backend.up({ dryRun: false });
  assert.equal(d.saved().pendingCreate, undefined);
  assert.equal(c.projects.size, 1);
  assert.equal(c.services.size, 2);
});

test("Render retries transient API failures for idempotent requests and only rate limits for creations", async (t) => {
  const { d, c } = fakeRender(t);
  const injected = new Set<string>();
  const once = (key: string, fail: () => Response) => {
    if (injected.has(key)) return undefined;
    injected.add(key);
    return fail();
  };
  const transient = (status: number) => () => new Response(null, { status, headers: { "retry-after": "0" } });
  c.intercept = ({ path, method }) => {
    if (method === "GET" && path === "/owners/tea-acme") return once("owner", transient(503));
    if (method === "POST" && path === "/projects") return once("project", transient(429));
    if (method === "PUT" && path === "/services/srv-acme-core/env-vars")
      return once("env", () => {
        throw new TypeError("connection reset");
      });
    return undefined;
  };
  await d.backend.up({ dryRun: false });
  assert.deepEqual([...injected], ["owner", "project", "env"]);
  assert.equal(c.projects.size, 1);
  assert.equal(c.calls.filter((call) => call.method === "POST" && call.path === "/projects").length, 2);
  c.intercept = ({ path, method }) =>
    method === "POST" && path === "/services/srv-acme-core/deploys"
      ? new Response(null, { status: 503, headers: { "retry-after": "0" } })
      : undefined;
  const mark = c.calls.length;
  await assert.rejects(d.backend.up({ dryRun: false }), /HTTP 503/);
  assert.equal(
    c.calls.slice(mark).filter((call) => call.method === "POST" && call.path === "/services/srv-acme-core/deploys")
      .length,
    1,
  );
  c.intercept = ({ path, method }) => {
    if (method !== "DELETE" || path !== "/services/srv-acme-core") return undefined;
    return once("delete", () => {
      c.services.delete("srv-acme-core");
      return new Response(null, { status: 502, headers: { "retry-after": "0" } });
    });
  };
  await d.backend.down({ purge: true });
  assert.ok(injected.has("delete"));
  assert.equal(c.services.size, 0);
  assert.deepEqual(d.saved().services, {});
});

test("Render rejects unrecorded same-name resources and changed ownership before mutations", async (t) => {
  const { d, c } = fakeRender(t);
  c.projects.set("prj-existing", {
    id: "prj-existing",
    name: "acme-qm",
    owner: { id: "tea-acme" },
    environmentIds: [],
  });
  await assert.rejects(d.backend.up({ dryRun: false }), /Refusing to adopt/);
  assert.deepEqual(writes(c.calls), []);
  c.projects.clear();
  await d.backend.up({ dryRun: false });
  c.services.get("srv-acme-core")!.environmentId = "evm-other";
  const mark = c.calls.length;
  await assert.rejects(d.backend.up({ dryRun: false }), /does not match/);
  assert.deepEqual(writes(c.calls.slice(mark)), []);
  await assert.rejects(async () => d.backend.down({ purge: true }), /does not match/);
  assert.equal(c.services.size, 2);
});

test("Render creates services with a no-op command and cancels the automatic build before pinning", async (t) => {
  const { d, c } = fakeRender(t);
  addReportsPlugin(d);
  const canceled = new Set<string>();
  c.intercept = ({ path, method, body }) => {
    if (method === "POST" && path === "/services") {
      const create = body as {
        envVars: Array<{ key: string }>;
        secretFiles: unknown[];
        serviceDetails: { envSpecificDetails: { dockerCommand: string } };
      };
      assert.ok(create.envVars.some((pair) => pair.key === "PORT"));
      assert.deepEqual(create.secretFiles, []);
      assert.equal(create.serviceDetails.envSpecificDetails.dockerCommand, "/bin/sh -c exit 0");
    }
    const serviceId = path.split("/")[2]!;
    if (path.includes("/deploys/") && path.endsWith("/cancel")) {
      canceled.add(serviceId);
      assert.equal(c.deploys.get(serviceId)!.commit?.id, "b".repeat(40));
    }
    if (method === "POST" && path.endsWith("/deploys")) {
      assert.ok(canceled.has(serviceId));
      assert.equal((body as { commitId: string }).commitId, "a".repeat(40));
      assert.notEqual(c.services.get(serviceId)!.serviceDetails.envSpecificDetails.dockerCommand, "/bin/sh -c exit 0");
    }
    return undefined;
  };
  await d.backend.up({ dryRun: false });
  assert.equal(c.services.size, 3);
  assert.equal(canceled.size, 3);
});

test("Render resumes a suspended service with a no-op command and keeps its credentials across an interrupted resume", async (t) => {
  const { d, c } = await deployedRender(t);
  const storage = { ...c.envs.get("srv-acme-minio")! };
  d.setCommit("c".repeat(40));
  await d.backend.down({});
  let interrupted = false;
  c.intercept = ({ path, method }) => {
    if (path === "/services/srv-acme-minio/resume" && method === "POST") {
      assert.equal(c.envs.get("srv-acme-minio")!.MINIO_ROOT_PASSWORD, storage.MINIO_ROOT_PASSWORD);
      assert.equal(
        c.services.get("srv-acme-minio")!.serviceDetails.envSpecificDetails.dockerCommand,
        "/bin/sh -c exit 0",
      );
    }
    if (path.startsWith("/services/srv-acme-minio/deploys/") && path.endsWith("/cancel") && !interrupted) {
      interrupted = true;
      return new Response(null, { status: 500 });
    }
    return undefined;
  };
  await assert.rejects(d.backend.up({ dryRun: false }), /HTTP 500/);
  const recorded = readFileSync(join(d.ctx.configDir, "render.resources.json"), "utf8");
  for (const value of [storage.MINIO_ROOT_PASSWORD!, storage.QM_STORAGE_SECRET_KEY!, "e".repeat(64)])
    assert.ok(!recorded.includes(value));
  const mark = c.calls.length;
  c.intercept = undefined;
  await d.backend.up({ dryRun: false });
  assert.equal(c.calls.slice(mark).filter((call) => call.path === "/services/srv-acme-minio/resume").length, 0);
  assert.equal(c.envs.get("srv-acme-minio")!.MINIO_ROOT_PASSWORD, storage.MINIO_ROOT_PASSWORD);
  assert.equal(c.envs.get("srv-acme-minio")!.QM_STORAGE_SECRET_KEY, storage.QM_STORAGE_SECRET_KEY);
  assert.equal(c.deploys.get("srv-acme-minio")!.commit!.id, "a".repeat(40));
  assert.equal(c.deploys.get("srv-acme-core")!.commit!.id, "c".repeat(40));
});

test("Render keeps the selected MinIO commit when an interrupted bootstrap retries after the branch moves", async (t) => {
  const { d, c } = fakeRender(t);
  c.intercept = ({ path }) =>
    path.includes("/deploys/") && path.endsWith("/cancel") ? new Response(null, { status: 500 }) : undefined;
  await assert.rejects(d.backend.up({ dryRun: false }), /HTTP 500/);
  d.setCommit("c".repeat(40));
  c.intercept = undefined;
  const mark = c.calls.length;
  await d.backend.up({ dryRun: false });
  assert.deepEqual(deployedCommits(c.calls.slice(mark)), ["a".repeat(40), "c".repeat(40)]);
  assert.equal(d.saved().releases[0].commit, "c".repeat(40));
  assert.equal(c.envs.get("srv-acme-core")!.GIT_SHA, "c".repeat(40));
});

for (const resource of ["retained", "deleted", "rejected"]) {
  test(`Render ignores an interrupted plugin bootstrap after the plugin is removed and its service is ${resource}`, async (t) => {
    const { d, c } = await deployedRender(t);
    addReportsPlugin(d);
    c.intercept = ({ path, method, body }) => {
      if (resource === "rejected")
        return path === "/services" && method === "POST" && (body as { name: string }).name === "acme-reports"
          ? new Response(null, { status: 400 })
          : undefined;
      return path.startsWith("/services/srv-acme-reports/deploys/") && path.endsWith("/cancel")
        ? new Response(null, { status: 503 })
        : undefined;
    };
    await assert.rejects(d.backend.up({ dryRun: false }), /HTTP 400|HTTP 503/);
    if (resource === "deleted") {
      c.services.delete("srv-acme-reports");
      c.envs.delete("srv-acme-reports");
      c.deploys.delete("srv-acme-reports");
    }
    rmSync(join(d.ctx.configDir, "plugins", "reports"), { recursive: true });
    c.intercept = undefined;
    for (const commit of ["c".repeat(40), "d".repeat(40)]) {
      d.setCommit(commit);
      const mark = c.calls.length;
      await hostingProvider("render").createBackend(d.ctx).up({ dryRun: false });
      const calls = c.calls.slice(mark);
      assert.deepEqual(deployedCommits(calls), [commit]);
      assert.equal(c.deploys.get("srv-acme-minio")!.commit!.id, "a".repeat(40));
      assert.equal(d.saved().releases[0].commit, commit);
      assert.equal(d.saved().pendingCreate, undefined);
      assert.equal(Boolean(d.saved().services.reports), resource === "retained");
      assert.equal(
        calls.some((call) => call.method !== "GET" && call.path.includes("srv-acme-reports")),
        false,
      );
    }
    addReportsPlugin(d);
    const commit = "e".repeat(40);
    d.setCommit(commit);
    const mark = c.calls.length;
    await d.backend.up({ dryRun: false });
    const calls = c.calls.slice(mark);
    assert.equal(d.saved().releases[0].commit, commit);
    assert.deepEqual(deployedCommits(calls), [commit, commit]);
    assert.equal(c.deploys.get("srv-acme-minio")!.commit!.id, "a".repeat(40));
    assert.equal(
      calls.filter((call) => call.method === "POST" && call.path === "/services").length,
      resource === "retained" ? 0 : 1,
    );
    assert.equal(c.deploys.get("srv-acme-reports")!.status, "live");
  });
}

test("Render retries a rejected resume without losing retained storage credentials", async (t) => {
  const { d, c } = await deployedRender(t);
  const password = c.envs.get("srv-acme-minio")!.MINIO_ROOT_PASSWORD;
  await d.backend.down({});
  c.intercept = ({ path }) =>
    path === "/services/srv-acme-minio/resume" ? new Response(null, { status: 429 }) : undefined;
  await assert.rejects(d.backend.up({ dryRun: false }), /HTTP 429/);
  c.intercept = undefined;
  await d.backend.up({ dryRun: false });
  assert.equal(c.envs.get("srv-acme-minio")!.MINIO_ROOT_PASSWORD, password);
});

test("Render retries a resume after a lost connection and retains storage credentials", async (t) => {
  const { d, c } = await deployedRender(t);
  const storage = { ...c.envs.get("srv-acme-minio")! };
  await d.backend.down({});
  c.intercept = ({ path, method }) => {
    if (path !== "/services/srv-acme-minio/resume" || method !== "POST") return undefined;
    throw new TypeError("connection closed");
  };
  await assert.rejects(d.backend.up({ dryRun: false }), /connection closed/);
  assert.equal(c.services.get("srv-acme-minio")!.suspended, "suspended");
  c.intercept = undefined;
  const backend = hostingProvider("render").createBackend(d.ctx);
  await backend.up({ dryRun: false });
  assert.equal(c.envs.get("srv-acme-minio")!.MINIO_ROOT_PASSWORD, storage.MINIO_ROOT_PASSWORD);
  assert.equal(c.envs.get("srv-acme-minio")!.QM_STORAGE_SECRET_KEY, storage.QM_STORAGE_SECRET_KEY);
  assert.equal(c.calls.filter((call) => call.path === "/services/srv-acme-minio/resume").length, 2);
  await backend.down({ purge: true });
  assert.equal(c.services.size, 0);
  assert.equal(c.database, undefined);
});

test("Render records a service after its creation reply is lost and ignores same-named services elsewhere", async (t) => {
  const { d, c } = await deployedRender(t);
  const core = c.services.get("srv-acme-core")!;
  c.services.set("srv-elsewhere", { ...core, id: "srv-elsewhere", environmentId: "evm-other" });
  const state = d.saved();
  delete state.services.core;
  state.pendingCreate = { collection: "services", name: "acme-core" };
  writeFileSync(join(d.ctx.configDir, "render.resources.json"), JSON.stringify(state));
  const mark = c.calls.length;
  await d.backend.up({ dryRun: false });
  assert.equal(d.saved().pendingCreate, undefined);
  assert.deepEqual(d.saved().services.core, { id: "srv-acme-core", name: "acme-core", type: "web_service" });
  assert.equal(c.calls.slice(mark).filter((call) => call.method === "POST" && call.path === "/services").length, 0);
});

test("Render requests wait for an HTTP-date Retry-After before retrying", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.UTC(2026, 9, 17) });
  let calls = 0;
  t.mock.method(globalThis, "fetch", async () => {
    calls++;
    return calls === 1
      ? new Response(null, { status: 429, headers: { "retry-after": new Date(Date.now() + 20_000).toUTCString() } })
      : Response.json({ ok: true });
  });
  const pending = renderClient("test-key")<{ ok: boolean }>("/owners/test");
  await new Promise(setImmediate);
  t.mock.timers.tick(19_999);
  await new Promise(setImmediate);
  assert.equal(calls, 1);
  t.mock.timers.tick(1);
  assert.deepEqual(await pending, { ok: true });
  assert.equal(calls, 2);
});
