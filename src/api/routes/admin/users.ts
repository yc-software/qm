import { randomUUID } from "node:crypto";
import { gatewayActorId } from "../../../model/provider-endpoints.ts";
import { mintSignedPayload } from "../../../auth/signed-token.ts";
import { parseScopeId, scopeId as makeScopeId, type ScopeId } from "../../../types.ts";
import { KeychainError } from "../../../credentials/keychain.ts";
import { adminStatusFromGrants, AdminError, type AdminGrant } from "../../../admin/admin-service.ts";
import { foldPrincipalId, personKey, samePerson } from "../../../directory/person.ts";
import { isAdminRole, isGrantRole, type AdminRole, type GrantRole } from "../../../admin/admin-grant-store.ts";
import type { DirectoryMember } from "../../../directory/directory-store.ts";
import { computeUsers } from "../../../admin/users.ts";
import { INVITE_EMAIL_NOT_CONFIGURED, renderInviteEmail } from "../../../admin/invite-email.ts";
import { externalMemberActive, validEmail, type ExternalMember } from "../../../identity/external-members.ts";
import { resolveBranding } from "../../../resolution/branding.ts";
import { errMessage } from "../../../util/errors.ts";
import { normalizeInboundExpiresAt } from "../../expiry.ts";
import { detectOnboardingStatus, setOnboardingStatus, type OnboardingStatus } from "../../../onboarding/onboarding.ts";
import { sendJson } from "../../http.ts";
import { actionApproved, routeSignOff } from "../../action-approval.ts";
import { audit, authorizeAdmin, isObj, orgScope } from "../shared.ts";
import { tenantOf, type ApiCtx } from "../route.ts";
import { personNamer } from "./common.ts";
import { trimTrailingSlashes } from "../../../util/text.ts";
import { STOP_RUN_WAIT_MS, stopThreadsRuns, waitForNoRunningRuns, type Run } from "../../../runs/run-store.ts";

const EXTERNAL_ROLE_BY_GRANT =
  "this call does not grant or remove an admin role for the agent — invite them without a role, then grant it with /v1/admin/grants. If they hold a role, revoke it there first";
const ALREADY_A_MEMBER =
  "that address already belongs to a member of the org and does not need an external invite. To make them an admin, grant the role to that address.";
const UNINVITED_ROLE_HOLDER =
  "that address holds an admin role and has no invite. Revoke the role, invite them, then grant it again.";
const HOLDS_OWN_GRANT =
  "that address holds an org admin grant of its own — revoke it first, or re-invite with role org_admin";
const TEAMMATE_BY_OFFBOARD =
  "Teammates are not removed with this call. Offboard them with /v1/admin/users/:principalId/offboard, or remove them in Admin.";
const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;
const FORGET_AFTER_MS = 24 * 60 * 60 * 1000;

