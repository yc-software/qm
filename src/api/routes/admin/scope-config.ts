import { parseScopeId, type Principal } from "../../../types.ts";
import { COMPACT_KEEP_PERCENT } from "../../../agent/context-compaction.ts";
import { encodeRef, serviceCredRef } from "../../../acl/resource-ref.ts";
import { computeRetention } from "../../../admin/retention.ts";
import {
  FAST_MODE_MODEL_IDS,
  modelCatalogFor,
  embeddingModelCatalog,
  defaultModel,
  modelServiceable,
  resolveModel,
  HISTORY_BUDGET_DEFAULT_TOKENS,
} from "../../../model/pi-models.ts";
import {
  builtInModelCatalog,
  cachedModelCatalog,
  selectableCatalog,
  selectableModelCatalog,
  type ModelCatalogEntry,
} from "../../../model/model-catalog.ts";
import { sendJson } from "../../http.ts";
import { activePrincipal, adminActorFrom, audit, authorizeAdmin, orgScope } from "../shared.ts";
import { ADMIN_RESOURCES, ADMIN_RESOURCE_BY_ID, adminResourceManifest } from "../admin-resources.ts";
import { tenantOf, type ApiCtx } from "../route.ts";
import type { Tenant } from "../../../tenants/context.ts";
import {
  composePolicy,
  defaultOrgPolicy,
  evaluateCommand,
  parseCommandPolicy,
} from "../../../policy/command-policy.ts";
import { isHostDenied } from "../../../resolution/egress-policy.ts";
import { discoverScopes } from "./common.ts";
import { actionApproved } from "../../action-approval.ts";
import { scopeActivity } from "./scope-activity.ts";
import { reportFailure, swallowAs } from "../../../util/errors.ts";

export async function putScopeConfig(ctx: ApiCtx): Promise<void> {
  const { res, deps, params, body } = ctx;
  const targetScope = params.scope!;
  const resource = params.resource!;

  const actor = await authorizeAdmin(ctx, targetScope);
  if (!actor) return;
  if (resource === "command-policy-simulate") {
    const command = (body as { command?: unknown }).command;
    if (typeof command !== "string" || !command.trim())
      return sendJson(res, 400, { error: "bad_request", message: "command is required" });
    const supplied = (body as { policy?: unknown }).policy;
    const parsed = supplied === undefined ? null : parseCommandPolicy(supplied);
    if (parsed && "error" in parsed) return sendJson(res, 400, { error: "bad_request", message: parsed.error });
    const targetKind = parseScopeId(targetScope).kind;
    const target =
      parsed?.policy ??
      deps.config.getCommandPolicy(targetScope) ??
      (targetKind === "org" ? defaultOrgPolicy() : { mode: "denylist" as const, rules: [] });
    const orgPolicy = deps.config.getCommandPolicy(orgScope(deps)) ?? defaultOrgPolicy();
    const effective = targetKind === "org" ? target : composePolicy(orgPolicy, target);
    const result = evaluateCommand(command, effective);
    const effectiveRuleIndex = result.approvalKey
      ? effective.rules.findIndex((rule) => rule.pattern === result.approvalKey)
      : -1;
    const orgRuleCount = targetKind === "org" ? 0 : orgPolicy.rules.length;
    let ruleSource: "organization" | "scope" | null = null;
    if (effectiveRuleIndex >= 0) ruleSource = effectiveRuleIndex < orgRuleCount ? "organization" : "scope";
    const ruleIndex = effectiveRuleIndex < 0 ? null : effectiveRuleIndex - (ruleSource === "scope" ? orgRuleCount : 0);
    audit(ctx, {
      principalId: actor.id,
      action: "command-policy.simulate",
      resource: "command-policy",
      scopeLabel: targetScope,
    });
    return sendJson(res, 200, {
      ok: true,
      decision: result.decision,
      reason: result.reason ?? null,
      matched: result.matched ?? null,
      ruleSource,
      ruleIndex,
      deploymentRulesEvaluated: false,
    });
  }

  const desc = ADMIN_RESOURCE_BY_ID.get(resource);
  if (!desc) return sendJson(res, 404, { error: "not_found", message: `unknown admin resource: ${resource}` });
  if (desc.authz === "org-admin" && actor.role !== "org_admin")
    return sendJson(res, 403, { error: "forbidden", message: "org admin access required" });
  const said = ctx.capability
    ? await desc.signOffSummary?.(ctx).catch(swallowAs(`admin: ${resource} sign-off summary`, undefined))
    : undefined;
  if (!(await actionApproved(ctx, { summary: said ?? `Change ${resource} for ${targetScope}` }))) return;
  if (desc.refreshesModels) await deps.refreshModels();
  const lockScope = resource === "teams" ? orgScope(deps) : targetScope;
  return deps.advisoryLock.withLock(`admin-governance:${lockScope}`, async () => {
    try {
      const result = await desc.apply(ctx, actor, targetScope);
      if ("error" in result) {
        return sendJson(res, result.status ?? 400, { error: result.code ?? "bad_request", message: result.error });
      }
    } catch (err) {
      await deps.config
        .refreshScope(targetScope)
        .catch((error) => reportFailure("admin scope refresh after failed write", error));
      throw err;
    }
    audit(ctx, { principalId: actor.id, action: `${resource}.update`, resource, scopeLabel: targetScope });
    return sendJson(res, 200, { ok: true, scopeId: targetScope, resource });
  });
}

