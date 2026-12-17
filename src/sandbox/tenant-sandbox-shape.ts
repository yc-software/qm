import { createHash } from "node:crypto";
import { bootTenant, tenancyBooted } from "../tenants/boot.ts";
import { loadTenant } from "../tenants/cache.ts";
import { boundTenant } from "../tenants/context.ts";
import { loadedTenantSettings, type TenantSettings } from "../tenants/settings.ts";
import type { ModalClient, ModalShape } from "./modal-client.ts";
export type { ModalShape };
import { SandboxProvisionCleanupError, type Sandbox, type SandboxHandle } from "./sandbox.ts";
import type { LegacySandboxScopeDefaults } from "./sandbox-resource-upgrade.ts";
import type { SandboxBackendName } from "./sandbox-routing.ts";

interface TenantSandboxSettings {
  tenant: string;
  settings: TenantSettings;
}

export function sandboxTenant(): string | undefined {
  const tenant = boundTenant();
  const boot = bootTenant();
  if (tenant === undefined) {
    if (boot === undefined && tenancyBooted()) throw new Error("sandbox work needs a bound tenant");
    return undefined;
  }
  if (tenant === boot) return undefined;
  return tenant;
}

async function tenantSandboxSettings(): Promise<TenantSandboxSettings | undefined> {
  const tenant = sandboxTenant();
  if (tenant === undefined) return undefined;
  await loadTenant();
  const settings = loadedTenantSettings();
  if (!settings) throw new Error("tenant settings are not loaded");
  return { tenant, settings };
}

export function tenantNamePrefix(prefix: string, tenant: string): string {
  return `${prefix}-${createHash("sha256").update(tenant).digest("hex").slice(0, 8)}`;
}

export interface SpritesShape {
  token: string;
  namePrefix: string;
}

export async function tenantSpritesShape(base: SpritesShape): Promise<SpritesShape> {
  const bound = await tenantSandboxSettings();
  if (!bound) return base;
  const { tenant, settings } = bound;
  return {
    token: settings.spritesToken ?? base.token,
    namePrefix:
      settings.spritesToken && settings.spritesToken !== base.token && settings.spritesNamePrefix
        ? settings.spritesNamePrefix
        : tenantNamePrefix(base.namePrefix, tenant),
  };
}

function resolveModalShape(base: ModalShape, settings: TenantSettings): ModalShape {
  const environment = settings.modalEnvironment ?? base.environment;
  return { appName: settings.modalAppName ?? base.appName, ...(environment ? { environment } : {}) };
}

function modalShapeKey(shape: ModalShape): string {
  return `${shape.appName}\0${shape.environment ?? ""}`;
}

export async function tenantModalNamePrefix(prefix: string, base?: ModalShape): Promise<string> {
  const bound = await tenantSandboxSettings();
  if (!bound) return prefix;
  const { modalNamePrefix } = bound.settings;
  if (base && modalNamePrefix) {
    const resolved = resolveModalShape(base, bound.settings);
    const isolated =
      resolved.appName !== base.appName ||
      (base.environment !== undefined && resolved.environment !== base.environment);
    if (isolated) return modalNamePrefix;
  }
  return tenantNamePrefix(prefix, bound.tenant);
}

export function tenantModalClient(base: ModalShape, make: (shape: ModalShape) => ModalClient): ModalClient {
  const clients = new Map<string, ModalClient>();
  const deployment = make(base);
  const baseKey = modalShapeKey(base);
  const current = async (): Promise<ModalClient> => {
    const bound = await tenantSandboxSettings();
    if (!bound) return deployment;
    const shape = resolveModalShape(base, bound.settings);
    const key = modalShapeKey(shape);
    if (key === baseKey) return deployment;
    let client = clients.get(key);
    if (!client) clients.set(key, (client = make(shape)));
    return client;
  };
  const byId = (): Promise<ModalClient> => (boundTenant() === undefined ? Promise.resolve(deployment) : current());
  const listRunning = deployment.listRunning?.bind(deployment);
  return {
    ...(deployment.lifetimeMs !== undefined ? { lifetimeMs: deployment.lifetimeMs } : {}),
    baseShape: base,
    create: async (opts) => (await current()).create(opts),
    fromName: async (name) => (await current()).fromName(name),
    fromId: async (sandboxId) => (await byId()).fromId(sandboxId),
    terminate: async (sandboxId) => (await byId()).terminate(sandboxId),
    ...(listRunning ? { listRunning } : {}),
  };
}

export interface SandboxChoice {
  backend: SandboxBackendName;
  scopeBackends: LegacySandboxScopeDefaults;
}

export async function tenantSandboxChoice(base: SandboxChoice): Promise<SandboxChoice> {
  const bound = await tenantSandboxSettings();
  if (!bound) return base;
  const { sandboxBackend, sandboxScopeBackends } = bound.settings;
  if (!sandboxBackend && !sandboxScopeBackends) return base;
  return { backend: sandboxBackend ?? base.backend, scopeBackends: sandboxScopeBackends ?? {} };
}