export async function listUsers(ctx: ApiCtx): Promise<void> {
  const { res, deps, url } = ctx;
  const scope = orgScope(deps);
  const actor = await authorizeAdmin(ctx, scope);
  if (!actor) return;
  const view = url.searchParams.get("view");
  if ((view === "picker" || view === "team-picker") && actor.role !== "org_admin")
    return sendJson(res, 403, { error: "forbidden", message: "org admin access required" });
  audit(ctx, { principalId: actor.id, action: "users.read", resource: "users", scopeLabel: scope });
  if (view === "team-picker") {
    const teams = (await deps.teams?.namesByIds(tenantOf(ctx))) ?? [];
    return sendJson(res, 200, {
      teams: [...teams].map(([id, name]) => ({ scopeId: makeScopeId("team", id), label: name })),
    });
  }
  if (view === "picker") {
    const people = (await deps.admin.users.list()).filter(
      (user) => user.kind === "person" && !user.offboardedAt && !deps.identity.deactivationSource(user.principalId),
    );
    const nameOf = await personNamer(
      ctx.app,
      deps,
      people.map((user) => user.principalId),
    );
    return sendJson(res, 200, {
      users: people.map(({ id, principalId, displayName }) => ({
        scopeId: makeScopeId("personal", id),
        principalId,
        label: displayName || nameOf(principalId) || principalId,
      })),
    });
  }
  const [roster, activity, grants] = await Promise.all([
    deps.admin.users.list(),
    deps.admin.users.activity(tenantOf(ctx), { days: false }),
    deps.admin.listGrants(tenantOf(ctx)),
  ]);
  const now = Date.now();
  const externalUsers = (await deps.identity.listExternalMembers())
    .map((m) => ({ ...m, status: externalMemberActive(m, now) ? ("active" as const) : ("expired" as const) }))
    .sort(
      (a, b) =>
        Number(b.status === "active") - Number(a.status === "active") ||
        (a.expiresAt ?? Infinity) - (b.expiresAt ?? Infinity),
    );
  const rows = computeUsers({ roster, activity, grants }).map((u) => ({
    ...u,
    deactivated: deps.identity.deactivationSource(u.principalId) !== undefined,
  }));
  const signInUrl = signInUrlOf(deps);
  const inviteEmail = {
    configured: deps.inviteMailer !== undefined,
    ...(deps.inviteMailer ? {} : { problem: INVITE_EMAIL_NOT_CONFIGURED }),
    ...(signInUrl ? { signInUrl } : {}),
  };
  const actorKey = deps.modelGatewayTransport?.actorKey;
  const nameOf = await personNamer(ctx.app, deps);
  return sendJson(res, 200, {
    scopeId: scope,
    users: rows.map((user) => {
      const displayName = nameOf(user.principalId);
      return {
        ...user,
        ...(displayName && displayName !== user.principalId ? { displayName } : {}),
        ...(actorKey ? { gatewayActor: gatewayActorId(user.principalId, actorKey) } : {}),
      };
    }),
    grants,
    externalUsers,
    inviteEmail,
    access: {
      emailDomain: deps.emailAuthDomain ?? null,
      slackAllowFrom: deps.slackAllowFrom ?? null,
    },
  });
}

function signInUrlOf(deps: ApiCtx["deps"]): string | undefined {
  return deps.portalUrl ? `${trimTrailingSlashes(deps.portalUrl)}/auth/login` : undefined;
}

function endOfDayUtc(value: unknown): unknown {
  return typeof value === "string" && DATE_ONLY.test(value.trim()) ? `${value.trim()}T23:59:59.999Z` : value;
}

function grantError(res: ApiCtx["res"], error: string, e: unknown): void {
  if (e instanceof AdminError) return sendJson(res, e.status, { error, message: e.message });
  throw e;
}

async function orgMember(ctx: ApiCtx, email: string, uninvited: boolean): Promise<boolean> {
  const { deps } = ctx;
  if (deps.emailAuthDomain && email.endsWith(`@${deps.emailAuthDomain}`)) return true;
  if ((deps.emailAuthPrincipals ?? []).some((principal) => samePerson(principal, email))) return true;
  if (!uninvited) return false;
  if (await deps.directory.get(email)) return true;
  const participants = await deps.sessions.listParticipants();
  return participants.some((participant) => samePerson(participant.principalId, email));
}

function auditRevoked(ctx: ApiCtx, actorId: string, principalId: string, scope: ScopeId, revoked: AdminGrant[]): void {
  for (const grant of revoked)
    audit(ctx, {
      principalId: actorId,
      action: "grant.revoke",
      resource: `${principalId}/${grant.role}`,
      scopeLabel: scope,
    });
}

export async function inviteExternalUser(ctx: ApiCtx): Promise<void> {
  return inviteUser(ctx, false);
}

export async function inviteTeammate(ctx: ApiCtx): Promise<void> {
  return inviteUser(ctx, true);
}

