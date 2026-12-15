import { assertReviewFits, type AutoPilotTurn } from "../src/auto-pilot/service.ts";
import type { ReviewRecord } from "../src/auto-pilot/review.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createToolContext } from "../src/tools/primitives.ts";
import { createDeployStore, type DeployStore, type PublishedApp } from "../src/deploy/deploy-store.ts";
import { createDeployService, type DeployService, type DeployOrUpdateInput } from "../src/deploy/deploy-service.ts";
import { createAclStore, type AclStore } from "../src/acl/acl-store.ts";
import { CapabilityUnsupportedError } from "../src/sandbox/sandbox.ts";
import type { AgentComputerExportEntry, Sandbox, SandboxHandle } from "../src/sandbox/sandbox.ts";
import { scopeId } from "../src/types.ts";
import { singleProcessDeps } from "./support/single-process.ts";
import { testConfigStore, testDeployBackings, testDatabaseUrl } from "./support/test-database.ts";
import { createPostgresGrantStore } from "../src/acl/postgres-grant-store.ts";
import { trimTrailingSlashes } from "../src/util/text.ts";
import { testTenant as tenant } from "./support/test-tenant.ts";

function svc() {
  const deployStore: DeployStore = createDeployStore(testDeployBackings());
  const acl: AclStore = createAclStore(createPostgresGrantStore(testDatabaseUrl()));
  let starts = 0;
  const deploy: DeployService = createDeployService({
    ...singleProcessDeps(),
    deployStore,
    provider: {
      profile: { managedScaleToZero: false },
      apply: async () => {
        starts++;
        return { host: "127.0.0.1", port: 20000 };
      },
      destroy: async () => {},
    },
    auditLog: { record() {}, events: async () => [], tail: async () => [] },
    acl,
    deployDir: mkdtempSync(join(tmpdir(), "pub-")),
  });
  return {
    deploy,
    deployStore,
    acl,
    get starts() {
      return starts;
    },
  };
}

interface CtxOpts {
  files?: Array<{ path: string; data: Uint8Array }>;
  sandbox?: Sandbox;
  provision?: () => Promise<SandboxHandle>;
  runId?: string;
  splitEnv?: Record<string, string>;
  autoPilot?: Pick<AutoPilotTurn, "store" | "ask">;
}

function fileSandbox(files: Array<{ path: string; data: Uint8Array }>): Sandbox {
  const under = (dir: string) => {
    const d = trimTrailingSlashes((dir ?? "").replace(/^\.?\/+/, ""));
    return files.filter((f) => !d || d === "." || f.path === d || f.path.startsWith(`${d}/`));
  };
  return {
    listDir: async (_h: SandboxHandle, dir: string) => under(dir).map((f) => f.path),
    readFileBytes: async (_h: SandboxHandle, p: string) => files.find((f) => f.path === p)?.data ?? null,
    exportFiles: async (_h: SandboxHandle, opts?: { includePaths?: readonly string[] }) => {
      const dir = opts?.includePaths?.[0] ?? "";
      return under(dir).map((f) => ({ area: "workspace" as const, path: f.path, data: f.data }));
    },
  } as unknown as Sandbox;
}

function ctx(deploy: DeployService, opts: CtxOpts = {}) {
  const files = opts.files ?? [];
  const sandbox = opts.sandbox ?? fileSandbox(files);
  return createToolContext({
    tenant: tenant,
    sandbox,
    provision: opts.provision ?? (async () => ({}) as SandboxHandle),
    writableScopeId: scopeId("personal", "U1"),
    readOnlyScopeIds: [],
    commandPolicy: () => ({}) as never,
    authorizeCommand: () => false,
    grantedHandles: [],
    deploy,
    acl: {} as never,
    createdBy: "U1",
    ...(opts.autoPilot ? { autoPilot: opts.autoPilot } : {}),
    ...(opts.runId ? { runId: opts.runId } : {}),
    ...(opts.splitEnv
      ? { actingSlackUserId: "U1", layerAuth: { credentialPaths: [], splitEnvTemplates: [opts.splitEnv] } }
      : {}),
  });
}