export async function getAdminResources(ctx: ApiCtx): Promise<void> {
  const { res, deps } = ctx;
  const scope = orgScope(deps);
  const actor = await authorizeAdmin(ctx, scope);
  if (!actor) return;
  await deps.refreshModels();
  audit(ctx, { principalId: actor.id, action: "resources.read", resource: "resources", scopeLabel: scope });
  return sendJson(res, 200, { resources: adminResourceManifest() });
}

export async function adminPermissions(deps: ApiCtx["deps"], tenant: Tenant, actor: Principal) {
  if (!(await activePrincipal(deps, actor.id))) return null;
  const status = await deps.admin.adminStatusOf(tenant, actor);
  let permissions: string[] = [];
  if (status.role === "org_admin") permissions = ["admin"];
  else if (status.role === "owner") permissions = status.developer ? ["owner", "developer"] : ["owner"];
  return { ...status, permissions };
}

export async function whoami(ctx: ApiCtx): Promise<void> {
  const { res, deps } = ctx;
  const actor = adminActorFrom(ctx);
  const status = actor ? await adminPermissions(deps, tenantOf(ctx), actor) : null;
  if (!actor || !status) return sendJson(res, 200, { isAdmin: false, permissions: [] });
  audit(ctx, {
    principalId: actor.id,
    action: "admin.whoami",
    resource: "whoami",
    scopeLabel: status.scopeId ?? actor.id,
  });
  return sendJson(res, 200, status);
}