async function inviteUser(ctx: ApiCtx, teammate: boolean): Promise<void> {
  const { res, deps, body } = ctx;
  const scope = orgScope(deps);
  const actor = await authorizeAdmin(ctx, scope);
  if (!actor) return;
  if (teammate && ctx.capability)
    return sendJson(res, 403, { error: "forbidden", message: "Teammate invitations must be made in Admin." });
  const bad = (message: string) => sendJson(res, 400, { error: "bad_request", message });
  const b = isObj(body) ? body : {};
  const email = String(b.email ?? "")
    .trim()
    .toLowerCase();
  if (!validEmail(email)) return bad("a valid email address is required");
  const role = b.role ?? "member";
  if (role !== "member" && role !== "owner" && role !== "org_admin")
    return bad("role must be member, owner, or org_admin");
  const expiry = normalizeInboundExpiresAt(endOfDayUtc(b.expiresAt));
  if (!expiry.ok) return bad(expiry.message);
  if (!deps.portalUrl || !deps.portalIdentitySecret)
    return sendJson(res, 503, {
      error: "not_configured",
      message: "Invitation sign-in requires a portal and durable token storage.",
    });
  const now = Date.now();
  if ((!teammate && expiry.value === undefined) || (expiry.value !== undefined && expiry.value <= now))
    return bad("expiresAt is required and must be in the future");
  await deps.identity.refresh(true);
  if (teammate && deps.identity.deactivationSource(email) === "manual")
    return sendJson(res, 409, {
      error: "conflict",
      message: "This account is manually deactivated. Reactivate it before inviting them.",
    });
  const existing = deps.identity.externalMember(email);
  if (!teammate && existing?.kind === "teammate") return bad("Manage this teammate in Users.");
  const grants = await deps.admin.listGrants(tenantOf(ctx));
  const actorRole = adminStatusFromGrants(grants, actor.id).role;
  const existingGrant = adminStatusFromGrants(grants, email);
  const holdsGrant = existingGrant.isAdmin;
  const ownsGrant = existing?.role === "org_admin" || existing?.role === "owner";
  if (!teammate && (await orgMember(ctx, email, !existing)))
    return sendJson(res, 409, { error: "conflict", message: ALREADY_A_MEMBER });
  if (!teammate && !existing && holdsGrant)
    return sendJson(res, 409, { error: "conflict", message: UNINVITED_ROLE_HOLDER });
  if (
    actorRole === "owner" &&
    (role === "org_admin" || existingGrant.role === "org_admin" || existing?.role === "org_admin")
  )
    return sendJson(res, 403, { error: "forbidden", message: "only an org admin may manage org_admin access" });
  if (ctx.capability && (role !== "member" || holdsGrant)) {
    return sendJson(res, 403, { error: "forbidden", message: EXTERNAL_ROLE_BY_GRANT });
  }
  if (!teammate && role === "member" && holdsGrant && !ownsGrant)
    return sendJson(res, 409, { error: "conflict", message: HOLDS_OWN_GRANT });
  const createRole: AdminRole | null = isAdminRole(role) && existingGrant.role !== role ? role : null;
  const revokeRole: AdminRole | null =
    !teammate && existingGrant.role && (role === "member" || (ownsGrant && existingGrant.role !== role))
      ? existingGrant.role
      : null;
  let revoked: AdminGrant[] = [];
  try {
    if (createRole) {
      const grant = { principalId: email, role: createRole, scopeId: scope, replace: revokeRole !== null };
      revoked = (await deps.admin.createGrant(tenantOf(ctx), actor, grant)).replaced;
    } else if (revokeRole) revoked = await deps.admin.revokeGrant(tenantOf(ctx), actor, email, scope, revokeRole);
  } catch (e) {
    return grantError(res, "grant_failed", e);
  }
  if (createRole)
    audit(ctx, {
      principalId: actor.id,
      action: "grant.create",
      resource: `${email}/${createRole}`,
      scopeLabel: scope,
    });
  auditRevoked(ctx, actor.id, email, scope, revoked);
  const created = existing === undefined;
  const readmitted = existing !== undefined && !externalMemberActive(existing, now);
  const sendInvite = teammate || created || readmitted || b.resendInvite === true;
  const member: ExternalMember = {
    email,
    role: teammate && holdsGrant ? (createRole ?? existingGrant.role!) : role,
    expiresAt: expiry.value ?? null,
    ...(teammate ? { kind: "teammate" as const } : {}),
    inviteId: sendInvite || !existing?.inviteId ? randomUUID() : existing.inviteId,
    invitedBy: existing?.invitedBy ?? actor.id,
    createdAt: existing?.createdAt ?? now,
    updatedAt: now,
  };
  if (member.kind === "teammate") await deps.admin.users.record({ id: email, source: "invite", at: member.createdAt });
  await deps.identity.putExternalMember(member);
  const action = created || readmitted ? "external_user.invite" : "external_user.update";
  audit(ctx, {
    principalId: actor.id,
    action: teammate ? "user.invite" : action,
    resource: email,
    scopeLabel: scope,
  });
  const signInUrl = `${trimTrailingSlashes(deps.portalUrl)}/auth/invite#token=${encodeURIComponent(
    await mintSignedPayload(
      {
        purpose: "invite",
        inviteId: member.inviteId,
        email,
        org: scope,
        t: tenantOf(ctx).id,
        aud: trimTrailingSlashes(deps.portalUrl),
        iat: now,
        exp: now + 24 * 60 * 60 * 1000,
        jti: randomUUID(),
      },
      deps.portalIdentitySecret,
    ),
  )}`;
  let emailSent = false;
  let emailProblem: string | undefined;
  if (sendInvite) {
    if (!deps.inviteMailer) emailProblem = INVITE_EMAIL_NOT_CONFIGURED;
    else {
      const branding = await resolveBranding(deps.config, scope, deps.brandingDefault);
      try {
        await deps.inviteMailer.send({
          to: email,
          ...renderInviteEmail({
            to: email,
            brandName: branding.selfLabel ?? "qm",
            invitedBy: actor.id,
            signInUrl,
            expiresAt: member.expiresAt,
            magicLink: true,
          }),
        });
        emailSent = true;
      } catch (e) {
        emailProblem = errMessage(e);
      }
    }
  }
  return sendJson(res, 200, {
    ok: true,
    member,
    created,
    emailSent,
    ...(emailProblem ? { emailProblem } : {}),
    ...(emailSent ? {} : { signInUrl: ctx.capability ? signInUrlOf(deps) : signInUrl }),
  });
}

