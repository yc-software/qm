import { randomUUID } from "node:crypto";
import { CONFIG_DEFAULTS, defaultHeartbeatIntervalMs } from "../config.ts";
import type { DurableMap } from "../persistence/durable-map.ts";
import { claimThenBind } from "../tenants/claim.ts";
import { reportFailure } from "../util/errors.ts";
import { createSweeper } from "../util/sweeper.ts";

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
  leaseTtlMs?: number;
  heartbeatIntervalMs?: number;
  now?: () => number;
}

const DEFAULT_RETENTION_MS = 14 * 24 * 60 * 60_000;
const DEFAULT_PRUNE_INTERVAL_MS = 60 * 60_000;

export function createIdempotencyStore(
  backing: DurableMap<IdempotencyRecord>,
  opts: IdempotencyStoreOptions = {},
): IdempotencyStore {
  const retentionMs = opts.retentionMs ?? DEFAULT_RETENTION_MS;
  const pruneIntervalMs = opts.pruneIntervalMs ?? DEFAULT_PRUNE_INTERVAL_MS;
  const leaseTtlMs = opts.leaseTtlMs ?? CONFIG_DEFAULTS.leaseTtlMs;
  const heartbeatIntervalMs = opts.heartbeatIntervalMs ?? defaultHeartbeatIntervalMs(leaseTtlMs);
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
      const existing = await backing.get(key);
      const t = now();
      if (existing == null) {
        if (await backing.insertIfAbsent(key, { key, at: t, claim: { token, expiresAt: t + leaseTtlMs } })) {
          return true;
        }
        continue;
      }
      if (!isReclaimable(existing, t)) return false;
      const updated = await backing.update(key, (current) => {
        const at = now();
        if (!isReclaimable(current, at)) return current;
        return { key, at, claim: { token, expiresAt: at + leaseTtlMs } };
      });
      if (updated == null) continue;
      return updated.claim?.token === token;
    }
  }

  return {
    async once(key, fn) {
      const token = randomUUID();
      if (!(await claim(key, token))) return false;
      let renewing = false;
      const heartbeat = createSweeper(
        async () => {
          if (renewing) return;
          renewing = true;
          try {
            const updated = await backing.update(key, (current) => {
              if (current.claim?.token !== token) return current;
              const at = now();
              return { key, at, claim: { token, expiresAt: at + leaseTtlMs } };
            });
            if (!updated || updated.claim?.token !== token) {
              reportFailure("idempotency: claim lease lost", new Error("claim no longer held"), key);
              void heartbeat.stop();
            }
          } finally {
            renewing = false;
          }
        },
        heartbeatIntervalMs,
        { label: `idempotency: renew claim (${key})` },
      );
      heartbeat.start();

      try {
        await fn();
      } catch (error) {
        await heartbeat.stop();
        await backing
          .deleteIf(key, (current) => current.claim?.token === token)
          .catch((releaseError: unknown) => {
            reportFailure("idempotency: release claim", releaseError, key);
          });
        throw error;
      }
      await heartbeat.stop();
      const at = now();
      await backing.put(key, { key, at });
      pruneIfDue(at);
      return true;
    },
    committed: isCommitted,
  };
}
