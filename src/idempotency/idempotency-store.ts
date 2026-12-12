import { randomUUID } from "node:crypto";
import { CONFIG_DEFAULTS, defaultHeartbeatIntervalMs } from "../config.ts";
import type { DurableMap } from "../persistence/durable-map.ts";
import { claimThenBind } from "../tenants/claim.ts";
import { reportFailure } from "../util/errors.ts";
import { createSweeper } from "../util/sweeper.ts";

export interface IdempotencyRecord {
  key: string;
  at?: number;
  binding?: string;
  claimToken?: string;
  claimExpiresAt?: number;
}

export interface IdempotencyStore {
  once(key: string, fn: () => Promise<void>): Promise<boolean>;
  bind(key: string, binding: string): Promise<boolean>;
  committed(key: string, binding?: string): Promise<boolean>;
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
    record.claimToken != null ? (record.claimExpiresAt ?? 0) <= t : (record.at ?? 0) < t - retentionMs;

  function pruneIfDue(t: number): void {
    if (t - lastPruneAt < pruneIntervalMs) return;
    lastPruneAt = t;
    const cutoff = t - retentionMs;
    void claimThenBind(backing.claimTenants, async () => {
      await backing.deleteBefore("at", cutoff);
      await backing.deleteBefore("claimExpiresAt", cutoff);
    }).catch((e: unknown) => {
      reportFailure("idempotency: retention prune", e);
    });
  }

  const isCommitted = async (key: string, binding?: string): Promise<boolean> => {
    const record = await backing.get(key);
    return (
      record != null &&
      record.claimToken == null &&
      record.at != null &&
      record.at >= now() - retentionMs &&
      (binding === undefined || record.binding === binding)
    );
  };

  async function claim(key: string, token: string): Promise<boolean> {
    for (;;) {
      const existing = await backing.get(key);
      const t = now();
      if (existing == null) {
        if (await backing.insertIfAbsent(key, { key, claimToken: token, claimExpiresAt: t + leaseTtlMs })) {
          return true;
        }
        continue;
      }
      if (!isReclaimable(existing, t)) return false;
      const updated = await backing.update(key, (current) => {
        const at = now();
        if (!isReclaimable(current, at)) return current;
        return { key, claimToken: token, claimExpiresAt: at + leaseTtlMs };
      });
      if (updated == null) continue;
      return updated.claimToken === token;
    }
  }

  return {
    async bind(key, binding) {
      const at = now();
      pruneIfDue(at);
      return (await backing.insertIfAbsent(key, { key, at, binding })) || isCommitted(key, binding);
    },
    async once(key, fn) {
      const token = randomUUID();
      if (!(await claim(key, token))) return false;
      let renewing = false;
      let leaseLost = false;
      const heartbeat = createSweeper(
        async () => {
          if (renewing) return;
          renewing = true;
          try {
            const updated = await backing.update(key, (current) => {
              if (current.claimToken !== token) return current;
              return { key, claimToken: token, claimExpiresAt: now() + leaseTtlMs };
            });
            if (!updated || updated.claimToken !== token) {
              leaseLost = true;
              reportFailure("idempotency: claim lease lost", new Error("claim no longer held"), key);
              void heartbeat.stop();
            }
          } catch (error) {
            reportFailure("idempotency: renew claim", error, key);
          } finally {
            renewing = false;
          }
        },
        heartbeatIntervalMs,
        { label: "idempotency: renew claim" },
      );
      heartbeat.start();

      try {
        await fn();
      } catch (error) {
        await heartbeat.stop();
        await backing
          .deleteIf(key, (current) => current.claimToken === token)
          .catch((releaseError: unknown) => {
            reportFailure("idempotency: release claim", releaseError, key);
          });
        throw error;
      }
      await heartbeat.stop();
      const at = now();
      let didCommit = false;
      await backing.update(key, (current) => {
        if (current.claimToken !== token) return current;
        didCommit = true;
        return { key, at };
      });
      if (!didCommit) {
        if (!leaseLost) {
          reportFailure("idempotency: claim lease lost", new Error("claim lost before commit"), key);
        }
        return false;
      }
      pruneIfDue(at);
      return true;
    },
    committed: isCommitted,
  };
}
