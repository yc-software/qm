import type { DurableMap } from "../persistence/durable-map.ts";
import type { AdvisoryLock } from "../persistence/advisory-lock.ts";
import type { PublishedApp } from "./deploy-store.ts";

export const APP_PIN_LIMIT = 4;

export interface AppPin {
  appId?: string;
  seed?: string;
  title: string;
  pinnedAt: number;
}

export interface AppPinsDoc {
  person: string;
  pins: AppPin[];
  seedDefaults: string[];
}

type AppPinState = "ok" | "archived" | "no_access" | "seed_pending";

export interface AppPinView extends AppPin {
  id: string;
  position: number;
  state: AppPinState;
  embeddable: boolean;
  manage: boolean;
  app?: PublishedApp;
  permission?: "read" | "write";
}

export interface AppPinAccess {
  app(id: string): Promise<PublishedApp | null>;
  permission(app: PublishedApp): Promise<"read" | "write" | null>;
  canManage(app: PublishedApp): Promise<boolean>;
  seeded(seed: string): Promise<PublishedApp | null>;
  allowEmbedding(app: PublishedApp, embedAncestors: string[]): Promise<unknown>;
}

export interface AppPinDeps {
  store: DurableMap<AppPinsDoc>;
  lock: AdvisoryLock;
  origins: readonly string[];
  defaultSeeds: readonly string[];
  now?: () => number;
}

export class AppPinError extends Error {
  readonly code: "not_found" | "archived" | "pin_limit";
  constructor(code: AppPinError["code"], message: string) {
    super(message);
    this.code = code;
  }
}

const SEED_TITLES: Readonly<Record<string, string>> = { calendar: "Calendar", todos: "To-dos" };

const pinId = (pin: AppPin): string => pin.appId ?? `seed:${pin.seed}`;
const titleOf = (app: PublishedApp): string => app.displayName ?? app.name ?? app.id;
const docKey = (person: string): string => person.trim().toLowerCase();

function embeddable(app: PublishedApp, origins: readonly string[]): boolean {
  return origins.every((origin) => app.embedAncestors?.includes(origin));
}

export function createAppPins(deps: AppPinDeps) {
  const now = deps.now ?? Date.now;
  const locked = <T>(person: string, fn: (doc: AppPinsDoc) => Promise<T>): Promise<T> =>
    deps.lock.withLock(`app-pins:${docKey(person)}`, async () => {
      const doc = (await deps.store.get(docKey(person))) ?? { person: docKey(person), pins: [], seedDefaults: [] };
      return fn(doc);
    });

  async function settle(doc: AppPinsDoc, access: AppPinAccess): Promise<AppPinsDoc> {
    const pins = await Promise.all(
      doc.pins.map(async (pin) => {
        if (pin.appId || !pin.seed) return pin;
        const app = await access.seeded(pin.seed);
        return app ? { ...pin, appId: app.id } : pin;
      }),
    );
    const seedDefaults = [...doc.seedDefaults];
    for (const seed of deps.defaultSeeds.filter((s) => !seedDefaults.includes(s))) {
      seedDefaults.push(seed);
      if (pins.length >= APP_PIN_LIMIT) continue;
      const app = await access.seeded(seed);
      if (app && pins.some((pin) => pin.appId === app.id)) continue;
      pins.push(
        app
          ? { appId: app.id, seed, title: titleOf(app), pinnedAt: now() }
          : { seed, title: SEED_TITLES[seed] ?? seed, pinnedAt: now() },
      );
    }
    return { ...doc, pins, seedDefaults };
  }

  async function view(pin: AppPin, position: number, access: AppPinAccess): Promise<AppPinView> {
    const base = { ...pin, id: pinId(pin), position, embeddable: true, manage: false };
    if (!pin.appId) return { ...base, state: "seed_pending", manage: true };
    const app = await access.app(pin.appId);
    const permission = app ? await access.permission(app) : null;
    if (!app || !permission) return { ...base, state: "no_access", embeddable: false };
    const manage = await access.canManage(app);
    return {
      ...base,
      title: titleOf(app),
      state: app.status === "archived" ? "archived" : "ok",
      embeddable: embeddable(app, deps.origins),
      manage,
      app,
      permission,
    };
  }

  async function save(doc: AppPinsDoc, access: AppPinAccess): Promise<AppPinView[]> {
    await deps.store.put(docKey(doc.person), doc);
    return Promise.all(doc.pins.map((pin, i) => view(pin, i, access)));
  }

  const changed = (a: AppPinsDoc, b: AppPinsDoc): boolean => JSON.stringify(a) !== JSON.stringify(b);

  return {
    async list(person: string, access: AppPinAccess): Promise<AppPinView[]> {
      const stored = (await deps.store.get(docKey(person))) ?? { person: docKey(person), pins: [], seedDefaults: [] };
      const settled = await settle(stored, access);
      if (!changed(stored, settled)) return Promise.all(settled.pins.map((pin, i) => view(pin, i, access)));
      return locked(person, async (doc) => save(await settle(doc, access), access));
    },

    pin(person: string, appId: string, access: AppPinAccess): Promise<AppPinView[]> {
      return locked(person, async (current) => {
        const doc = await settle(current, access);
        const app = await access.app(appId);
        if (!app || !(await access.permission(app))) throw new AppPinError("not_found", "no such app");
        if (doc.pins.some((pin) => pin.appId === app.id)) return save(doc, access);
        if (app.status === "archived") throw new AppPinError("archived", "restore this app before pinning it");
        if (doc.pins.length >= APP_PIN_LIMIT)
          throw new AppPinError("pin_limit", `you can pin ${APP_PIN_LIMIT} apps; unpin one first`);
        if (!embeddable(app, deps.origins) && (await access.canManage(app)))
          await access.allowEmbedding(app, [...new Set([...(app.embedAncestors ?? []), ...deps.origins])]);
        const seed = app.seed && app.createdBy?.toLowerCase() === docKey(person) ? { seed: app.seed } : {};
        return save(
          { ...doc, pins: [...doc.pins, { appId: app.id, ...seed, title: titleOf(app), pinnedAt: now() }] },
          access,
        );
      });
    },

    reorder(person: string, order: readonly string[], access: AppPinAccess): Promise<AppPinView[]> {
      return locked(person, async (current) => {
        const doc = await settle(current, access);
        const rank = new Map(order.map((id, i) => [id, i] as const));
        const at = (pin: AppPin) => rank.get(pinId(pin)) ?? order.length;
        return save({ ...doc, pins: doc.pins.toSorted((a, b) => at(a) - at(b)) }, access);
      });
    },

    unpin(person: string, id: string, access: AppPinAccess): Promise<AppPinView[]> {
      return locked(person, async (current) => {
        const doc = await settle(current, access);
        return save({ ...doc, pins: doc.pins.filter((pin) => pinId(pin) !== id) }, access);
      });
    },
  };
}