export async function listAdminScopes(ctx: ApiCtx): Promise<void> {
  const { res, app, deps } = ctx;
  const scope = orgScope(deps);
  const actor = await authorizeAdmin(ctx, scope);
  if (!actor) return;
  audit(ctx, { principalId: actor.id, action: "scopes.read", resource: "scopes", scopeLabel: scope });
  const view = ctx.url.searchParams.get("view");
  if (view === "picker") return pickScopes(ctx);
  const flagTargets = view === "flag-targets";
  const [sessionScopes, crons, publishedApps, skills, environmentRows, environmentScopes] = await Promise.all([
    deps.sessions.distinctScopes(),
    app.listCrons(),
    app.listApps(),
    app.listSkills(),
    flagTargets ? [] : app.listEnvironments(),
    flagTargets ? deps.environments?.targetScopes(tenantOf(ctx)) : undefined,
  ]);
  const environments = environmentRows.map(({ environment, attachments }) => ({
    id: environment.id,
    name: environment.name,
    ownerActorId: environment.ownerActorId,
    attachedScopes: attachments.map((attachment) => attachment.scopeId).sort(),
  }));
  const owners = [
    ...crons.map((c) => c.ownerScopeId),
    ...publishedApps.map((d) => d.ownerScopeId),
    ...skills.map((s) => s.scopeId),
    ...environments.map((environment) => environment.id),
    ...environments.flatMap((environment) => environment.attachedScopes),
    ...(environmentScopes ?? []),
  ];
  const labels = await discoverScopes(app, deps, tenantOf(ctx), owners, { flagTargets, sessionScopes });
  if (flagTargets)
    return sendJson(res, 200, {
      scopes: [...labels].map(([scopeId, label]) => ({ scopeId, label: label || scopeId })),
    });
  const environmentById = new Map(environments.map((environment) => [environment.id, environment]));
  const attachmentByScope = new Map(
    environments.flatMap((environment) =>
      environment.attachedScopes.map((attachedScope) => [attachedScope, environment] as const),
    ),
  );
  const activity = scopeActivity(deps.sessions);
  const countBy = (ids: string[]): Map<string, number> => {
    const m = new Map<string, number>();
    for (const id of ids) m.set(id, (m.get(id) ?? 0) + 1);
    return m;
  };
  const cronN = countBy(crons.map((c) => c.ownerScopeId));
  const appN = countBy(publishedApps.map((d) => d.ownerScopeId));
  const skillN = countBy(skills.map((s) => s.scopeId));
  const scopes = [...labels].map(([id, label]) => {
    const counts = activity?.byScope.get(id);
    return {
      scopeId: id,
      ...(label ? { label } : {}),
      ...(environmentById.get(id)?.name ? { environmentName: environmentById.get(id)!.name } : {}),
      ...(attachmentByScope.has(id)
        ? {
            environmentAttachment: {
              environmentId: attachmentByScope.get(id)!.id,
              environmentName: attachmentByScope.get(id)!.name,
            },
          }
        : {}),
      ...(activity
        ? {
            sessions: counts?.conversations ?? 0,
            backgroundSessions: (counts?.crons ?? 0) + (counts?.background ?? 0),
            lastActivity: counts?.lastActivity ?? 0,
          }
        : {}),
      crons: cronN.get(id) ?? 0,
      apps: appN.get(id) ?? 0,
      skills: skillN.get(id) ?? 0,
    };
  });
  scopes.sort((a, b) => (b.lastActivity ?? 0) - (a.lastActivity ?? 0) || a.scopeId.localeCompare(b.scopeId));
  return sendJson(res, 200, {
    scopeId: scope,
    scopes,
    environments,
    ...(activity ? { activityAsOf: activity.asOf } : {}),
  });
}

const PICKER_MATCHES = 25;

async function pickScopes(ctx: ApiCtx): Promise<void> {
  const { res, app, deps, url } = ctx;
  const ids = url.searchParams.getAll("scope");
  const labels = await discoverScopes(app, deps, tenantOf(ctx), ids);
  const known = Object.fromEntries(ids.flatMap((id) => (labels.get(id) ? [[id, labels.get(id)!]] : [])));
  const query = url.searchParams.get("q");
  if (query === null) return sendJson(res, 200, { labels: known });
  const needle = query.trim().toLowerCase();
  const activity = scopeActivity(deps.sessions)?.byScope;
  const runsOnly = (id: string) => parseScopeId(id).kind === "group" && activity?.get(id)?.conversations === 0;
  const lastActivity = (id: string) => activity?.get(id)?.lastActivity ?? 0;
  const found = [...labels]
    .filter(
      ([id, label]) =>
        parseScopeId(id).kind !== "org" &&
        !runsOnly(id) &&
        (id.toLowerCase().includes(needle) || label.toLowerCase().includes(needle)),
    )
    .sort(([a], [b]) => lastActivity(b) - lastActivity(a) || a.localeCompare(b));
  return sendJson(res, 200, {
    labels: known,
    matches: found.slice(0, PICKER_MATCHES).map(([scopeId, label]) => ({ scopeId, label })),
    more: found.length > PICKER_MATCHES,
  });
}

interface ScopeEnvironmentMetadata {
  environment?: { id: string; name: string; ownerActorId: string | null };
  environmentAttachment?: { environmentId: string; environmentName: string | null };
}

