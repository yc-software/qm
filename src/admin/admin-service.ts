import { createHash } from "node:crypto";
import { orgId as configOrgId } from "../config.ts";
import type { Principal, ScopeId } from "../types.ts";
import { parseScopeId, scopeId } from "../types.ts";
import {
  grantStanding,
  isGrantRole,
  type AdminGrant,
  type AdminGrantStore,
  type AdminRole,
  type GrantRole,
} from "./admin-grant-store.ts";
import { personKey, samePerson, TRUSTED_SUBJECT_PREFIX } from "../directory/person.ts";
import type { UserStore } from "../identity/user-store.ts";
import type { Tenant } from "../tenants/context.ts";
import { bootTenant } from "../tenants/boot.ts";
import { PrincipalLinkError } from "../identity/principal-links.ts";

export type { AdminGrant } from "./admin-grant-store.ts";

export interface AdminStatus {
  isAdmin: boolean;
  role?: AdminRole;
  scopeId?: ScopeId;
  developer?: true;
}

export class AdminError extends Error {
  status: number;
  constructor(status: number, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "AdminError";
    this.status = status;
  }
}

export function adminStatusFromGrants(grants: readonly AdminGrant[], principalId: string): AdminStatus {
  let ownerGrant: AdminGrant | undefined;
  let developer = false;
  for (const g of grants) {
    if (!samePerson(g.principalId, principalId)) continue;
    if (g.role === "org_admin") return { isAdmin: true, role: "org_admin", scopeId: g.scopeId };
    if (grantStanding(g.role) !== "owner") continue;
    ownerGrant ??= g;
    developer ||= g.role === "developer";
  }
  if (ownerGrant)
    return { isAdmin: true, role: "owner", scopeId: ownerGrant.scopeId, ...(developer ? { developer: true } : {}) };
  return { isAdmin: false };
}

type SummarySignOff = (summary: string) => Promise<boolean>;

export interface AdminService {
  users: UserStore;
  resolveActor(header: string | undefined): Principal | null;
  canAdminister(tenant: Tenant, principal: Principal, target: ScopeId): Promise<boolean>;
  adminStatusOf(tenant: Tenant, principal: Principal): Promise<AdminStatus>;
  listGrants(tenant: Tenant): Promise<AdminGrant[]>;
  provisionTrustedEntry(
    tenant: Tenant,
    issuer: string,
    subject: string,
  ): Promise<{ grant: AdminGrant; created: boolean }>;
  provisionSelfServe(
    tenant: Tenant,
    issuer: string,
    subject: string,
    email: string | null,
  ): Promise<{ grant: AdminGrant; granted: boolean }>;
  createGrant(
    tenant: Tenant,
    actor: Principal,
    input: { principalId: string; role: GrantRole; scopeId: ScopeId; replace?: boolean },
    signOff?: SummarySignOff,
  ): Promise<{ grant: AdminGrant; replaced: AdminGrant[] }>;
  revokeGrant(
    tenant: Tenant,
    actor: Principal,
    principalId: string,
    scope: ScopeId,
    role: GrantRole,
    opts?: { system?: true; signOff?: SummarySignOff },
  ): Promise<AdminGrant[]>;
}

export function parseAdminGrants(raw: string | undefined, orgId: string): AdminGrant[] | undefined {
  if (raw === undefined) return undefined;
  const grants: AdminGrant[] = [];
  for (const entry of raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)) {
    const separator = entry.lastIndexOf(":");
    const principalId = entry.slice(0, separator).trim();
    const role = entry.slice(separator + 1).trim();
    if (!principalId || !isGrantRole(role)) continue;
    grants.push({ principalId, scopeId: scopeId("org", orgId), role });
  }
  return grants;
}

export interface AdminServiceOptions {
  now?: () => number;
  trustedOidcAdminIssuer?: string;
  trustedOidcAdminRole?: AdminRole;
  memberTenants?: (principalId: string) => Promise<readonly string[]>;
  users: UserStore;
}