export async function revokeExternalUser(ctx: ApiCtx): Promise<void> {
  const { res, deps, params } = ctx;
  const scope = orgScope(deps);
  const actor = await authorizeAdmin(ctx, scope);
  if (!actor) return;
  await deps.identity.refresh(true);
  const existing = deps.identity.externalMember(params.email ?? "");
  if (!existing) return sendJson(res, 404, { error: "not_found", message: "external user not found" });
  const grants = await deps.admin.listGrants(tenantOf(ctx));
  const actorRole = adminStatusFromGrants(grants, actor.id).role;
  const existingGrant = adminStatusFromGrants(grants, existing.email);
  const holdsGrant = existingGrant.isAdmin;
  const ownsGrant = existing.role === "org_admin" || existing.role === "owner";
  if (actorRole === "owner" && (existingGrant.role === "org_admin" || existing.role === "org_admin"))
    return sendJson(res, 403, { error: "forbidden", message: "only an org admin may manage org_admin access" });
  if (ctx.capability && existing.kind === "teammate")
    return sendJson(res, 403, { error: "forbidden", message: TEAMMATE_BY_OFFBOARD });
  if (ctx.capability && holdsGrant) return sendJson(res, 403, { error: "forbidden", message: EXTERNAL_ROLE_BY_GRANT });
  if (holdsGrant && !ownsGrant) return sendJson(res, 409, { error: "conflict", message: HOLDS_OWN_GRANT });
  if (holdsGrant && existingGrant.role) {
    try {
      auditRevoked(
        ctx,
        actor.id,
        existing.email,
        scope,
        await deps.admin.revokeGrant(tenantOf(ctx), actor, existing.email, scope, existingGrant.role),
      );
    } catch (e) {
      return grantError(res, "revoke_failed", e);
    }
  }
  const now = Date.now();
  const tombstone: ExternalMember = {
    ...existing,
    role: "member",
    expiresAt: Math.min(existing.expiresAt ?? now, now),
    updatedAt: now,
  };
  if (externalMemberActive(existing, now) || existing.role !== "member") {
    await deps.identity.putExternalMember(tombstone);
    audit(ctx, { principalId: actor.id, action: "external_user.revoke", resource: existing.email, scopeLabel: scope });
  }
  if (existing.kind === "teammate" || now - tombstone.expiresAt! < FORGET_AFTER_MS)
    return sendJson(res, 200, { ok: true, removed: false });
  await deps.identity.removeExternalMember(existing.email);
  audit(ctx, { principalId: actor.id, action: "external_user.forget", resource: existing.email, scopeLabel: scope });
  return sendJson(res, 200, { ok: true, removed: true });
}