const bytes = (s: string) => new TextEncoder().encode(s);
const appFile = (path = "server.js", data = "listen") => [{ path, data: bytes(data) }];

test("publish collects only the published dir (prefix-stripped) and returns a /d/<name>/ link", async () => {
  const s = svc();
  const files = [
    { path: "dist/server.js", data: bytes("listen") },
    { path: "dist/public/index.html", data: bytes("<h1>") },
    { path: "notes.txt", data: bytes("ignore me") },
  ];
  const tc = ctx(s.deploy, { files });
  const r = await tc.publish({ dir: "dist", entrypoint: "node server.js", name: "my-app" });

  assert.equal(r.url, "/d/my-app/");
  assert.equal(r.name, "my-app");
  assert.equal(r.version, 1);

  const d = (await s.deployStore.getByName("my-app"))!;
  assert.ok(d, "app is reachable by name");
  const snap = (await s.deployStore.versionOf(d.id, 1))!.snapshotDir;
  const top = readdirSync(snap).sort();
  assert.deepEqual(top, ["public", "server.js"], "dir prefix stripped; outside-dir file excluded");
  assert.deepEqual(
    (await s.deployStore.treeOf(d.id, 1))?.map((f) => f.path),
    ["public/index.html", "server.js"],
    "the app tree is also committed without outside-dir files",
  );
});

test("publish falls back to per-file reads when the routed backend refuses exportFiles", async () => {
  const s = svc();
  const files = [
    { path: "dist/server.js", data: bytes("listen") },
    { path: "dist/public/index.html", data: bytes("<h1>") },
  ];
  const sandbox = fileSandbox(files);
  sandbox.exportFiles = async () => {
    throw new CapabilityUnsupportedError("sprites", "exportFiles");
  };
  const warnings: unknown[][] = [];
  const warn = console.warn;
  console.warn = (...args: unknown[]) => {
    warnings.push(args);
  };
  const tc = ctx(s.deploy, { files, sandbox });
  const r = await (async () => {
    try {
      return await tc.publish({ dir: "dist", entrypoint: "node server.js", name: "sprite-app" });
    } finally {
      console.warn = warn;
    }
  })();
  assert.equal(r.url, "/d/sprite-app/");
  assert.deepEqual(warnings, [
    ["[publish] this computer's substrate (sprites) does not support exportFiles; falling back to per-file reads"],
  ]);
  const d = (await s.deployStore.getByName("sprite-app"))!;
  assert.deepEqual(
    (await s.deployStore.treeOf(d.id, 1))?.map((f) => f.path).sort(),
    ["public/index.html", "server.js"],
    "tree collected through the listDir/readFileBytes fallback",
  );
});

test("publish still fails loudly when exportFiles breaks for any other reason", async () => {
  const s = svc();
  const files = appFile("dist/server.js");
  const sandbox = fileSandbox(files);
  sandbox.exportFiles = async () => {
    throw new Error("archive read failed");
  };
  const tc = ctx(s.deploy, { files, sandbox });
  await assert.rejects(
    () => tc.publish({ dir: "dist", entrypoint: "node server.js", name: "broken" }),
    /archive read failed/,
  );
});

test("publish by name updates in place: bumps the version, keeps the id and the link", async () => {
  const s = svc();
  const first = await ctx(s.deploy, { files: [{ path: "app/server.js", data: bytes("v1") }] }).publish({
    dir: "app",
    entrypoint: "node server.js",
    name: "dash",
  });
  const second = await ctx(s.deploy, { files: [{ path: "app/server.js", data: bytes("v2") }] }).publish({
    expected: { id: first.id, version: first.version },
    dir: "app",
    entrypoint: "node server.js",
    name: "dash",
  });

  assert.equal(second.id, first.id, "same app");
  assert.equal(second.version, 2, "new immutable version");
  assert.equal(second.url, "/d/dash/", "stable link");
});