function validTrustedSubject(subject: string): boolean {
  return Boolean(subject) && subject.length <= 255 && Buffer.from(subject).toString("utf8") === subject;
}

export function isTrustedPrincipalForIssuer(issuer: string, principal: string): boolean {
  const subject = Buffer.from(principal.slice(principal.lastIndexOf(":") + 1), "base64url").toString("utf8");
  return validTrustedSubject(subject) && trustedSubjectPrincipal(issuer, subject) === principal;
}

export function trustedSubjectPrincipal(issuer: string, subject: string): string {
  if (!validTrustedSubject(subject)) throw new AdminError(400, "invalid trusted subject");
  return `${TRUSTED_SUBJECT_PREFIX}${createHash("sha256").update(issuer).digest("hex")}:${Buffer.from(subject).toString("base64url")}`;
}

function roles(grants: AdminGrant[]): string {
  return [...new Set(grants.map((g) => g.role))].join(" and ");
}

function revocable(list: AdminGrant[], actorRole: AdminRole | undefined, role: GrantRole, matched: AdminGrant[]): void {
  if (!actorRole) {
    throw new AdminError(403, "only an org admin or owner may revoke admin roles");
  }
  if (role === "org_admin" && actorRole !== "org_admin") {
    throw new AdminError(403, "only an org admin may revoke org_admin");
  }
  const distinctOrgAdmins = new Set(list.filter((g) => g.role === "org_admin").map((g) => personKey(g.principalId)));
  if (role === "org_admin" && matched.length > 0 && distinctOrgAdmins.size <= 1) {
    throw new AdminError(400, "cannot revoke the last org admin");
  }
  if (
    role !== "org_admin" &&
    matched.length > 0 &&
    distinctOrgAdmins.size === 0 &&
    !list.some((g) => !matched.includes(g) && grantStanding(g.role) === "owner")
  ) {
    throw new AdminError(400, "cannot revoke the last owner");
  }
}