export async function searchDirectory(ctx: ApiCtx): Promise<void> {
  const { res, deps, app, url } = ctx;
  const actor = await authorizeAdmin(ctx, orgScope(deps));
  if (!actor) return;
  const q = (url.searchParams.get("q") ?? "").trim();
  if (!q) return sendJson(res, 200, { members: [] });
  const r = await app.resolveRecipient(q);
  let members: DirectoryMember[] = [];
  if (r.kind === "one") members = [r.member];
  else if (r.kind === "ambiguous") members = r.candidates;
  return sendJson(res, 200, {
    members: members.map((m) => ({ principalId: m.principalId, displayName: m.displayName })),
  });
}

export async function listKeychainStatus(ctx: ApiCtx): Promise<void> {
  const { res, app, deps } = ctx;
  const scope = orgScope(deps);
  const actor = await authorizeAdmin(ctx, scope);
  if (!actor) return;
  audit(ctx, { principalId: actor.id, action: "keychain.read", resource: "keychain", scopeLabel: scope });

  if (!deps.keychain)
    return sendJson(res, 200, { scopeId: scope, people: [], credentials: [], grants: [], asks: [], enabled: false });

  const requested = ctx.url.searchParams.get("principal")?.trim();
  if (requested) {
    const { principalId } = await resolveAdminUser(deps, requested);
    const [credentials, grants] = await Promise.all([
      deps.keychain.listByOwner(principalId),
      deps.keychain.listGrants({ ownerId: principalId }),
    ]);
    return sendJson(res, 200, { scopeId: scope, credentials, grants, enabled: true });
  }

  if (ctx.url.searchParams.get("summary") === "1") {
    const [credentials, grants] = await Promise.all([deps.keychain.listAllMetadata(), deps.keychain.listGrants({})]);
    return sendJson(res, 200, {
      users: new Set(credentials.map((credential) => credential.ownerId)).size,
      standing: grants.filter(
        (grant) =>
          grant.mode === "standing" && grant.status === "active" && (!grant.expiresAt || grant.expiresAt > Date.now()),
      ).length,
    });
  }

  const [credentials, grants, asks, roster, adminGrants] = await Promise.all([
    deps.keychain.listAllMetadata(),
    deps.keychain.listGrants({}),
    deps.keychain.listAsks({}),
    deps.admin.users.list(),
    deps.admin.listGrants(tenantOf(ctx)),
  ]);
  const ids = [
    ...roster.map((u) => u.principalId),
    ...credentials.map((c) => c.ownerId),
    ...grants.map((g) => g.ownerId),
    ...grants.map((g) => g.usedBy).filter((id): id is string => !!id),
    ...asks.map((a) => a.ownerId),
    ...asks.map((a) => a.requesterId),
    ...adminGrants.map((g) => g.principalId),
  ];
  const members = await app.directoryMembers();
  const users = await deps.admin.users.resolve([...ids, ...members.map((m) => m.principalId)]);
  const keyOf = (id: string) => users.get(id)?.id ?? foldPrincipalId(id);
  const byKey = new Map<string, { userId: string | null; principalId: string }>();
  for (const id of ids) {
    const key = keyOf(id);
    if (!key || byKey.has(key)) continue;
    const user = users.get(id);
    byKey.set(key, { userId: user?.id ?? null, principalId: user?.principalId ?? foldPrincipalId(id) });
  }
  const nameOf = new Map<string, DirectoryMember>();
  for (const m of members) {
    const key = keyOf(m.principalId);
    if (!nameOf.has(key) || foldPrincipalId(m.principalId) === users.get(m.principalId)?.principalId)
      nameOf.set(key, m);
  }
  const now = Date.now();
  const people = [...byKey]
    .map(([key, { userId, principalId }]) => {
      const member = nameOf.get(key);
      return {
        userId,
        principalId: member && foldPrincipalId(member.principalId) === principalId ? member.principalId : principalId,
        displayName: member?.displayName ?? null,
        credentialCount: credentials.filter((c) => keyOf(c.ownerId) === key).length,
        activeGrantCount: grants.filter(
          (g) => keyOf(g.ownerId) === key && g.status === "active" && (g.expiresAt === undefined || g.expiresAt > now),
        ).length,
        pendingAskCount: asks.filter((a) => keyOf(a.ownerId) === key && a.status === "pending").length,
      };
    })
    .sort((a, b) => Number(a.principalId > b.principalId) - Number(a.principalId < b.principalId));

  return sendJson(res, 200, { scopeId: scope, people, credentials, grants, asks, enabled: true });
}