async function scopeEnvironmentMetadata(deps: ApiCtx["deps"], targetScope: string): Promise<ScopeEnvironmentMetadata> {
  const store = deps.environments;
  if (!store) return {};

  const [environment, attachment] = await Promise.all([store.get(targetScope), store.getAttachment(targetScope)]);
  const metadata: ScopeEnvironmentMetadata = {};
  if (environment?.name) {
    metadata.environment = {
      id: environment.id,
      name: environment.name,
      ownerActorId: environment.ownerActorId,
    };
  }
  if (attachment) {
    const attachedEnvironment = await store.get(attachment.environmentId);
    metadata.environmentAttachment = {
      environmentId: attachment.environmentId,
      environmentName: attachedEnvironment?.name ?? null,
    };
  }
  return metadata;
}

const SETTINGS_RESOURCES = {
  governance: [
    "baseModel",
    "runtime",
    "securityPosture",
    "sharingPosture",
    "approvalGrantModes",
    "commandPolicy",
    "ambientPolicy",
    "egress",
    "orgAmbient",
  ],
  customize: ["soul", "branding", "appHandle", "featureFlags", "decisions"],
  "slack-settings": ["externalSlackParticipants", "channelHeaderPinDefault", "ackEmoji"],
  models: [
    "baseModel",
    "runtime",
    "cronRuntime",
    "subagentRuntime",
    "fallbackRuntime",
    "appEditRuntime",
    "webuiModels",
    "interactiveFastMode",
    "individualModelAuth",
    "memoryEmbeddingModel",
    "browseMaxSteps",
    "compactionKeepPercent",
    "historyBudgetTokens",
  ],
  credentials: [],
  connectors: ["connectors"],
  onboarding: ["baseModel", "runtime"],
} satisfies Record<string, string[]>;

type SettingsView = keyof typeof SETTINGS_RESOURCES;

async function scopeServiceCredentials(deps: ApiCtx["deps"], tenant: Tenant, targetScope: string) {
  const [credentials, grants] = await Promise.all([
    deps.serviceCreds.listServiceCredentials(targetScope),
    deps.acl.find(tenant, { ownerScopeId: targetScope, kind: "service-cred" }) ?? [],
  ]);
  const grantees = new Map<string, string[]>();
  for (const grant of grants) {
    const scopes = grantees.get(grant.ref) ?? [];
    scopes.push(grant.granteeScopeId);
    grantees.set(grant.ref, scopes);
  }
  return credentials.map((credential) => ({
    ...credential,
    grantees: grantees.get(encodeRef(serviceCredRef(credential.slug))) ?? [],
  }));
}

export async function getCredentialUsageSummary(ctx: ApiCtx): Promise<void> {
  const targetScope = ctx.params.scope!;
  if (!targetScope || targetScope.includes("/")) return sendJson(ctx.res, 404, { error: "not_found" });
  if (!(await authorizeAdmin(ctx, targetScope))) return;
  const credentials = await ctx.deps.serviceCreds.listServiceCredentials(targetScope);
  const summaries = await ctx.deps.credentialUsage.summary(
    tenantOf(ctx),
    credentials.map((credential) => credential.slug),
  );
  return sendJson(ctx.res, 200, { summaries });
}

async function scopeEgress(deps: ApiCtx["deps"], targetScope: string) {
  const scopeProfile = (await deps.sandbox.profileFor?.(targetScope)) ?? deps.sandbox.profile;
  const declaredEgress = scopeProfile?.egressEnforcement ?? deps.egressDeclaredEnforcement;
  const effectiveEgressFidelity = deps.egressControlPlaneConfigured ? declaredEgress : "none";
  let egressReason = "ready";
  if (declaredEgress !== "domain") egressReason = "backend_unsupported";
  else if (effectiveEgressFidelity !== "domain") egressReason = "control_plane_unconfigured";
  const orgEgress = deps.config.getEgress(orgScope(deps));
  const targetEgress = deps.config.getEgress(targetScope);
  const effectiveEgressPolicy = {
    deniedHosts: [...new Set([...(orgEgress?.deniedHosts ?? []), ...(targetEgress?.deniedHosts ?? [])])],
    allowedHosts: [] as string[],
  };
  effectiveEgressPolicy.allowedHosts = [
    ...new Set([...(orgEgress?.allowedHosts ?? []), ...(targetEgress?.allowedHosts ?? [])]),
  ].filter((host) => !isHostDenied(host, effectiveEgressPolicy.deniedHosts));
  return {
    egressEnforcement: {
      backend: scopeProfile?.backend ?? deps.sandboxBackend,
      declaredFidelity: declaredEgress,
      effectiveFidelity: effectiveEgressFidelity,
      fidelity: effectiveEgressFidelity,
      active: effectiveEgressFidelity === "domain",
      reason: egressReason,
    },
    egressEffective: effectiveEgressPolicy,
  };
}