export function createAdminService(grants: AdminGrantStore, opts: AdminServiceOptions): AdminService {
  const orgId = configOrgId();
  const now = opts.now ?? (() => Date.now());
  const trustedRole: AdminRole = opts.trustedOidcAdminRole ?? "org_admin";

  return {
    users: opts.users,
    resolveActor(header) {
      if (!header) return null;
      const at = header.lastIndexOf("@");
      if (at <= 0 || at === header.length - 1) return null;
      const id = header.slice(0, at);
      const org = header.slice(at + 1);
      if (org !== orgId) return null;
      return { id, type: "internal" };
    },
    async canAdminister(tenant, principal, target) {
      const status = adminStatusFromGrants(await grants.list(tenant), principal.id);
      if (status.role === "org_admin") return true;
      if (status.role === "owner") return parseScopeId(target).kind === "org";
      return false;
    },
    async adminStatusOf(tenant, principal) {
      return adminStatusFromGrants(await grants.list(tenant), principal.id);
    },
    async provisionTrustedEntry(tenant, issuer, subject) {
      if (!opts.trustedOidcAdminIssuer || issuer !== opts.trustedOidcAdminIssuer)
        throw new AdminError(403, "trusted administrator provisioning is not enabled for this issuer");
      const principalId = trustedSubjectPrincipal(issuer, subject);
      if (tenant.id !== bootTenant() && !(await opts.memberTenants?.(principalId))?.includes(tenant.id))
        throw new AdminError(403, "trusted subject is not a member of this tenant");
      const existing = (await grants.list(tenant)).find(
        (g) => g.principalId === principalId && (grantStanding(g.role) === trustedRole || g.role === "org_admin"),
      );
      if (existing) return { grant: existing, created: false };
      const grant: AdminGrant = {
        principalId,
        role: trustedRole,
        scopeId: scopeId("org", orgId),
        grantedBy: `trusted-oidc:${issuer}`,
        createdAt: now(),
      };
      await opts.users.record({ id: principalId, source: "admin", at: grant.createdAt ?? Date.now() });
      const created = await grants.addIfAbsent(tenant, grant);
      return { grant, created };
    },
    async provisionSelfServe(tenant, issuer, subject, email) {
      const principalId = trustedSubjectPrincipal(issuer, subject);
      const known = await opts.users.resolve(email ? [principalId, email] : [principalId]);
      if ([...known.values()].some((user) => user.offboardedAt !== undefined))
        throw new AdminError(403, "this person was removed from the workspace");
      const at = now();
      const grant: AdminGrant = {
        principalId,
        role: trustedRole,
        scopeId: scopeId("org", orgId),
        grantedBy: `trusted-oidc-self-serve:${issuer}`,
        createdAt: at,
      };
      const granted = known.size === 0 && (await grants.addIfAbsent(tenant, grant));
      await opts.users.record({ id: principalId, source: "admin", at });
      if (email)
        await opts.users
          .link({
            principalId: email,
            canonicalId: principalId,
            evidence: `verified email from ${issuer}`,
            linkedBy: "",
            createdAt: at,
          })
          .catch((error: unknown) => {
            if (!(error instanceof PrincipalLinkError)) throw error;
            console.warn(`[self-serve] email not linked to ${principalId} in ${tenant.id}: ${error.message}`);
          });
      return { grant, granted };
    },
    async listGrants(tenant) {
      return grants.list(tenant);
    },
    async createGrant(tenant, actor, input, signOff) {
      const list = await grants.list(tenant);
      const actorRole = adminStatusFromGrants(list, actor.id).role;
      if (!actorRole) throw new AdminError(403, "only an org admin or owner may grant admin roles");
      const principalId = input.principalId?.trim();
      if (!principalId) throw new AdminError(400, "principalId required");
      const { role } = input;
      if (!isGrantRole(role)) {
        throw new AdminError(400, "role must be org_admin, developer, or owner");
      }
      if (role !== "owner" && actorRole !== "org_admin") {
        throw new AdminError(403, `only an org admin may grant ${role}`);
      }
      const parsed = parseScopeId(input.scopeId);
      if (parsed.kind !== "org" || parsed.ref !== orgId) {
        throw new AdminError(400, `${role} scope must be org:${orgId}`);
      }
      const replaced = list.filter(
        (g) =>
          input.replace && samePerson(g.principalId, principalId) && g.scopeId === input.scopeId && g.role !== role,
      );
      const leaving = replaced.filter((g) => g.role === "org_admin");
      if (leaving.length > 0) revocable(list, actorRole, "org_admin", leaving);
      const grant: AdminGrant = { principalId, scopeId: input.scopeId, role, grantedBy: actor.id, createdAt: now() };
      const change =
        replaced.length > 0
          ? `Change ${principalId} from ${roles(replaced)} to ${role}`
          : `Grant ${role} to ${principalId}`;
      if (signOff && !(await signOff(change))) return { grant, replaced: [] };
      await opts.users.record({ id: principalId, source: "admin", at: grant.createdAt ?? Date.now() });
      await grants.add(tenant, grant);
      for (const g of replaced) await grants.revoke(tenant, g.principalId, g.scopeId, g.role);
      return { grant, replaced };
    },
    async revokeGrant(tenant, actor, principalId, scope, role, opts) {
      const list = await grants.list(tenant);
      const matched = list.filter(
        (g) =>
          samePerson(g.principalId, principalId) &&
          g.scopeId === scope &&
          (g.role === role || grantStanding(g.role) === role),
      );
      if (opts?.system) {
        for (const g of matched) await grants.revoke(tenant, g.principalId, scope, g.role);
        return matched;
      }
      revocable(list, adminStatusFromGrants(list, actor.id).role, role, matched);
      if (matched.length > 0 && opts?.signOff && !(await opts.signOff(`Revoke ${roles(matched)} from ${principalId}`)))
        return [];
      for (const g of matched) await grants.revoke(tenant, g.principalId, scope, g.role);
      return matched;
    },
  };
}