export async function resolveAdminUser(deps: ApiCtx["deps"], requested: string) {
  const user = (await deps.admin.users.get(requested)) ?? null;
  const member = await deps.directory.get(user?.principalId ?? requested);
  return { member, user, principalId: member?.principalId ?? user?.principalId ?? personKey(requested) };
}

export async function getUserDetail(ctx: ApiCtx): Promise<void> {
  const { res, deps, params } = ctx;
  const org = orgScope(deps);
  const actor = await authorizeAdmin(ctx, org);
  if (!actor) return;
  const { member, user, principalId } = await resolveAdminUser(deps, params.principalId!);
  const personal = makeScopeId("personal", principalId);
  audit(ctx, { principalId: actor.id, action: "user.read", resource: principalId, scopeLabel: org });

  const [grants, stats, onboarding] = await Promise.all([
    deps.admin.listGrants(tenantOf(ctx)),
    deps.sessions.scopeConversationCount(personal),
    deps.memory.read(personal).then(detectOnboardingStatus),
  ]);
  const config = deps.config
    ? {
        hasSoul: !!deps.config.getSoul(personal),
        soulVersion: deps.config.soulVersion(personal),
        securityPosture: await deps.config.getSecurityPostureDurable(personal),
        commandPolicy: deps.config.getCommandPolicy(personal),
        egress: deps.config.getEgress(personal),
        baseModel: deps.config.getBaseModel(personal),
        connectors: await deps.config.listConnectorClients(personal),
      }
    : null;

  return sendJson(res, 200, {
    userId: user?.id ?? null,
    principalId,
    scopeId: personal,
    ...(member?.displayName ? { displayName: member.displayName } : {}),
    admin: adminStatusFromGrants(grants, principalId),
    deactivated: deps.identity.deactivationSource(principalId) !== undefined,
    user,
    stats: { sessions: stats ?? 0 },
    config,
    onboarding,
  });
}

export async function startImpersonation(ctx: ApiCtx): Promise<void> {
  const { res, deps, body } = ctx;
  const org = orgScope(deps);
  const actor = await authorizeAdmin(ctx, org);
  if (!actor) return;
  const requested = String((body as { target?: string } | undefined)?.target ?? "").trim();
  if (!requested) return sendJson(res, 400, { error: "bad_request", message: "target principal required" });
  const { member, user, principalId: target } = await resolveAdminUser(deps, requested);
  if (!member && !user)
    return sendJson(res, 404, { error: "not_found", message: "no such person in this organization" });
  if (target === actor.id) return sendJson(res, 400, { error: "bad_request", message: "cannot impersonate yourself" });
  audit(ctx, { principalId: actor.id, action: "impersonate.start", resource: target, scopeLabel: org });
  return sendJson(res, 200, { ok: true, target, displayName: member?.displayName ?? target });
}

export async function stopImpersonation(ctx: ApiCtx): Promise<void> {
  const { res, deps, body } = ctx;
  const org = orgScope(deps);
  const actor = await authorizeAdmin(ctx, org);
  if (!actor) return;
  const target = String((body as { target?: string } | undefined)?.target ?? "").trim();
  audit(ctx, { principalId: actor.id, action: "impersonate.stop", resource: target || "-", scopeLabel: org });
  return sendJson(res, 200, { ok: true });
}

