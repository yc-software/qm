import type { PgPool } from "./pg-pool.ts";

const CACHE_MS = 30_000;

export function createInstallSetting<T>(
  pool: Pick<PgPool, "q">,
  key: string,
  read: (value: unknown) => T,
  now: () => number = Date.now,
): () => Promise<T> {
  let cached: { value: T; at: number } | null = null;
  return async () => {
    if (cached && now() - cached.at < CACHE_MS) return cached.value;
    const rows = await pool.q("SELECT value FROM qm_settings WHERE key = $1", [key]);
    cached = { value: read(rows[0]?.value), at: now() };
    return cached.value;
  };
}