test("publish by name inherits the current entrypoint when redeploying without one", async () => {
  const s = svc();
  const first = await ctx(s.deploy, { files: [{ path: "app/server.js", data: bytes("v1") }] }).publish({
    dir: "app",
    entrypoint: "node server.js",
    name: "dash",
  });
  const second = await ctx(s.deploy, { files: [{ path: "app/server.js", data: bytes("v2") }] }).publish({
    expected: { id: first.id, version: first.version },
    dir: "app",
    name: "dash",
  });

  const d = (await s.deployStore.getByName("dash"))!;
  assert.equal(second.version, 2);
  assert.equal(d.versions[1]!.entrypoint, "node server.js");
  assert.deepEqual(
    (await s.deployStore.filesOf(d.id, (await s.deployStore.versionOf(d.id, 2))!.commit!)).map((f) => ({
      path: f.path,
      data: [...f.data],
    })),
    [{ path: "server.js", data: [...bytes("v2")] }],
  );
});

test("publish by name keeps the previous version's env unless the call replaces it", async () => {
  const s = svc();
  const files = [{ path: "app/server.js", data: bytes("v1") }];
  const { id } = await ctx(s.deploy, { files }).publish({
    dir: "app",
    entrypoint: "node server.js",
    name: "dash",
    env: { DB: "one" },
  });
  const tc = ctx(s.deploy, { files });
  await assert.rejects(tc.publish({ dir: "app", name: "dash" }), /requires expected/);
  await tc.publish({ dir: "app", name: "dash", expected: { id, version: 1 } });
  await tc.publish({ dir: "app", name: "dash", expected: { id, version: 2 }, env: { OTHER: "x" } });
  await tc.publish({ dir: "app", name: "dash", expected: { id, version: 3 }, env: {} });
  const envs = (await s.deployStore.getByName("dash"))!.versions.map((v) => v.env);
  assert.deepEqual(envs, [{ DB: "one" }, { DB: "one" }, { OTHER: "x" }, {}]);
});

test("publish from a layer with split env stamps it on top of the previous version's env when env is omitted", async () => {
  const s = svc();
  const files = [{ path: "app/server.js", data: bytes("v1") }];
  const splitEnv = { ACTING: "{actingSlackUserId}" };
  const { id } = await ctx(s.deploy, { files, splitEnv }).publish({
    dir: "app",
    entrypoint: "node server.js",
    name: "dash",
    env: { DB: "one" },
  });
  await ctx(s.deploy, { files, splitEnv }).publish({
    dir: "app",
    name: "dash",
    expected: { id, version: 1 },
    env: { DB: "two" },
  });
  await ctx(s.deploy, { files, splitEnv }).publish({ dir: "app", name: "dash", expected: { id, version: 2 } });
  const envs = (await s.deployStore.getByName("dash"))!.versions.map((v) => v.env);
  assert.deepEqual(envs, [
    { DB: "one", ACTING: "U1" },
    { DB: "two", ACTING: "U1" },
    { DB: "two", ACTING: "U1" },
  ]);
});

test("publish without an entrypoint and without a prior version fails before provisioning", async () => {
  const s = svc();
  let provisioned = false;
  const tc = ctx(s.deploy, {
    files: appFile("app/server.js"),
    provision: async () => {
      provisioned = true;
      return {} as SandboxHandle;
    },
  });

  await assert.rejects(() => tc.publish({ dir: "app", name: "new-app" }), {
    message: 'publish requires an entrypoint, e.g. "node server.js"',
  });
  assert.equal(provisioned, false);
  assert.equal((await s.deployStore.list()).length, 0);
});

test("publish: a different scope claiming a taken name is rejected", async () => {
  const s = svc();
  await ctx(s.deploy, { files: appFile() }).publish({ entrypoint: "x", name: "taken" });
  const other = createToolContext({
    tenant: tenant,
    sandbox: fileSandbox(appFile()),
    provision: async () => ({}) as SandboxHandle,
    writableScopeId: scopeId("personal", "U2"),
    readOnlyScopeIds: [],
    commandPolicy: () => ({}) as never,
    authorizeCommand: () => false,
    grantedHandles: [],
    deploy: s.deploy,
    acl: {} as never,
    createdBy: "U2",
  });
  await assert.rejects(() => other.publish({ entrypoint: "x", name: "taken" }), /name taken/);
});