const ONBOARDING_STATUSES = new Set<OnboardingStatus>(["not_started", "pending", "completed", "dismissed"]);

export async function setUserOnboarding(ctx: ApiCtx): Promise<void> {
  const { res, deps, body, params } = ctx;
  const actor = await authorizeAdmin(ctx, orgScope(deps));
  if (!actor) return;
  const { principalId } = await resolveAdminUser(deps, params.principalId!);
  const status = (body as { status?: unknown }).status;
  if (typeof status !== "string" || !ONBOARDING_STATUSES.has(status as OnboardingStatus)) {
    return sendJson(res, 400, {
      error: "bad_request",
      message: "onboarding requires { status: not_started|pending|completed|dismissed }",
    });
  }
  const personal = makeScopeId("personal", principalId);
  const today = new Date().toISOString().slice(0, 10);
  await setOnboardingStatus(deps.memory, personal, status as OnboardingStatus, today, {
    actorId: actor.id,
    context: "admin",
  });
  audit(ctx, {
    principalId: actor.id,
    action: "user.onboarding.set",
    resource: `${principalId}/${status}`,
    scopeLabel: personal,
  });
  return sendJson(res, 200, { ok: true, scopeId: personal, status });
}

export async function resetUserToBrandNew(ctx: ApiCtx): Promise<void> {
  const { res, deps, params } = ctx;
  const actor = await authorizeAdmin(ctx, orgScope(deps));
  if (!actor) return;
  const { principalId, user } = await resolveAdminUser(deps, params.principalId!);
  const personal = makeScopeId("personal", principalId);
  const tenant = tenantOf(ctx);
  let own = deps.sessions ? await deps.sessions.listByScope(personal, { includeEphemeral: true }) : [];
  if (deps.sessions && deps.runs) {
    const actorIds = [...new Set([principalId, params.principalId!, ...(user?.aliases ?? [])])];
    const [activeOwn, inFlightActor] = await Promise.all([
      own.length ? deps.runs.activeForThreads(own.map((s) => s.threadRef)) : new Map<string, Run>(),
      deps.runs.inFlight(tenant, actorIds),
    ]);
    const threads = new Set<string>(activeOwn.keys());
    for (const run of inFlightActor) if (run.request.conversation.kind === "dm") threads.add(run.sessionId);
    if (threads.size) {
      const targetThreads = [...threads];
      await stopThreadsRuns(tenant, deps.runs, deps.signals, targetThreads, "user_reset");
      await waitForNoRunningRuns(tenant, deps.runs, targetThreads, STOP_RUN_WAIT_MS);
      own = await deps.sessions.listByScope(personal, { includeEphemeral: true });
      const remaining = [...new Set([...targetThreads, ...own.map((s) => s.threadRef)])];
      if ((await deps.runs.activeForThreads(remaining)).size) {
        return sendJson(res, 409, {
          error: "in_flight",
          message: "User has runs still stopping; retry reset shortly.",
        });
      }
    }
  }
  let deletedSessions = 0;
  if (deps.sessions && own.length) {
    const resDel = await deps.sessions.deleteSessions(
      own.map((s) => s.id),
      { scopeId: personal },
    );
    if (resDel.outcome === "in_flight") {
      return sendJson(res, 409, {
        error: "in_flight",
        message: "User has runs still stopping; retry reset shortly.",
      });
    }
    deletedSessions = resDel.deleted;
  }
  const today = new Date().toISOString().slice(0, 10);
  await setOnboardingStatus(deps.memory, personal, "not_started", today, { actorId: actor.id, context: "admin" });
  audit(ctx, {
    principalId: actor.id,
    action: "user.reset",
    resource: `${principalId}/sessions=${deletedSessions}`,
    scopeLabel: personal,
  });
  return sendJson(res, 200, { ok: true, scopeId: personal, deletedSessions });
}

