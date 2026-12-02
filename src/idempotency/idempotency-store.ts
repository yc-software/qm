import { randomUUID } from "node:crypto";
import { CONFIG_DEFAULTS } from "../config.ts";
import type { DurableMap } from "../persistence/durable-map.ts";
import { claimThenBind } from "../tenants/claim.ts";
import { reportFailure } from "../util/errors.ts";

export interface IdempotencyRecord {
  key: string;
  at: number;
  claim?: { token: string; expiresAt: number };
}

export interface IdempotencyStore {
  once(key: string, fn: () => Promise<void>): Promise<boolean>;
  committed(key: string): Promise<boolean>;
}

export interface IdempotencyStoreOptions {
  retentionMs?: number;
  pruneIntervalMs?: number;
  now?: () => number;
}

const DEFAULT_RETENTION_MS = 14 * 24 * 60 * 60_000;
const DEFAULT_PRUNE_INTERVAL_MS = 60 * 60_000;
const CLAIM_LEASE_MS = CONFIG_DEFAULTS.leaseTtlMs;
const CLAIM_HEARTBEAT_MS = Math.max(1_000, Math.floor(CLAIM_LEASE_MS / 3));

export function createIdempotencyStore(
  backing: DurableMap<IdempotencyRecord>,
  opts: IdempotencyStoreOptions = {},
): IdempotencyStore {
  const retentionMs = opts.retentionMs ?? DEFAULT_RETENTION_MS;
  const pruneIntervalMs = opts.pruneIntervalMs ?? DEFAULT_PRUNE_INTERVAL_MS;
  const now = opts.now ?? Date.now;
  let lastPruneAt = now();

  const isReclaimable = (record: IdempotencyRecord, t: number): boolean =>
    record.claim ? record.claim.expiresAt <= t : record.at < t - retentionMs;

  function pruneIfDue(t: number): void {
    if (t - lastPruneAt < pruneIntervalMs) return;
    lastPruneAt = t;
    const cutoff = t - retentionMs;
    void claimThenBind(backing.claimTenants, () => backing.deleteBefore("at", cutoff)).catch((e: unknown) => {
      reportFailure("idempotency: retention prune", e);
    });
  }

  const isCommitted = async (key: string): Promise<boolean> => {
    const record = await backing.get(key);
    return record != null && !record.claim && record.at >= now() - retentionMs;
  };

  async function claim(key: string, token: string): Promise<boolean> {
    for (;;) {
      const t = now();
      if (await backing.insertIfAbsent(key, { key, at: t, claim: { token, expiresAt: t + CLAIM_LEASE_MS } })) {
        return true;
      }
      const existing = await backing.get(key);
      if (existing == null) continue;
      if (!isReclaimable(existing, now())) return false;
      const updated = await backing.update(key, (current) => {
        const at = now();
        if (!isReclaimable(current, at)) return current;
        return { key, at, claim: { token, expiresAt: at + CLAIM_LEASE_MS } };
      });
      if (updated == null) continue;
      return updated.claim?.token === token;
    }
  }

  return {
    async once(key, fn) {
      const token = randomUUID();
      if (!(await claim(key, token))) return false;
      let stopped = false;
      let renewing: Promise<unknown> | null = null;
      const beat = setInterval(() => {
        if (stopped || renewing) return;
        renewing = backing
          .update(key, (current) => {
            if (current.claim?.token !== token) return current;
            const at = now();
            return { key, at, claim: { token, expiresAt: at + CLAIM_LEASE_MS } };
          })
          .then((updated) => {
            if (!updated || updated.claim?.token !== token) stopBeat();
          })
          .catch((e: unknown) => {
            reportFailure("idempotency: renew claim", e, key);
          })
          .finally(() => {
            renewing = null;
          });
      }, CLAIM_HEARTBEAT_MS);
      const stopBeat = (): void => {
        if (stopped) return;
        stopped = true;
        clearInterval(beat);
      };
      beat.unref?.();

      try {
        try {
          await fn();
        } catch (error) {
          stopBeat();
          if (renewing) await renewing;
          await backing
            .deleteIf(key, (current) => current.claim?.token === token)
            .catch((releaseError: unknown) => {
              reportFailure("idempotency: release claim", releaseError, key);
            });
          throw error;
        }
        stopBeat();
        if (renewing) await renewing;
        const at = now();
        await backing.put(key, { key, at });
        pruneIfDue(at);
        return true;
      } finally {
        stopBeat();
      }
    },
    committed: isCommitted,
  };
}