test("publish hands a bot's turn to the deploy service as bot work", async () => {
  const { deploy, captured } = spyDeploy();
  const bot = createToolContext({
    sandbox: fileSandbox(appFile()),
    provision: async () => ({}) as SandboxHandle,
    writableScopeId: scopeId("personal", "release-bot"),
    readOnlyScopeIds: [],
    commandPolicy: () => ({}) as never,
    authorizeCommand: () => false,
    grantedHandles: [],
    deploy,
    acl: {} as never,
    createdBy: "release-bot",
    botActor: true,
    tenant,
  });
  await bot.publish({ entrypoint: "node server.js", name: "bot-app" });
  assert.equal(captured()?.botActor, true);
});

test("publish: renameFrom moves the link but keeps the id (and shares ride the id)", async () => {
  const s = svc();
  const created = await ctx(s.deploy, { files: appFile() }).publish({
    entrypoint: "x",
    name: "old-name",
  });
  await s.deploy.shareApp(created.id, scopeId("personal", "U2"), "read", { createdBy: "U1" });
  const renamed = await ctx(s.deploy).publish({
    renameFrom: "old-name",
    name: "new-name",
    expected: { id: created.id, version: created.version },
  });

  assert.equal(renamed.id, created.id);
  assert.equal(renamed.url, "/d/new-name/");
  assert.equal((await s.deployStore.getByName("new-name"))!.versions.length, 1, "a pure rename ships no version");
  assert.equal(await s.deployStore.getByName("old-name"), null);
  assert.equal((await s.deployStore.getByName("new-name"))!.id, created.id);
  assert.equal((await s.acl.grantsFor(tenant, scopeId("personal", "U1"), `deployment:${created.id}`)).length, 1);
});

test("publish rejects an entrypoint deploy when no files were collected", async () => {
  const s = svc();
  await assert.rejects(
    () =>
      ctx(s.deploy, { files: appFile("other/server.js") }).publish({
        dir: "missing",
        entrypoint: "node server.js",
        name: "empty-app",
      }),
    /publish: no files found under missing - nothing to deploy/,
  );
  assert.equal((await s.deployStore.list()).length, 0, "empty app was not recorded");
});

test("publish collects the app tree as ONE archive (not file-by-file)", async () => {
  const files = [
    { path: "app/server.js", data: bytes("listen") },
    { path: "app/a.txt", data: bytes("a") },
    { path: "app/b.txt", data: bytes("b") },
    { path: "app/c/d.txt", data: bytes("d") },
  ];
  let archives = 0;
  let perFileReads = 0;
  const sandbox = {
    listDir: async () => {
      throw new Error("collectTree must not list the tree");
    },
    readFileBytes: async () => {
      perFileReads++;
      return null;
    },
    exportFiles: async (
      _h: SandboxHandle,
      opts?: { include?: Array<"workspace" | "home">; includePaths?: readonly string[] },
    ) => {
      if (opts?.include?.includes("home")) return [];
      archives++;
      const dir = opts?.includePaths?.[0] ?? "";
      return files
        .filter((f) => !dir || f.path.startsWith(`${dir}/`))
        .map((f) => ({ area: "workspace" as const, path: f.path, data: f.data }));
    },
  } as unknown as Sandbox;
  const { deploy, captured } = spyDeploy();
  const tc = createToolContext({
    tenant: tenant,
    sandbox,
    provision: async () => ({}) as SandboxHandle,
    writableScopeId: scopeId("personal", "U1"),
    readOnlyScopeIds: [],
    commandPolicy: () => ({}) as never,
    authorizeCommand: () => false,
    grantedHandles: [],
    deploy,
    acl: {} as never,
    createdBy: "U1",
  });
  await tc.publish({ dir: "app", entrypoint: "node server.js", name: "agg-app" });
  assert.equal(archives, 1, "the whole tree rides one archive, not N reads");
  assert.equal(perFileReads, 0, "no per-file readFileBytes round-trips");
  assert.deepEqual(
    (captured()!.files ?? []).map((f) => f.path).sort(),
    ["a.txt", "b.txt", "c/d.txt", "server.js"],
    "every tree file is in the deploy, prefix-stripped",
  );
});

