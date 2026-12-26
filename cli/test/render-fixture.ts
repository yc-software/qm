import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { hostingProvider, type DeployContext } from "../src/backends/registry.ts";
import { loadConfigAt, parseConfigJson } from "../src/config.ts";
import { renderScaffold } from "../src/provider-scaffold.ts";
import { computedSecrets } from "../src/secrets.ts";

export function deployment(t: TestContext, auth = false) {
  const dir = mkdtempSync(join(tmpdir(), "qm-render-api-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bin = join(dir, "bin");
  mkdirSync(bin);
  writeFileSync(
    join(bin, "git"),
    `#!/bin/sh\ncommit=$(cat '${join(dir, "commit")}' 2>/dev/null || printf '%s' '${"a".repeat(40)}')\nprintf '%s\t%s\n' "$commit" "$4"\n`,
  );
  chmodSync(join(bin, "git"), 0o755);
  const originalPath = process.env.PATH;
  process.env.PATH = `${bin}:${originalPath}`;
  t.after(() => {
    process.env.PATH = originalPath;
  });
  const raw = parseConfigJson(
    renderScaffold.renderConfig("acme", "anthropic", "resend", { repo: "https://github.com/acme/qm", branch: "main" }),
  ) as Record<string, any>;
  raw.render.workspaceId = "tea-acme";
  raw.services = auth ? ["core", "auth"] : ["core"];
  raw.sandbox = {
    ...raw.sandbox,
    baseImage: `ghcr.io/yc-software/qm/sandbox-base:${"c".repeat(40)}@sha256:${"d".repeat(64)}`,
  };
  raw.env = {
    ...(auth ? { auth: { ...raw.env.auth, AUTH_ALLOWED_EMAIL_DOMAIN: "example.com" } } : {}),
    core: { ...raw.env.core },
  };
  delete raw.modelProvider;
  delete raw.secretEnv;
  const configPath = join(dir, "qm.config.jsonc");
  writeFileSync(configPath, JSON.stringify(raw));
  const config = loadConfigAt(configPath).config;
  writeFileSync(
    join(dir, ".env"),
    computedSecrets(config)
      .filter((secret) => secret.managedBy === "operator" && secret.required)
      .map((secret) => `${secret.name}=${"e".repeat(64)}`)
      .join("\n"),
  );
  const ctx: DeployContext = { config, configPath, configDir: dir, sandboxDir: join(dir, "sandbox"), target: "render" };
  return {
    ctx,
    backend: hostingProvider("render").createBackend(ctx),
    saved: () => JSON.parse(readFileSync(join(dir, "render.resources.json"), "utf8")),
    setCommit: (commit: string) => writeFileSync(join(dir, "commit"), commit),
  };
}
export type Deployment = ReturnType<typeof deployment>;
export function addReportsPlugin(d: Deployment): void {
  mkdirSync(join(d.ctx.configDir, "plugins", "reports"), { recursive: true });
  writeFileSync(join(d.ctx.configDir, "plugins", "reports", "Dockerfile"), "FROM node:24\n");
}
interface Service {
  id: string;
  name: string;
  type: string;
  ownerId: string;
  environmentId: string;
  slug: string;
  imagePath?: string;
  repo?: string;
  branch?: string;
  rootDir?: string;
  autoDeploy: string;
  suspended: string;
  serviceDetails: {
    url?: string;
    region: string;
    plan: string;
    runtime: string;
    numInstances: number;
    envSpecificDetails: { dockerCommand: string; dockerfilePath?: string; dockerContext?: string };
    healthCheckPath?: string;
    maxShutdownDelaySeconds?: number;
    disk?: { id: string; name: string; mountPath: string; sizeGB: number };
  };
}
interface Database {
  id: string;
  name: string;
  owner: { id: string };
  environmentId: string;
  region: string;
  plan: string;
  diskSizeGB: number;
  status: string;
  suspended: string;
}
interface Project {
  id: string;
  name: string;
  owner: { id: string };
  environmentIds: string[];
}
interface SandboxGroup {
  id: string;
  ownerId: string;
  name: string;
  region: string;
  isDefault: boolean;
  environmentId?: string | null;
}
interface CustomDomainRecord {
  id: string;
  name: string;
  domainType: "apex" | "subdomain";
  publicSuffix: string;
  verificationStatus: "verified" | "unverified";
  redirectForName: string;
  createdAt: string;
  server: { id: string; name: string };
}
export interface Call {
  path: string;
  method: string;
  body: any;
  url: URL;
}
function renderState() {
  return {
    calls: [] as Call[],
    services: new Map<string, Service>(),
    envs: new Map<string, Record<string, string>>(),
    runtimeEnvs: new Map<string, Record<string, string>>(),
    deployEnvs: new Map<string, Record<string, string>>(),
    deploys: new Map<string, { id: string; status: string; commit?: { id: string } }>(),
    deploysById: new Map<string, { id: string; serviceId?: string; status: string; commit?: { id: string } }>(),
    projects: new Map<string, Project>(),
    customDomains: new Map<string, CustomDomainRecord[]>(),
    database: undefined as Database | undefined,
    sandboxGroup: undefined as SandboxGroup | undefined,
    intercept: undefined as ((call: Call) => Response | undefined | Promise<Response | undefined>) | undefined,
    nextDeployStatus: "live",
    automaticDeployStatus: "build_in_progress",
    nextJobStatus: "succeeded",
    next: 0,
  };
}
type RenderState = ReturnType<typeof renderState>;
type Handler = (state: RenderState, d: Deployment, request: Call) => Response | undefined;
const empty = () => new Response(null, { status: 204 });
const missing = () => new Response(null, { status: 404 });
const named = <T extends { id: string; name: string }>(items: Iterable<T>, url: URL) =>
  [...items].filter((item) => !url.searchParams.has("name") || item.name === url.searchParams.get("name"));

function recordDeploy(
  state: RenderState,
  serviceId: string,
  status: string,
  commit: { id: string } | undefined,
  environment?: Record<string, string>,
) {
  const deploy = { id: `dep-${++state.next}`, serviceId, status, commit };
  state.deploys.set(serviceId, deploy);
  state.deploysById.set(deploy.id, deploy);
  if (environment) {
    state.deployEnvs.set(deploy.id, environment);
    state.runtimeEnvs.set(serviceId, environment);
  }
  return deploy;
}

function applicationRequest(state: RenderState, d: Deployment, { path, url }: Call): Response {
  if (path === "/healthz") return new Response("ok");
  if (path === "/v1/deployment-layer") {
    assert.ok([state.services.get("srv-acme-core")!.serviceDetails.url, d.ctx.config.apiUrl].includes(url.origin));
    return Response.json({ status: "applied", durable: true, version: 1 });
  }
  throw new Error(`Unexpected application request ${path}`);
}

function projectRequest(state: RenderState, d: Deployment, { path, method, body, url }: Call) {
  if (path === "/owners/tea-acme") return Response.json({ id: "tea-acme" });
  if (path === "/projects") {
    if (method === "GET")
      return Response.json(named(state.projects.values(), url).map((project) => ({ project, cursor: project.id })));
    assert.deepEqual(body, { name: "acme-qm", ownerId: "tea-acme", environments: [{ name: "production" }] });
    assert.deepEqual(d.saved().pendingCreate, { collection: "projects", name: "acme-qm" });
    const project = { id: "prj-acme", name: body.name, owner: { id: body.ownerId }, environmentIds: ["evm-acme"] };
    state.projects.set(project.id, project);
    return Response.json(project);
  }
  if (path === "/projects/prj-acme")
    return state.projects.has("prj-acme") ? Response.json(state.projects.get("prj-acme")) : missing();
  if (path === "/environments/evm-acme")
    return Response.json({ id: "evm-acme", name: "production", projectId: "prj-acme" });
  return undefined;
}

function postgresRequest(state: RenderState, d: Deployment, { path, method, body }: Call) {
  if (path === "/postgres") {
    if (method === "GET") return Response.json(state.database ? [{ postgres: state.database, cursor: "pg" }] : []);
    assert.equal(body.environmentId, "evm-acme");
    assert.equal(body.ownerId, "tea-acme");
    assert.equal(body.version, "18");
    assert.deepEqual(body.ipAllowList, []);
    state.database = {
      id: "dpg-acme",
      name: body.name,
      owner: { id: body.ownerId },
      environmentId: body.environmentId,
      region: body.region,
      plan: body.plan,
      diskSizeGB: body.diskSizeGB,
      status: "available",
      suspended: "not_suspended",
    };
    return Response.json(state.database);
  }
  if (path === "/postgres/dpg-acme/connection-info")
    return Response.json({
      internalConnectionString: "postgresql://qm:private-password@pg/qm",
    });
  if (path === "/postgres/dpg-acme") {
    if (!state.database) return missing();
    if (method === "DELETE") {
      state.database = undefined;
      return empty();
    }
    if (method === "PATCH") Object.assign(state.database, body);
    return Response.json(state.database);
  }
  return undefined;
}

function createService(state: RenderState, d: Deployment, { path, method, body, url }: Call) {
  if (path !== "/services") return undefined;
  if (method === "GET")
    return Response.json(named(state.services.values(), url).map((service) => ({ service, cursor: service.id })));
  assert.equal(body.environmentId, "evm-acme");
  if (body.repo) {
    assert.equal(body.image, undefined);
    assert.equal(body.serviceDetails.runtime, "docker");
    assert.equal(body.rootDir, "");
    assert.equal(body.serviceDetails.envSpecificDetails.dockerContext, ".");
    assert.match(body.serviceDetails.envSpecificDetails.dockerfilePath, /^(deploy|plugins)\/.+\/Dockerfile$/);
  } else {
    assert.equal(body.image.ownerId, "tea-acme");
    assert.equal(body.serviceDetails.runtime, "image");
  }
  if (body.serviceDetails.disk && body.serviceDetails.maxShutdownDelaySeconds !== undefined)
    return Response.json({ message: "Disk services cannot set maxShutdownDelaySeconds" }, { status: 400 });
  assert.equal(body.autoDeploy, "no");
  assert.ok(d.saved().pendingCreate);
  const id = `srv-${body.name}`;
  const service: Service = {
    ...body,
    id,
    slug: `${body.name}-assigned`,
    imagePath: body.image?.imagePath,
    suspended: "not_suspended",
    serviceDetails: {
      ...body.serviceDetails,
      url:
        body.type === "private_service" ? `${body.name}-assigned:10000` : `https://${body.name}-assigned.onrender.com`,
      ...(body.serviceDetails.disk ? { disk: { ...body.serviceDetails.disk, id: "dsk-minio" } } : {}),
    },
  };
  state.services.set(id, service);
  state.envs.set(
    id,
    Object.fromEntries(body.envVars.map((env: { key: string; value: string }) => [env.key, env.value])),
  );
  const deploy = recordDeploy(state, id, state.automaticDeployStatus, { id: "b".repeat(40) });
  return Response.json({ service, deployId: deploy.id });
}

function updateService(service: Service, { method, body }: Call) {
  if (method !== "PATCH") return Response.json(service);
  assert.equal(body.environmentId, undefined);
  assert.equal(body.serviceDetails.numInstances, undefined);
  if (service.serviceDetails.disk && body.serviceDetails.maxShutdownDelaySeconds !== undefined)
    return Response.json({ message: "Disk services cannot set maxShutdownDelaySeconds" }, { status: 400 });
  service.autoDeploy = body.autoDeploy;
  if (body.repo) {
    assert.equal(body.image, undefined);
    assert.equal(body.serviceDetails.runtime, "docker");
    service.repo = body.repo;
    service.branch = body.branch;
    service.rootDir = body.rootDir;
    delete service.imagePath;
  } else {
    assert.equal(body.serviceDetails.runtime, "image");
    service.imagePath = body.image.imagePath;
    delete service.repo;
    delete service.branch;
  }
  Object.assign(service.serviceDetails, body.serviceDetails);
  return Response.json(service);
}

function envRequest(state: RenderState, id: string, { path, method, body }: Call) {
  if (path === `/services/${id}/env-vars`) {
    if (method === "GET")
      return Response.json(
        Object.entries(state.envs.get(id)!).map(([key, value]) => ({ envVar: { key, value }, cursor: key })),
      );
    state.envs.set(id, Object.fromEntries(body.map((item: { key: string; value: string }) => [item.key, item.value])));
    return empty();
  }
  if (path === `/services/${id}/secret-files`) return empty();
  if (path.startsWith(`/services/${id}/env-vars/`)) {
    state.envs.get(id)![decodeURIComponent(path.split("/").at(-1)!)] = body.value;
    return empty();
  }
  return undefined;
}

function domainRequest(state: RenderState, service: Service, { path, method, body }: Call) {
  const id = service.id;
  if (path === `/services/${id}/custom-domains`) {
    const domains = state.customDomains.get(id) ?? [];
    if (method === "GET")
      return Response.json(domains.map((customDomain) => ({ customDomain, cursor: customDomain.id })));
    const record = (name: string, redirectForName: string): CustomDomainRecord => ({
      id: `cd-${++state.next}`,
      name,
      domainType: name.split(".").length > 2 ? "subdomain" : "apex",
      publicSuffix: name.split(".").at(-1)!,
      verificationStatus: "unverified",
      redirectForName,
      createdAt: "2026-09-21T00:00:00Z",
      server: { id, name: service.name },
    });
    const domain = record(body.name, "");
    const created = domain.domainType === "apex" ? [domain, record(`www.${domain.name}`, domain.name)] : [domain];
    state.customDomains.set(id, [...domains, ...created]);
    return Response.json(created, { status: 201 });
  }
  if (path.startsWith(`/services/${id}/custom-domains/`)) {
    const key = decodeURIComponent(path.split("/")[4]!);
    const domain = (state.customDomains.get(id) ?? []).find((item) => item.id === key || item.name === key);
    if (!domain) return missing();
    if (path.endsWith("/verify")) return new Response("Custom domain verification triggered", { status: 202 });
    return Response.json(domain);
  }
  return undefined;
}

function listDeploys(state: RenderState, id: string, url: URL) {
  const latest = state.deploys.get(id);
  const history = [...state.deploysById.values()]
    .reverse()
    .filter((deploy) => deploy.serviceId === id && deploy.id !== latest?.id);
  return Response.json(
    [...(latest ? [latest] : []), ...history]
      .filter((deploy) => !url.searchParams.has("status") || url.searchParams.getAll("status").includes(deploy.status))
      .slice(0, Number(url.searchParams.get("limit") ?? 100))
      .map((deploy) => ({ deploy })),
  );
}

function deployRequest(state: RenderState, id: string, { path, method, body, url }: Call) {
  if (path === `/services/${id}/rollback`) {
    const source = state.deploysById.get(body.deployId);
    if (!source) return missing();
    return Response.json(recordDeploy(state, id, "live", source.commit, { ...state.deployEnvs.get(source.id) }));
  }
  if (path === `/services/${id}/deploys`) {
    if (method === "GET") return listDeploys(state, id, url);
    return Response.json(
      recordDeploy(state, id, state.nextDeployStatus, { id: body.commitId }, { ...state.envs.get(id) }),
    );
  }
  if (path.endsWith("/cancel") && path.includes("/deploys/")) {
    const deploy = state.deploysById.get(path.split("/").at(-2)!);
    if (!deploy) return missing();
    deploy.status = "canceled";
    return empty();
  }
  if (path.startsWith(`/services/${id}/deploys/`)) {
    const deploy = state.deploysById.get(path.split("/").at(-1)!);
    return deploy ? Response.json(deploy) : missing();
  }
  return undefined;
}

function jobRequest(state: RenderState, service: Service, { path, method }: Call) {
  const id = service.id;
  if (path === `/services/${id}/jobs` && method === "POST")
    return Response.json({ id: "job-acmecanary", serviceId: id, status: "pending" }, { status: 201 });
  if (path === `/services/${id}/jobs/job-acmecanary`)
    return Response.json({ id: "job-acmecanary", serviceId: id, status: state.nextJobStatus });
  if (path === `/services/${id}/jobs/job-acmecanary/cancel` && method === "POST")
    return Response.json({ id: "job-acmecanary", serviceId: id, status: "canceled" });
  if (path.endsWith("/suspend") || path.endsWith("/resume")) {
    service.suspended = path.endsWith("/suspend") ? "suspended" : "not_suspended";
    if (service.suspended === "not_suspended")
      recordDeploy(state, id, state.automaticDeployStatus, { id: "b".repeat(40) });
    return empty();
  }
  return undefined;
}

function serviceRequest(state: RenderState, d: Deployment, request: Call) {
  if (!request.path.startsWith("/services/")) return undefined;
  const id = request.path.split("/")[2]!;
  const service = state.services.get(id);
  if (!service) return missing();
  if (request.path === `/services/${id}`) {
    if (request.method !== "DELETE") return updateService(service, request);
    state.services.delete(id);
    return empty();
  }
  return (
    envRequest(state, id, request) ??
    domainRequest(state, service, request) ??
    deployRequest(state, id, request) ??
    jobRequest(state, service, request)
  );
}

function diskRequest(state: RenderState, d: Deployment, { path, method, body }: Call) {
  if (path !== "/disks/dsk-minio" || method !== "PATCH") return undefined;
  state.services.get("srv-acme-minio")!.serviceDetails.disk!.sizeGB = body.sizeGB;
  return empty();
}

function sandboxRequest(_state: RenderState, _d: Deployment, { path, method }: Call) {
  if (method !== "GET") return undefined;
  if (path === "/sandboxes" || path === "/shared-filesystems") return Response.json([]);
  return undefined;
}

function logRequest(state: RenderState, d: Deployment, { path }: Call) {
  if (path !== "/logs") return undefined;
  return Response.json({
    logs: [{ id: "log-a", timestamp: "2026-09-12T00:00:00Z", message: "ready" }],
    hasMore: false,
  });
}

function sandboxGroupRequest(state: RenderState, _d: Deployment, { path, method, body, url }: Call) {
  if (path === "/sandbox-groups") {
    if (method === "GET") {
      assert.equal(url.searchParams.has("name"), false);
      return Response.json(state.sandboxGroup ? [{ sandboxGroup: state.sandboxGroup, cursor: "sbg" }] : []);
    }
    assert.deepEqual(body, {
      name: "acme-sandboxes",
      ownerId: "tea-acme",
      environmentId: "evm-acme",
    });
    state.sandboxGroup = { id: "sbg-acme", isDefault: false, region: "oregon", ...body };
    return Response.json(state.sandboxGroup);
  }
  if (path === "/sandbox-groups/sbg-acme") {
    if (!state.sandboxGroup) return missing();
    if (method === "DELETE") {
      state.sandboxGroup = undefined;
      return empty();
    }
    return Response.json(state.sandboxGroup);
  }
  return undefined;
}

const renderHandlers: Handler[] = [
  projectRequest,
  postgresRequest,
  sandboxGroupRequest,
  createService,
  serviceRequest,
  diskRequest,
  sandboxRequest,
  logRequest,
];

function renderRequest(state: RenderState, d: Deployment, request: Call) {
  for (const handle of renderHandlers) {
    const response = handle(state, d, request);
    if (response) return response;
  }
  throw new Error(`Unexpected Render request ${request.method} ${request.path}`);
}

function cloud(t: TestContext, d: Deployment) {
  const state = renderState();
  t.mock.method(globalThis, "fetch", async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const path = url.origin === "https://api.render.com" ? url.pathname.slice(3) : url.pathname;
    const method = init?.method ?? "GET";
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    const call = { path, method, body, url };
    state.calls.push(call);
    const intercepted = await state.intercept?.(call);
    if (intercepted) return intercepted;
    if (url.origin !== "https://api.render.com") return applicationRequest(state, d, call);
    assert.equal(new Headers(init?.headers).get("authorization"), `Bearer ${"e".repeat(64)}`);
    return renderRequest(state, d, call);
  });
  return state;
}

export function fakeRender(t: TestContext, auth = false) {
  const d = deployment(t, auth);
  return { d, c: cloud(t, d) };
}

export async function deployedRender(t: TestContext, auth = false) {
  const render = fakeRender(t, auth);
  await render.d.backend.up({ dryRun: false });
  return render;
}

export const deployedCommits = (calls: Call[]) =>
  calls
    .filter((call) => call.method === "POST" && call.path.endsWith("/deploys"))
    .map((call) => (call.body as { commitId: string }).commitId);

export const writes = (calls: Call[]) =>
  calls.filter((call) => call.url.origin === "https://api.render.com" && call.method !== "GET");
