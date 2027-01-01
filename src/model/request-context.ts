import { AsyncLocalStorage } from "node:async_hooks";
import type { SessionOrigin } from "../sessions/session-store.ts";
import type { ModelAccount } from "../resolution/config-store.ts";
import type { ProviderKeys } from "./model-runtime.ts";

export interface ModelRequestContext {
  sessionId?: string;
  actorId?: string;
  scopeId?: string;
  origin?: SessionOrigin;
  modelAccount?: ModelAccount;
  personalKeys?: ProviderKeys;
}

const current = new AsyncLocalStorage<ModelRequestContext>();

export function withModelRequestContext<T>(
  { sessionId, actorId, scopeId, origin, modelAccount, personalKeys }: ModelRequestContext,
  work: () => T,
): T {
  return current.run({ sessionId, actorId, scopeId, origin, modelAccount, personalKeys }, work);
}

export function currentModelRequestContext(): ModelRequestContext {
  return current.getStore() ?? {};
}