export interface SuperserveShape {
  apiKey?: string;
  namePrefix: string;
  template?: string;
}

async function tenantSuperserveShape(base: SuperserveShape): Promise<SuperserveShape> {
  const bound = await tenantSandboxSettings();
  if (!bound) return base;
  const { superserveApiKey, superserveNamePrefix, superserveTemplate } = bound.settings;
  const template = superserveTemplate ?? base.template;
  const apiKey = superserveApiKey ?? base.apiKey;
  const shape = {
    ...(apiKey ? { apiKey } : {}),
    namePrefix:
      superserveApiKey && superserveApiKey !== base.apiKey && superserveNamePrefix
        ? superserveNamePrefix
        : tenantNamePrefix(base.namePrefix, bound.tenant),
  };
  return { ...shape, ...(template ? { template } : {}) };
}

const HANDLE_OWNER = Symbol("tenantSandboxOwner");
type OwnedHandle = SandboxHandle & { [HANDLE_OWNER]?: Sandbox };

function attachOwner(handle: SandboxHandle, owner: Sandbox): SandboxHandle {
  return Object.assign(handle, { [HANDLE_OWNER]: owner });
}

function ownerOf(arg: unknown): Sandbox | undefined {
  return typeof arg === "object" && arg !== null ? (arg as OwnedHandle)[HANDLE_OWNER] : undefined;
}

function tenantRoutedSandbox(deployment: Sandbox, current: () => Promise<Sandbox>): Sandbox {
  const delegated = Object.fromEntries(
    Object.entries(deployment)
      .filter(([, value]) => typeof value === "function")
      .map(([name]) => [
        name,
        async (...args: unknown[]): Promise<unknown> => {
          const sandbox = (ownerOf(args[0]) ?? (await current())) as unknown as Record<
            string,
            (...a: unknown[]) => Promise<unknown>
          >;
          try {
            const result = await sandbox[name]!(...args);
            if (name === "provision" && typeof result === "object" && result !== null) {
              return attachOwner(result as SandboxHandle, sandbox as unknown as Sandbox);
            }
            return result;
          } catch (err) {
            if (name === "provision" && err instanceof SandboxProvisionCleanupError) {
              attachOwner(err.handle, sandbox as unknown as Sandbox);
            }
            throw err;
          }
        },
      ]),
  );
  return { ...delegated, profile: deployment.profile } as unknown as Sandbox;
}

export function tenantSpritesSandbox(base: SpritesShape, make: (shape: SpritesShape) => Sandbox): Sandbox {
  const sandboxes = new Map<string, Sandbox>();
  const keyOf = (tenant: string | undefined, shape: SpritesShape): string =>
    JSON.stringify([tenant ?? "", shape.token, shape.namePrefix]);
  const deployment = make(base);
  sandboxes.set(keyOf(undefined, base), deployment);
  const current = async (): Promise<Sandbox> => {
    const tenant = sandboxTenant();
    const shape = await tenantSpritesShape(base);
    const key = keyOf(tenant, shape);
    let sandbox = sandboxes.get(key);
    if (!sandbox) sandboxes.set(key, (sandbox = make(shape)));
    return sandbox;
  };
  return tenantRoutedSandbox(deployment, current);
}

export function tenantSuperserveSandbox(
  base: SuperserveShape,
  make: (shape: SuperserveShape & { apiKey: string }) => Sandbox,
): Sandbox {
  const sandboxes = new Map<string, Sandbox>();
  const keyOf = (tenant: string | undefined, shape: SuperserveShape & { apiKey: string }): string =>
    JSON.stringify([tenant ?? "", shape.apiKey, shape.namePrefix, shape.template ?? ""]);
  const deployment = make({ ...base, apiKey: base.apiKey ?? "" });
  if (base.apiKey) sandboxes.set(keyOf(undefined, { ...base, apiKey: base.apiKey }), deployment);
  const current = async (): Promise<Sandbox> => {
    const tenant = sandboxTenant();
    const shape = await tenantSuperserveShape(base);
    const apiKey = shape.apiKey;
    if (!apiKey) throw new Error("superserve has no API key for this tenant; set superserveApiKey in its settings");
    const key = keyOf(tenant, { ...shape, apiKey });
    let sandbox = sandboxes.get(key);
    if (!sandbox) sandboxes.set(key, (sandbox = make({ ...shape, apiKey })));
    return sandbox;
  };
  return tenantRoutedSandbox(deployment, current);
}

export class TenantKeyedMap<V> extends Map<string, V> {
  private static key(name: string): string {
    return `${boundTenant() ?? ""}\0${name}`;
  }
  override get(name: string): V | undefined {
    return super.get(TenantKeyedMap.key(name));
  }
  override set(name: string, value: V): this {
    return super.set(TenantKeyedMap.key(name), value);
  }
  override has(name: string): boolean {
    return super.has(TenantKeyedMap.key(name));
  }
  override delete(name: string): boolean {
    return super.delete(TenantKeyedMap.key(name));
  }
}