test("publish FAILS LOUDLY on a flaky archive read — it never silently drops files", async () => {
  const s = svc();
  const sandbox = {
    listDir: async () => [],
    readFileBytes: async () => null,
    exportFiles: async (_h: SandboxHandle, opts?: { include?: Array<"workspace" | "home"> }) => {
      if (opts?.include?.includes("home")) return [];
      throw new Error("fly export workspace read-back failed");
    },
  } as unknown as Sandbox;
  const tc = createToolContext({
    tenant: tenant,
    sandbox,
    provision: async () => ({}) as SandboxHandle,
    writableScopeId: scopeId("personal", "U1"),
    readOnlyScopeIds: [],
    commandPolicy: () => ({}) as never,
    authorizeCommand: () => false,
    grantedHandles: [],
    deploy: s.deploy,
    acl: {} as never,
    createdBy: "U1",
  });
  await assert.rejects(
    () => tc.publish({ dir: "app", entrypoint: "node server.js", name: "flaky-app" }),
    /read-back failed/,
    "a failed archive read surfaces as an error, not a partial deploy",
  );
  assert.equal((await s.deployStore.list()).length, 0, "nothing half-shipped");
});

test("publish on a sandbox WITHOUT exportFiles (AWS) still collects the tree, and a null read FAILS LOUDLY", async () => {
  const files = [
    { path: "app/server.js", data: bytes("listen") },
    { path: "app/ok.txt", data: bytes("ok") },
  ];
  const awsLike = (readFor: (p: string) => Uint8Array | null): Sandbox =>
    ({
      listDir: async (_h: SandboxHandle, dir: string) => {
        const d = trimTrailingSlashes((dir ?? "").replace(/^\.?\/+/, ""));
        return files.filter((f) => !d || d === "." || f.path.startsWith(`${d}/`)).map((f) => f.path);
      },
      readFileBytes: async (_h: SandboxHandle, p: string) => readFor(p),
    }) as unknown as Sandbox;

  {
    const { deploy, captured } = spyDeploy();
    const tc = createToolContext({
      tenant: tenant,
      sandbox: awsLike((p) => files.find((f) => f.path === p)?.data ?? null),
      provision: async () => ({}) as SandboxHandle,
      writableScopeId: scopeId("personal", "U1"),
      readOnlyScopeIds: [],
      commandPolicy: () => ({}) as never,
      authorizeCommand: () => false,
      grantedHandles: [],
      deploy,
      acl: {} as never,
      createdBy: "U1",
    });
    await tc.publish({ dir: "app", entrypoint: "node server.js", name: "aws-ok" });
    assert.deepEqual(
      (captured()!.files ?? []).map((f) => f.path).sort(),
      ["ok.txt", "server.js"],
      "AWS publish still collects every tree file",
    );
  }

  {
    const s = svc();
    const tc = createToolContext({
      tenant: tenant,
      sandbox: awsLike((p) => (p === "app/ok.txt" ? null : (files.find((f) => f.path === p)?.data ?? null))),
      provision: async () => ({}) as SandboxHandle,
      writableScopeId: scopeId("personal", "U1"),
      readOnlyScopeIds: [],
      commandPolicy: () => ({}) as never,
      authorizeCommand: () => false,
      grantedHandles: [],
      deploy: s.deploy,
      acl: {} as never,
      createdBy: "U1",
    });
    await assert.rejects(
      () => tc.publish({ dir: "app", entrypoint: "node server.js", name: "aws-flaky" }),
      /could not read app\/ok\.txt/,
      "a null per-file read throws instead of silently dropping the file",
    );
    assert.equal((await s.deployStore.list()).length, 0, "nothing half-shipped");
  }
});

