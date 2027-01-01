import { parseScopeId } from "../../../types.ts";
import { AUDIT_FILTERED_LIMIT } from "../../../admin/postgres-audit-log.ts";
import { sendJson } from "../../http.ts";
import { audit, requireScopedAdmin } from "../shared.ts";
import { tenantOf, type ApiCtx } from "../route.ts";
import { mergedDirectoryMembers } from "../../../directory/sign-in-members.ts";
import { memberNamer, threadRefLabel, threadRefOwner } from "./common.ts";

const EGRESS_LIST_LIMIT = 1000;
const ERRORS_LIST_LIMIT = 200;
const AUDIT_TAIL_LIMIT = 200;

export async function egress(ctx: ApiCtx): Promise<void> {
  const { res, deps } = ctx;
  const authz = await requireScopedAdmin(ctx);
  if (!authz) return;
  const { actor, scope } = authz;
  audit(ctx, { principalId: actor.id, action: "egress.read", resource: "egress", scopeLabel: scope });
  const orgWide = parseScopeId(scope).kind === "org";
  const q = orgWide ? { limit: EGRESS_LIST_LIMIT } : { scopeId: scope, limit: EGRESS_LIST_LIMIT };
  const brokerRows = ((await deps.credentialUsage.list(tenantOf(ctx), q)) ?? []).map((s) => ({
    ts: s.ts,
    source: "broker" as string,
    host: s.host,
    scopeLabel: s.scopeLabel,
    principalId: s.principalId,
    allowed: s.status !== "denied",
    status: s.status,
    slug: s.slug,
    ...(s.upstreamStatus !== undefined ? { upstreamStatus: s.upstreamStatus } : {}),
  }));
  const firewallRows = ((await deps.egressAudit.list(tenantOf(ctx), q)) ?? []).map((e) => ({
    ts: e.ts,
    source: e.source,
    host: e.host,
    scopeLabel: e.scopeLabel,
    allowed: e.allowed,
    status: e.verdict ?? (e.allowed ? "ok" : "denied"),
    ...(e.principalId !== undefined ? { principalId: e.principalId } : {}),
    ...(e.port !== undefined ? { port: e.port } : {}),
    ...(e.via !== undefined ? { via: e.via } : {}),
    ...(e.peerIp !== undefined ? { peerIp: e.peerIp } : {}),
  }));
  const records = [...brokerRows, ...firewallRows].sort((a, b) => b.ts - a.ts).slice(0, EGRESS_LIST_LIMIT);
  const denied = records.filter((r) => !r.allowed).length;
  const hosts = new Set(records.map((r) => r.host).filter(Boolean)).size;
  const bySource = { broker: brokerRows.length, firewall: firewallRows.length };
  return sendJson(res, 200, { scopeId: scope, records, total: records.length, denied, hosts, bySource });
}

export async function listAdminErrors(ctx: ApiCtx): Promise<void> {
  const { res, deps, url } = ctx;
  const authz = await requireScopedAdmin(ctx);
  if (!authz) return;
  const { actor, scope } = authz;
  audit(ctx, { principalId: actor.id, action: "errors.read", resource: "errors", scopeLabel: scope });
  const orgWide = parseScopeId(scope).kind === "org";
  const sessionId = url.searchParams.get("sessionId") || undefined;
  const filters = {
    ...(orgWide ? {} : { scopeId: scope }),
    ...(sessionId ? { sessionId } : {}),
  };
  const rawLimit = Number(url.searchParams.get("limit") ?? ERRORS_LIST_LIMIT);
  const rawOffset = Number(url.searchParams.get("offset") ?? 0);
  if (!Number.isSafeInteger(rawLimit) || rawLimit < 1 || !Number.isSafeInteger(rawOffset) || rawOffset < 0) {
    return sendJson(res, 400, {
      error: "bad_request",
      message: "limit must be a positive integer and offset a non-negative integer.",
    });
  }
  const limit = Math.min(rawLimit, ERRORS_LIST_LIMIT);
  const total = await deps.errors.count(tenantOf(ctx), filters);
  if (url.searchParams.get("count")) return sendJson(res, 200, { scopeId: scope, total });
  const lastOffset = total ? Math.floor((total - 1) / limit) * limit : 0;
  const offset = Math.min(rawOffset, lastOffset);
  const errors = (await deps.errors.list(tenantOf(ctx), { ...filters, limit, offset })) ?? [];
  return sendJson(res, 200, { scopeId: scope, errors, total, limit, offset });
}

export async function listAdminAudit(ctx: ApiCtx): Promise<void> {
  const { res, deps } = ctx;
  const authz = await requireScopedAdmin(ctx);
  if (!authz) return;
  const { actor, scope } = authz;
  audit(ctx, { principalId: actor.id, action: "audit.read", resource: "audit", scopeLabel: scope });
  const orgWide = parseScopeId(scope).kind === "org";
  const action = ctx.url.searchParams.get("action") ?? undefined;
  const resourceContains = ctx.url.searchParams.get("resource") ?? undefined;
  const filtered = action !== undefined || resourceContains !== undefined;
  const cap = filtered ? AUDIT_FILTERED_LIMIT : AUDIT_TAIL_LIMIT;
  const requested = Math.floor(Number(ctx.url.searchParams.get("limit")));
  const limit = Number.isFinite(requested) && requested > 0 ? Math.min(requested, cap) : cap;
  const cursor = ctx.url.searchParams.get("cursor");
  const opts = { limit, scopeLabel: orgWide ? undefined : scope, action };
  let page;
  if (resourceContains !== undefined)
    page = await deps.auditResourcePage(tenantOf(ctx), resourceContains, opts, cursor);
  else if (cursor === null) page = { events: await deps.auditLog.tail(tenantOf(ctx), opts) };
  if (!page) return sendJson(res, 400, { error: "bad_request", message: "Invalid audit cursor" });
  const ids = new Set<string>();
  for (const { principalId, resource } of page.events) {
    ids.add(principalId);
    const owner = threadRefOwner(resource);
    if (owner) ids.add(owner);
  }
  const nameOf = memberNamer(await mergedDirectoryMembers(deps, { tenant: tenantOf(ctx), ids: [...ids] }));
  const events = page.events.map((e) => {
    const displayName = nameOf(e.principalId);
    const resourceLabel = threadRefLabel(e.resource, nameOf);
    return {
      ts: e.at,
      principalId: e.principalId,
      ...(displayName && displayName !== e.principalId ? { displayName } : {}),
      action: e.action,
      scopeLabel: e.scopeLabel,
      resource: e.resource,
      ...(resourceLabel ? { resourceLabel } : {}),
      ...(e.status ? { status: e.status } : {}),
      ...(e.detail ? { detail: e.detail } : {}),
      ...(e.impersonatedBy ? { impersonatedBy: e.impersonatedBy } : {}),
    };
  });
  return sendJson(res, 200, { scopeId: scope, events, nextCursor: page.nextCursor });
}
