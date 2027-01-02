import { decryptSecret, encryptSecret, type SecretKey } from "../connectors/connector-client-store.ts";
import type { DurableMap } from "../persistence/durable-map.ts";

export type SecretFields<T> = (value: T, each: (secret: string) => string) => T;

export type DeployRecords<T extends object> = ReturnType<typeof deployRecords<T>>;

export function mapSecrets(values: Record<string, string>, each: (secret: string) => string): Record<string, string> {
  return Object.fromEntries(Object.entries(values).map(([name, value]) => [name, each(value)]));
}

export function deployRecords<T extends object>(
  map: DurableMap<T>,
  key: SecretKey | undefined,
  fields: SecretFields<T>,
) {
  function open(stored: T & { deploySecretsSealed?: true }): T {
    if (!Object.hasOwn(stored, "deploySecretsSealed")) return stored;
    const { deploySecretsSealed, ...record } = stored;
    if (deploySecretsSealed !== true || !key) throw new Error("Cannot open sealed deployment record");
    return fields(record as T, (secret) => {
      if (!secret.startsWith("v2:")) throw new Error("Unsupported deployment secret format");
      return decryptSecret(secret, key);
    });
  }

  function writable(value: T): T {
    if (Object.hasOwn(value, "deploySecretsSealed")) throw new Error("Cannot replace sealed deployment secrets");
    return value;
  }

  return {
    open,
    writable,
    async requireWritable(id: string) {
      const value = await map.get(id);
      if (value) writable(value);
    },
    async get(id: string) {
      const value = await map.get(id);
      return value && open(value);
    },
    async put(id: string, value: T) {
      await map.mutateMany([
        {
          id,
          apply(current) {
            if (current) writable(current);
            return writable(value);
          },
        },
      ]);
    },
    putIfAbsent: async (id: string, value: T) => open(await map.putIfAbsent(id, writable(value))),
    deleteIf: (id: string, predicate: (value: T) => boolean) => map.deleteIf(id, (value) => predicate(writable(value))),
    async delete(id: string) {
      await map.deleteIf(id, (value) => Boolean(writable(value)));
    },
    refreshHeaders(current: T, headers: Record<string, string>) {
      if (!Object.hasOwn(current, "deploySecretsSealed")) return headers;
      open(current);
      return mapSecrets(headers, (value) => encryptSecret(value, key!));
    },
  };
}