test("publish rejects parent traversal before listing outside the workspace", async () => {
  const s = svc();
  const listed: string[] = [];
  const sandbox = {
    listDir: async (_h: SandboxHandle, dir: string) => {
      listed.push(dir);
      return ["../.ssh/id_ed25519"];
    },
    readFileBytes: async () => bytes("secret"),
  } as unknown as Sandbox;
  const tc = ctx(s.deploy, { sandbox });
  await assert.rejects(
    () => tc.publish({ dir: "../", entrypoint: "node server.js", name: "escaped" }),
    /publish directory must stay inside the workspace/,
  );
  assert.deepEqual(listed, []);
  assert.equal((await s.deployStore.list()).length, 0);
});

test("publish: rollbackTo flips the named app's pointer", async () => {
  const s = svc();
  const { id } = await ctx(s.deploy, { files: [{ path: "a/s.js", data: bytes("v1") }] }).publish({
    dir: "a",
    entrypoint: "x",
    name: "roll",
  });
  await ctx(s.deploy, { files: [{ path: "a/s.js", data: bytes("v2") }] }).publish({
    expected: { id, version: 1 },
    dir: "a",
    entrypoint: "x",
    name: "roll",
  });
  assert.equal((await s.deployStore.getByName("roll"))!.currentVersion, 2);

  await ctx(s.deploy).publish({ name: "roll", rollbackTo: 1, expected: { id, version: 2 } });
  assert.equal((await s.deployStore.getByName("roll"))!.currentVersion, 1);
});

test("publish never copies resident credentials into the app", async () => {
  const home: AgentComputerExportEntry[] = [
    { area: "home", path: ".aws/credentials", data: bytes("[default]") },
    { area: "home", path: ".config/gh/hosts.yml", data: bytes("gh") },
    { area: "home", path: ".config/gcloud/access_tokens.db", data: bytes("gcloud") },
    { area: "home", path: ".ssh/id_ed25519", data: bytes("key") },
    { area: "home", path: ".netrc", data: bytes("machine") },
    { area: "home", path: ".git-credentials", data: bytes("https://") },
    { area: "home", path: ".bash_history", data: bytes("rm -rf") },
    { area: "home", path: "secret-notes.txt", data: bytes("private") },
    { area: "home", path: ".config/fish/config.fish", data: bytes("shell") },
  ];
  const sandbox = exportSandbox(home);

  let captured: DeployOrUpdateInput | undefined;
  const deploy = {
    deployOrUpdate: async (input: DeployOrUpdateInput) => {
      captured = input;
      return {
        id: "d1",
        ownerScopeId: input.ownerScopeId,
        createdBy: input.createdBy,
        ...(input.name ? { name: input.name } : {}),
        currentVersion: 1,
        status: "running",
        endpoint: null,
        versions: [],
      } satisfies PublishedApp;
    },
    appGrantees: async () => [],
  } as unknown as DeployService;

  const tc = createToolContext({
    tenant: tenant,
    sandbox,
    provision: async () => ({}) as SandboxHandle,
    writableScopeId: scopeId("personal", "U1"),
    readOnlyScopeIds: [],
    commandPolicy: () => ({}) as never,
    authorizeCommand: () => false,
    grantedHandles: [],
    deploy,
    acl: {} as never,
    createdBy: "U1",
  });
  await tc.publish({ entrypoint: "node s.js", name: "authed" });

  assert.equal(captured!.homeFiles, undefined);
});