export async function createAdminGrant(ctx: ApiCtx): Promise<void> {
  const { res, deps, body } = ctx;
  const actor = await authorizeAdmin(ctx, orgScope(deps));
  if (!actor) return;
  const b = body as { principalId?: string; role?: string; scopeId?: string };
  const { signOff, held } = routeSignOff(ctx);
  try {
    const { grant, replaced } = await deps.admin.createGrant(
      tenantOf(ctx),
      actor,
      {
        principalId: String(b.principalId ?? ""),
        role: b.role as GrantRole,
        scopeId: String(b.scopeId ?? orgScope(deps)),
        replace: true,
      },
      signOff,
    );
    if (held()) return;
    audit(ctx, {
      principalId: actor.id,
      action: "grant.create",
      resource: `${grant.principalId}/${grant.role}`,
      scopeLabel: grant.scopeId,
    });
    auditRevoked(ctx, actor.id, grant.principalId, grant.scopeId, replaced);
    return sendJson(res, 200, { ok: true, grant, replaced: replaced.map((g) => g.role) });
  } catch (e) {
    if (e instanceof AdminError) return sendJson(res, e.status, { error: "grant_failed", message: e.message });
    throw e;
  }
}

export async function revokeAdminGrant(ctx: ApiCtx): Promise<void> {
  const { res, deps, url, params } = ctx;
  const actor = await authorizeAdmin(ctx, orgScope(deps));
  if (!actor) return;
  const principalId = params.principalId!;
  const scope = url.searchParams.get("scope") ?? orgScope(deps);
  const role = url.searchParams.get("role") ?? "";
  if (!principalId || !isGrantRole(role)) {
    return sendJson(res, 400, {
      error: "bad_request",
      message: "principalId (path) and role=org_admin|developer|owner (query) required",
    });
  }
  const { signOff, held } = routeSignOff(ctx);
  try {
    const revoked = await deps.admin.revokeGrant(tenantOf(ctx), actor, principalId, scope, role, { signOff });
    if (held()) return;
    auditRevoked(ctx, actor.id, principalId, scope, revoked);
    return sendJson(res, 200, { ok: true, revoked: revoked.map((g) => g.role) });
  } catch (e) {
    if (e instanceof AdminError) return sendJson(res, e.status, { error: "revoke_failed", message: e.message });
    throw e;
  }
}

export async function createAdminKeychainGrant(ctx: ApiCtx): Promise<void> {
  const { res, deps, body, capability } = ctx;
  const scope = orgScope(deps);
  const actor = await authorizeAdmin(ctx, scope);
  if (!actor) return;
  if (!deps.keychain) return sendJson(res, 404, { error: "not_found", message: "keychain is not enabled" });
  if (!isObj(body) || typeof body.credentialId !== "string" || !body.credentialId.trim())
    return sendJson(res, 400, { error: "bad_request", message: "credentialId required" });
  const audience = typeof body.scope === "string" && body.scope.trim() ? body.scope.trim() : capability?.scopeId;
  if (!audience || !parseScopeId(audience as ScopeId).kind)
    return sendJson(res, 400, { error: "bad_request", message: "scope required (no conversation to default to)" });
  const reason = typeof body.purpose === "string" ? body.purpose.trim() : "";
  const credential = await deps.keychain.getCredential(body.credentialId);
  if (!credential) return sendJson(res, 404, { error: "not_found", message: "unknown credential" });
  const summary = `Grant ${credential.ownerId}'s ${credential.service} credential to ${audience}`;
  if (!(await actionApproved(ctx, { summary }))) return;
  try {
    const grant = await deps.keychain.createGrant({
      credentialId: credential.id,
      ownerId: credential.ownerId,
      audienceScopeId: audience as ScopeId,
      mode: "standing",
      purpose: `org admin ${actor.id}${reason ? `: ${reason}` : ""}`,
    });
    audit(ctx, {
      principalId: actor.id,
      action: "keychain.admin_grant",
      resource: credential.id,
      scopeLabel: audience,
    });
    return sendJson(res, 200, { grant });
  } catch (e) {
    const status = e instanceof KeychainError ? e.status : 400;
    return sendJson(res, status, { error: "grant_failed", message: errMessage(e) });
  }
}