async function scopeModelOptions(deps: ApiCtx["deps"], values: Record<string, unknown>, nonblocking: boolean) {
  const managedKeys = await deps.modelCredentials.availability();
  const cached = managedKeys.openrouter && nonblocking ? cachedModelCatalog(deps.modelCredentialFetch) : undefined;
  const catalog =
    cached?.models ??
    (managedKeys.openrouter ? await selectableModelCatalog(deps.modelCredentialFetch) : builtInModelCatalog());
  const runtime = values.runtime as { modelId?: unknown } | null | undefined;
  let currentId = defaultModel(deps.baseModelDefault);
  if (typeof values.baseModel === "string") currentId = values.baseModel;
  if (typeof runtime?.modelId === "string") currentId = runtime.modelId;
  const resolvedCurrent = resolveModel(currentId);
  const preserveCurrent = typeof runtime?.modelId === "string" || (nonblocking && !resolvedCurrent);
  const currentModel: ModelCatalogEntry = {
    id: currentId,
    name: resolvedCurrent?.name ?? currentId + " (configured)",
    provider: resolvedCurrent?.provider ?? "",
  };
  const purposeRuntimes = [
    values.cronRuntime,
    values.subagentRuntime,
    values.fallbackRuntime,
    values.appEditRuntime,
  ].filter(
    (value): value is { modelId: string } => !!value && typeof (value as { modelId?: unknown }).modelId === "string",
  );
  const models = selectableCatalog(catalog);
  if (preserveCurrent && !models.some((model) => model.id === currentModel.id)) models.push(currentModel);
  for (const runtime of purposeRuntimes) {
    if (!models.some((model) => model.id === runtime.modelId))
      models.push({
        id: runtime.modelId,
        name: resolveModel(runtime.modelId)?.name ?? `${runtime.modelId} (configured)`,
        provider: resolveModel(runtime.modelId)?.provider ?? "",
      });
  }
  const baseModelOptions = models.filter(
    (model) =>
      modelServiceable(model.id, managedKeys) ||
      (preserveCurrent && currentModel.id === model.id) ||
      purposeRuntimes.some((runtime) => runtime.modelId === model.id),
  );
  return {
    ...(cached?.refreshing ? { modelCatalogRefreshing: true } : {}),
    baseModelDefault: defaultModel(deps.baseModelDefault),
    baseModelOptions,
    modelCatalog: modelCatalogFor(baseModelOptions.map((model) => model.id)),
    fastModeModelIds: FAST_MODE_MODEL_IDS,
    memoryEmbeddingOptions: embeddingModelCatalog(),
    compactionKeepPercentDefault: COMPACT_KEEP_PERCENT.default,
    historyBudgetTokensDefault: HISTORY_BUDGET_DEFAULT_TOKENS,
  };
}