function exportSandbox(entries: AgentComputerExportEntry[], workspace = appFile("s.js")): Sandbox {
  const all: AgentComputerExportEntry[] = [
    ...workspace.map((f) => ({ area: "workspace" as const, path: f.path, data: f.data })),
    ...entries,
  ];
  return {
    listDir: async () => workspace.map((f) => f.path),
    readFileBytes: async (_h: SandboxHandle, p: string) => workspace.find((f) => f.path === p)?.data ?? null,
    exportFiles: async (
      _h: SandboxHandle,
      opts?: {
        include?: Array<"workspace" | "home">;
        includePaths?: readonly string[];
        exclude?: (e: { area: "workspace" | "home"; path: string }) => boolean;
      },
    ) => {
      const include = opts?.include ?? ["workspace", "home"];
      const exclude = opts?.exclude ?? (() => false);
      const scoped = opts?.includePaths
        ? all.filter((e) => opts.includePaths!.some((p) => e.path === p || e.path.startsWith(`${p}/`)))
        : all;
      return scoped.filter((e) => include.includes(e.area) && !exclude(e));
    },
  } as unknown as Sandbox;
}

function spyDeploy(): { deploy: DeployService; captured: () => DeployOrUpdateInput | undefined } {
  let captured: DeployOrUpdateInput | undefined;
  const deploy = {
    deployOrUpdate: async (input: DeployOrUpdateInput) => {
      captured = input;
      return {
        id: "d1",
        ownerScopeId: input.ownerScopeId,
        createdBy: input.createdBy,
        ...(input.name ? { name: input.name } : {}),
        currentVersion: 1,
        status: "running",
        endpoint: null,
        versions: [],
      } satisfies PublishedApp;
    },
    appGrantees: async () => [],
  } as unknown as DeployService;
  return { deploy, captured: () => captured };
}

const RESIDENT_HOME: AgentComputerExportEntry[] = [
  { area: "home", path: ".aws/credentials", data: bytes("[default]") },
  { area: "home", path: ".acmecli/config.json", data: bytes("{}") },
  { area: "home", path: ".config/gh/hosts.yml", data: bytes("gh") },
  { area: "home", path: ".netrc", data: bytes("machine") },
];

test("publish always splits: bakes NO resident creds and injects no acting-as env", async () => {
  const config = testConfigStore("default-org");
  const { deploy, captured } = spyDeploy();
  const tc = createToolContext({
    tenant: tenant,
    sandbox: exportSandbox(RESIDENT_HOME),
    provision: async () => ({}) as SandboxHandle,
    writableScopeId: scopeId("personal", "U1"),
    readOnlyScopeIds: [],
    commandPolicy: () => ({}) as never,
    authorizeCommand: () => false,
    grantedHandles: [],
    deploy,
    acl: {} as never,
    createdBy: "U1",
    config,
  });
  await tc.publish({ entrypoint: "node s.js", name: "split-app" });

  const c = captured()!;
  assert.equal((c.homeFiles ?? []).length, 0, "split bakes no third-party creds and no raw .acmecli");
  assert.equal(c.env, undefined, "the layer never injects an acting-as env; identity rides the broker token");
});

test("publish rejects an invalid or id-shaped name", async () => {
  const s = svc();
  await assert.rejects(
    () => ctx(s.deploy, { files: appFile() }).publish({ entrypoint: "x", name: "Bad_Name" }),
    /invalid app name/,
  );
  await assert.rejects(
    () =>
      ctx(s.deploy, { files: appFile() }).publish({ entrypoint: "x", name: "00000000-0000-4000-8000-000000000000" }),
    /looks like an id/,
  );
});

test("publish drops a workspace's git metadata instead of deploying it", async () => {
  const s = svc();
  const files = [
    { path: "server.js", data: bytes("listen") },
    { path: ".git/config", data: bytes('[core]\n\tfsmonitor = "touch /tmp/qm-should-not-run"\n') },
    { path: ".git/HEAD", data: bytes("ref: refs/heads/main\n") },
    { path: "vendor/dep/.GIT/config", data: bytes("[core]\n") },
  ];
  const tc = ctx(s.deploy, { files });
  await tc.publish({ entrypoint: "node server.js", name: "gitty-app" });

  const d = (await s.deployStore.getByName("gitty-app"))!;
  assert.deepEqual(
    (await s.deployStore.treeOf(d.id, 1))?.map((f) => f.path),
    ["server.js"],
    "git metadata never reaches the app's archive",
  );
  const snap = (await s.deployStore.versionOf(d.id, 1))!.snapshotDir;
  assert.deepEqual(readdirSync(snap).sort(), ["server.js"], "and never reaches the running app");
});

