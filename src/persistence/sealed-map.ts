import {
  decryptSecret,
  encryptSecret,
  isEncryptedSecret,
  type SecretKey,
} from "../connectors/connector-client-store.ts";
import { claimThenBind } from "../tenants/claim.ts";
import type { DurableMap } from "./durable-map.ts";

export type SecretFields<T> = (value: T, each: (secret: string) => string) => T;

export interface SealedMap<T> extends DurableMap<T> {
  reseal(): Promise<void>;
}

export function mapSecrets(values: Record<string, string>, each: (secret: string) => string): Record<string, string> {
  return Object.fromEntries(Object.entries(values).map(([name, value]) => [name, each(value)]));
}

export function sealedMap<T>(inner: DurableMap<T>, key: SecretKey, fields: SecretFields<T>): SealedMap<T> {
  const seal = (value: T): T => fields(value, (secret) => encryptSecret(secret, key));
  const open = <V>(value: V): V =>
    fields(value as unknown as T, (s) => (isEncryptedSecret(s) ? decryptSecret(s, key) : s)) as unknown as V;
  const openOrNull = (value: T | null): T | null => (value === null ? null : open(value));
  async function resealTenant(): Promise<void> {
    for (const [id, raw] of await inner.entries()) {
      let plain = false;
      fields(raw, (secret) => {
        plain ||= !isEncryptedSecret(secret);
        return secret;
      });
      if (plain) await inner.update(id, (current) => seal(open(current)));
    }
  }
  return {
    all: async () => (await inner.all()).map(open),
    entries: async () => (await inner.entries()).map(([id, value]) => [id, open(value)]),
    select: async (query) => (await inner.select(query)).map(open),
    selectEntries: async (query) => (await inner.selectEntries(query)).map(([id, value]) => [id, open(value)]),
    get: async (id) => openOrNull(await inner.get(id)),
    getMany: async (ids) => (await inner.getMany(ids)).map(open),
    put: (id, value) => inner.put(id, seal(value)),
    putIfAbsent: async (id, value) => open(await inner.putIfAbsent(id, seal(value))),
    insertIfAbsent: (id, value) => inner.insertIfAbsent(id, seal(value)),
    merge: async (id, patch) => openOrNull(await inner.merge(id, seal(patch as T))),
    update: async (id, fn) => openOrNull(await inner.update(id, (value) => seal(fn(open(value))))),
    mutateMany: async (updates) => {
      const sealed = updates.map(({ id, apply }) => ({
        id,
        apply: (value: T | null) => {
          const next = apply(openOrNull(value));
          return next === null ? null : seal(next);
        },
      }));
      return (await inner.mutateMany(sealed)).map(open);
    },
    deleteIf: (id, predicate) => inner.deleteIf(id, (value) => predicate(open(value))),
    delete: (id) => inner.delete(id),
    deleteMany: (ids) => inner.deleteMany(ids),
    take: async (id) => openOrNull(await inner.take(id)),
    claimIds: () => inner.claimIds(),
    claimTenants: () => inner.claimTenants(),
    deleteBefore: (field, cutoff) => inner.deleteBefore(field, cutoff),
    claimTenantsWhere: (field, value) => inner.claimTenantsWhere(field, value),
    version: () => inner.version(),
    reseal: async () => void (await claimThenBind(() => inner.claimTenants(), resealTenant)),
  };
}
