import { perTenant } from "../tenants/cache.ts";
import type { AdvisoryLock } from "../persistence/advisory-lock.ts";
import { explicitTenantId, type Tenant } from "../tenants/context.ts";
import { createTtlRefresh } from "../util/async.ts";
import { foldPrincipalId, type PrincipalLinkResolver } from "../directory/person.ts";
import { isSystemActor } from "../types.ts";
import { asError, reportFailure, reportFailureAs } from "../util/errors.ts";
import type { UserLink, UserLinkOrigin, UserLinkStore } from "./user-store.ts";
import DataLoader from "dataloader";

interface PrincipalLinkInput {
  principalId: unknown;
  canonicalId: unknown;
  evidence: unknown;
  linkedBy: string;
  origin?: UserLinkOrigin;
}

export const APP_IS_NOT_A_PERSON = "that principal is a Slack bot or app, not a person, so it cannot be linked to one";

export class PrincipalLinkError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export interface PrincipalLinkService extends PrincipalLinkResolver {
  list(): Promise<UserLink[]>;
  link(input: PrincipalLinkInput): Promise<UserLink>;
  linksFor(tenant: Tenant, principalIds: readonly string[]): Promise<UserLink[]>;
  linksWithOrigin(tenant: Tenant, origin: UserLinkOrigin): Promise<UserLink[]>;
  relink(tenant: Tenant, unlink: readonly string[], link: readonly PrincipalLinkInput[]): Promise<UserLink[]>;
  unlink(principalId: string): Promise<UserLink | null>;
  refresh(force?: boolean): Promise<void>;
}

type NewLink = Omit<UserLink, "userId">;

const MAX_ID_LENGTH = 255;
const MAX_EVIDENCE_LENGTH = 500;
const REFRESH_TTL_MS = 10_000;

function validId(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0 && value.trim().length <= MAX_ID_LENGTH;
}