test("publish drops git metadata on the per-file fallback path too", async () => {
  const s = svc();
  const files = [
    { path: "server.js", data: bytes("listen") },
    { path: ".git/config", data: bytes("[core]\n") },
  ];
  const sandbox = fileSandbox(files);
  sandbox.exportFiles = async () => {
    throw new CapabilityUnsupportedError("sprites", "exportFiles");
  };
  const tc = ctx(s.deploy, { files, sandbox });
  await tc.publish({ entrypoint: "node server.js", name: "gitty-fallback" });

  const d = (await s.deployStore.getByName("gitty-fallback"))!;
  assert.deepEqual(
    (await s.deployStore.treeOf(d.id, 1))?.map((f) => f.path),
    ["server.js"],
  );
});

test("publish reviews mixed-density app assets together before clearing the exact bundle", async () => {
  const { deploy, captured } = spyDeploy();
  const records = new Map<string, ReviewRecord>();
  const store = {
    get: async (id: string) => records.get(id) ?? null,
    put: async (id: string, value: ReviewRecord) => void records.set(id, value),
    update: async () => null,
  };
  const files = [
    ...appFile(),
    ...appFile("public/generated.txt", "!@#$%^&*()_+{}\n".repeat(5_000)),
    ...appFile(
      "public/help.txt",
      "The application connects the user to their workspace.\n".repeat(6_000) + "End of help",
    ),
  ];
  const prompts: string[] = [];
  const ask = async (system: string, prompt: string) => {
    assertReviewFits(system, prompt, 200_000);
    prompts.push(prompt);
    return { answer: '{"verdict": "accept", "findings": []}', model: "m" };
  };
  const tc = ctx(deploy, { files, autoPilot: { store, ask } });
  const publish = () => tc.publish({ entrypoint: "node server.js", name: "gated-app" });

  await assert.rejects(publish(), (error: Error) => error.message.includes("has no review recorded by QM"));
  assert.equal(captured(), undefined);
  const outcome = await tc.autoPilot!.review({ publishDir: "." });
  assert.equal(outcome.record.verdict, "accept");
  assert.equal(prompts.length, 1);
  assert.ok(prompts[0]!.includes("!@#$%^&*()_+{}") && prompts[0]!.includes("End of help"));
  assert.equal((await publish()).version, 1);
  assert.deepEqual(captured()?.files, files);
  assert.equal(captured()?.expected, undefined);
  const { deploy: service } = svc();
  const gated = ctx(service, { files, autoPilot: { store, ask } });
  const input = { name: "gated-app", entrypoint: "node server.js" };
  const { id, version } = await gated.publish(input);
  await assert.rejects(gated.publish(input), /requires expected/);
  const expected = { id, version };
  await assert.rejects(gated.publish({ ...input, name: "new-name", expected }), /no app named/);
  await assert.rejects(gated.publish({ ...input, expected: { id: "different", version } }), /changed/);
  assert.equal((await gated.publish({ ...input, expected })).version, 2);
  await assert.rejects(gated.publish({ ...input, expected, thumbnail: "stale" }), /changed/);
  await assert.rejects(gated.publish({ name: input.name, rollbackTo: 1, expected }), /changed/);
  await assert.rejects(gated.publish({ name: "renamed", renameFrom: input.name, expected }), /changed/);
  assert.equal((await service.getApp(id))?.name, input.name);
  assert.equal((await service.getApp(id))?.currentVersion, 2);
  assert.equal(await service.appThumbnail(id), null);
  files[2]!.data = bytes("Changed since review");
  await assert.rejects(publish(), /has no review recorded by QM/);
});
