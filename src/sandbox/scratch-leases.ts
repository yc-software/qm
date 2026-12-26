import { swallowAs } from "../util/errors.ts";
import type { SandboxHandle, TeardownOptions } from "./sandbox.ts";

type Open = (first: boolean) => Promise<string>;
type Retire = (settle: (retiring: Promise<void>) => Promise<void>) => Promise<void>;

export function createScratchLeases(
  queue: <T>(key: string, fn: () => Promise<T>) => Promise<T>,
  retireLabel: string,
  Keyed: new <V>() => Map<string, V> = Map,
) {
  const keyByName = new Keyed<string>();
  const holders = new Keyed<number>();

  async function enter(key: string, open: Open): Promise<{ name: string; coldStart: boolean }> {
    const held = holders.get(key) ?? 0;
    const name = await open(held === 0);
    keyByName.set(name, key);
    holders.set(key, held + 1);
    return { name, coldStart: held === 0 };
  }

  return {
    keyOf: (name: string) => keyByName.get(name),
    enter,
    acquire: (key: string, open: Open) => queue(`scratch:${key}`, () => enter(key, open)),
    release(handle: SandboxHandle, opts: TeardownOptions | undefined, retire: Retire): Promise<void> {
      const key = keyByName.get(handle.id);
      return queue(key ? `scratch:${key}` : handle.id, async () => {
        if (key !== undefined) {
          const held = holders.get(key) ?? 0;
          if (held > 1) {
            holders.set(key, held - 1);
            return;
          }
          holders.delete(key);
        }
        await retire((retiring) => (opts?.destroy ? retiring : retiring.catch(swallowAs(retireLabel, undefined))));
        keyByName.delete(handle.id);
      });
    },
  };
}