export function createPrincipalLinkService(store: UserLinkStore, lock: AdvisoryLock): PrincipalLinkService {
  const links = perTenant(() => ({
    byAlias: new Map<string, UserLink>(),
    byCanonical: new Map<string, UserLink[]>(),
    userOf: new Map<string, string>(),
    primaryOf: new Map<string, string>(),
    claimed: new Map<string, string>(),
    ensure: new DataLoader<string, string | undefined>(
      async (keys) => {
        try {
          const users = await store.ensure(keys);
          return keys.map((key) => users.get(key));
        } catch (error) {
          if (keys.length === 1) throw error;
          reportFailure(
            `principal links: could not record ${keys.length} users together, so each is recorded alone`,
            error,
          );
          return Promise.all(
            keys.map((key) =>
              store.ensure([key]).then(
                (users) => users.get(key),
                (failure: unknown) => asError(failure),
              ),
            ),
          );
        }
      },
      { cache: false },
    ),
    refresh: createTtlRefresh(REFRESH_TTL_MS, async () => index(await store.links())),
  }));

  function index(rows: UserLink[]): void {
    const { byAlias, byCanonical, userOf, primaryOf, claimed } = links();
    byAlias.clear();
    byCanonical.clear();
    userOf.clear();
    primaryOf.clear();
    for (const row of rows) {
      userOf.set(foldPrincipalId(row.principalId), row.userId);
      if (row.principalId === row.canonicalId) {
        primaryOf.set(row.userId, row.canonicalId);
        continue;
      }
      byAlias.set(foldPrincipalId(row.principalId), row);
      const key = foldPrincipalId(row.canonicalId);
      const list = byCanonical.get(key) ?? [];
      list.push(row);
      byCanonical.set(key, list);
    }
    for (const [key, userId] of claimed) {
      if (!userOf.has(key)) {
        userOf.set(key, userId);
        if (!primaryOf.has(userId)) primaryOf.set(userId, key);
      }
    }
  }

  const refresh = (force?: boolean): Promise<void> => links().refresh(force);

  const checked = (input: PrincipalLinkInput, gone: ReadonlySet<string> = new Set()): UserLink | NewLink => {
    if (!validId(input.principalId) || !validId(input.canonicalId))
      throw new PrincipalLinkError(
        400,
        `principalId and canonicalId must be non-empty ids of at most ${MAX_ID_LENGTH} characters`,
      );
    const principalId = input.principalId.trim();
    const canonicalId = input.canonicalId.trim();
    const aliasKey = foldPrincipalId(principalId);
    const canonicalKey = foldPrincipalId(canonicalId);
    if (isSystemActor(aliasKey) || isSystemActor(canonicalKey))
      throw new PrincipalLinkError(400, "a system actor is QM itself, not a person, so it cannot be linked to one");
    const evidence = typeof input.evidence === "string" ? input.evidence.trim() : "";
    if (!evidence || evidence.length > MAX_EVIDENCE_LENGTH)
      throw new PrincipalLinkError(400, `evidence must say how the two identities were verified as one person`);
    if (aliasKey === canonicalKey) throw new PrincipalLinkError(400, "a principal cannot be linked to itself");
    const existing = gone.has(aliasKey) ? undefined : links().byAlias.get(aliasKey);
    if (existing) {
      if (foldPrincipalId(existing.canonicalId) === canonicalKey) return existing;
      throw new PrincipalLinkError(409, `${principalId} is already linked to ${existing.canonicalId}`);
    }
    const canonicalIsAlias = links().byAlias.get(canonicalKey);
    if (canonicalIsAlias && !gone.has(canonicalKey))
      throw new PrincipalLinkError(
        400,
        `${canonicalId} is itself linked to ${canonicalIsAlias.canonicalId}; link to that principal instead`,
      );
    if (links().byCanonical.has(aliasKey))
      throw new PrincipalLinkError(400, `${principalId} is the canonical principal of other links; unlink those first`);
    return {
      principalId: aliasKey,
      canonicalId: canonicalKey,
      evidence,
      linkedBy: input.linkedBy,
      createdAt: Date.now(),
      ...(input.origin ? { origin: input.origin } : {}),
    };
  };
  const confirmed = (stored: UserLink, row: { principalId: string; canonicalId: string }) => {
    if (foldPrincipalId(stored.canonicalId) !== row.canonicalId)
      throw new PrincipalLinkError(409, `${row.principalId} is already linked to ${stored.canonicalId}`);
    return stored;
  };

  return {
    canonical(key) {
      return links().byAlias.get(key)?.canonicalId ?? links().primaryOf.get(key);
    },
    userId(key) {
      const { userOf, primaryOf } = links();
      return userOf.get(key) ?? (primaryOf.has(key) ? key : undefined);
    },
    claim(key, userId) {
      const { userOf, primaryOf, claimed, ensure, refresh } = links();
      if (isSystemActor(key) || claimed.has(key)) return;
      claimed.set(key, userId);
      userOf.set(key, userId);
      primaryOf.set(userId, key);
      void ensure
        .load(key)
        .catch(reportFailureAs(`principal links: could not record the user for ${key}`, undefined))
        .then((recorded) => (recorded ? refresh.inFlight()?.catch(() => undefined) : undefined))
        .finally(() => claimed.delete(key));
    },
    aliases(key) {
      return (links().byCanonical.get(key) ?? []).map((row) => row.principalId);
    },
    refresh,
    async list() {
      await refresh(true);
      return [...links().byAlias.values()].sort(
        (a, b) => a.createdAt - b.createdAt || a.principalId.localeCompare(b.principalId),
      );
    },
    async link(input) {
      return lock.withLock("principal-links", async () => {
        await refresh(true);
        const row = checked(input);
        if ("userId" in row) return row;
        const stored = await store.link(row);
        await refresh(true);
        return confirmed(stored, row);
      });
    },
    async linksFor(tenant, principalIds) {
      return store.linksFor(tenant, principalIds.map(foldPrincipalId));
    },
    async linksWithOrigin(tenant, origin) {
      return store.linksWithOrigin(tenant, origin);
    },
    async relink(tenant, unlink, link) {
      explicitTenantId(tenant);
      return lock.withLock("principal-links", async () => {
        await refresh(true);
        const gone = new Set(unlink.map(foldPrincipalId));
        const rows = link.map((input) => checked(input, gone));
        const fresh = rows.filter((row): row is NewLink => !("userId" in row));
        const stored = await store.relink(tenant, [...gone], fresh);
        await refresh(true);
        stored.forEach((row, i) => confirmed(row, fresh[i]!));
        return rows.map((row) => ("userId" in row ? row : stored[fresh.indexOf(row)]!));
      });
    },
    async unlink(principalId) {
      return lock.withLock("principal-links", async () => {
        const row = await store.unlink(foldPrincipalId(principalId));
        await refresh(true);
        return row;
      });
    },
  };
}