export async function getScopeConfig(ctx: ApiCtx): Promise<void> {
  const { res, deps, params, url } = ctx;
  const targetScope = params.scope!;
  if (!targetScope || targetScope.includes("/")) return sendJson(res, 404, { error: "not_found" });
  const requestedView = url.searchParams.get("view");
  if (requestedView !== null && !Object.hasOwn(SETTINGS_RESOURCES, requestedView))
    return sendJson(res, 400, { error: "bad_request", message: "Unknown settings view" });
  const started = performance.now();
  const timings: Record<string, number> = {};
  const read = async <T>(name: string, load: () => T | Promise<T>): Promise<T> => {
    const start = performance.now();
    try {
      return await load();
    } finally {
      timings[name] = performance.now() - start;
    }
  };
  const actor = await read("authorize", () => authorizeAdmin(ctx, targetScope));
  if (!actor) return;
  const view = requestedView as SettingsView | null;
  const includes = (...views: SettingsView[]) => view === null || views.includes(view);
  const needsModels = includes("models", "governance", "onboarding");
  const needsConfig = view !== "credentials" && view !== "connectors";
  await Promise.all([
    needsConfig ? read("config", () => deps.config.refreshScope(targetScope)) : undefined,
    needsModels ? read("modelRegistry", () => deps.refreshModels()) : undefined,
  ]);
  audit(ctx, { principalId: actor.id, action: "config.read", resource: "config", scopeLabel: targetScope });
  const selectedKeys: readonly string[] | undefined = view === null ? undefined : SETTINGS_RESOURCES[view];
  const resources = ADMIN_RESOURCES.filter(
    (r) => r.readKey && r.get && (!selectedKeys || selectedKeys.includes(r.readKey)),
  );
  const [
    entries,
    environmentMetadata,
    serviceCredentials,
    directoryMembers,
    directoryChannels,
    sharingPostureOverride,
    egress,
  ] = await Promise.all([
    Promise.all(
      resources.map(
        async (r) => [r.readKey!, await read(r.readKey!, () => r.get!(deps, targetScope, tenantOf(ctx)))] as const,
      ),
    ),
    view === "connectors" ? {} : read("environment", () => scopeEnvironmentMetadata(deps, targetScope)),
    includes("credentials")
      ? read("credentials", () => scopeServiceCredentials(deps, tenantOf(ctx), targetScope))
      : undefined,
    includes("credentials") && parseScopeId(targetScope).kind === "org"
      ? read("people", () => deps.directory.list())
      : undefined,
    includes("credentials") && parseScopeId(targetScope).kind === "org"
      ? read("channels", () => deps.directory.listChannels?.())
      : undefined,
    includes("governance") ? deps.config.getSharingPostureOwnDurable(targetScope) : undefined,
    includes("governance") ? scopeEgress(deps, targetScope) : undefined,
  ]);
  const values = Object.fromEntries(entries);
  const modelOptions = needsModels
    ? await read("modelOptions", () =>
        scopeModelOptions(deps, values, view !== null && url.searchParams.get("catalog") !== "refresh"),
      )
    : undefined;
  res.setHeader(
    "server-timing",
    Object.entries(timings)
      .map(([name, duration]) => `${name};dur=${duration.toFixed(1)}`)
      .join(", "),
  );
  const elapsed = performance.now() - started;
  if (view && url.searchParams.get("catalog") !== "refresh" && elapsed > 500)
    console.warn(
      "[admin-settings] load budget exceeded",
      JSON.stringify({ view, durationMs: Math.round(elapsed), timings }),
    );
  return sendJson(res, 200, {
    scopeId: targetScope,
    ...environmentMetadata,
    ...values,
    ...(includes("customize")
      ? { soulVersion: deps.config.soulVersion(targetScope), soulHistory: deps.config.soulHistory(targetScope) }
      : {}),
    ...(includes("credentials")
      ? { serviceCredentials, directoryMembers: directoryMembers ?? [], directoryChannels: directoryChannels ?? [] }
      : {}),
    ...(includes("governance") ? { sharingPostureOverride, ...egress } : {}),
    ...modelOptions,
  });
}

export async function retention(ctx: ApiCtx): Promise<void> {
  const { res, deps, url } = ctx;
  const scope = url.searchParams.get("scope") ?? orgScope(deps);
  if (parseScopeId(scope).kind !== "org") {
    return sendJson(res, 400, { error: "bad_request", message: "retention is org-wide; request an org scope" });
  }
  const actor = await authorizeAdmin(ctx, scope);
  if (!actor) return;
  audit(ctx, { principalId: actor.id, action: "retention.read", resource: "retention", scopeLabel: scope });
  const [sessionCount, activity] = await Promise.all([
    deps.sessions.countSessions(),
    deps.admin.users.activity(tenantOf(ctx)),
  ]);
  const report = computeRetention({ sessionCount: sessionCount ?? 0, activity: activity ?? [], nowMs: Date.now() });
  return sendJson(res, 200, { scopeId: scope, ...report });
}
