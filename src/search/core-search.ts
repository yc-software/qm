import { personKey } from "../directory/person.ts";
import type { Principal } from "../types.ts";
import type { CapabilityClaims } from "../auth/capability-token.ts";

const SEARCH_DEFAULT_LIMIT = 20;
export const SEARCH_MAX_LIMIT = 100;
type SearchHitType = "message" | "conversation" | "file" | "page" | "external";
export interface BackendSearchHit {
  id: string;
  type: SearchHitType;
  title?: string;
  snippet: string;
  url?: string;
  createdAt?: number;
  score?: number;
  metadata?: Record<string, unknown>;
}
interface SearchHit extends BackendSearchHit {
  backend: string;
}
export interface SearchRequest {
  query: string;
  principals: readonly Principal[];
  limit: number;
  botActor?: boolean;
  ownScopeBotWork?: boolean;
  capability?: CapabilityClaims;
}
export interface SearchBackend {
  name: string;
  search(request: SearchRequest): Promise<BackendSearchHit[]>;
}
export interface CoreSearch {
  search(
    input: Omit<SearchRequest, "limit"> & { limit?: number; offset?: number },
  ): Promise<{ hits: SearchHit[]; failedBackends: string[] }>;
}
function canonicalPrincipals(principals: readonly Principal[]): Principal[] {
  const unique = new Map<string, Principal>();
  for (const principal of principals) {
    const id = principal.id.trim();
    if (!id) continue;
    const key = personKey(id);
    if (!unique.has(key)) unique.set(key, { ...principal, id });
  }
  return [...unique.values()].sort((a, b) => a.id.localeCompare(b.id));
}
function searchLimit(limit: number | undefined): number {
  if (limit === undefined || !Number.isFinite(limit)) return SEARCH_DEFAULT_LIMIT;
  return Math.max(1, Math.min(SEARCH_MAX_LIMIT, Math.floor(limit)));
}
export function searchFailure(failedBackends: readonly string[]): string | undefined {
  if (!failedBackends.length) return undefined;
  return `search failed in: ${failedBackends.join(", ")}. Matches from there are missing, so fewer or zero hits is not evidence that nothing exists; retry before concluding.`;
}
export function createCoreSearch(
  backends: readonly SearchBackend[],
  opts: { onBackendError?: (backend: string, error: unknown) => void } = {},
): CoreSearch {
  const names = new Set<string>();
  for (const backend of backends) {
    if (!backend.name.trim() || names.has(backend.name))
      throw new Error(`duplicate or empty search backend: ${backend.name}`);
    names.add(backend.name);
  }
  return {
    async search(input) {
      const query = input.query.trim();
      const principals = canonicalPrincipals(input.principals);
      if (!query || !principals.length || principals.some((p) => p.type !== "internal"))
        return { hits: [], failedBackends: [] };
      const { offset: rawOffset, ...request } = input;
      const offset = Math.max(0, Math.floor(rawOffset ?? 0)) || 0;
      const limit = Math.min(offset + searchLimit(input.limit), SEARCH_MAX_LIMIT);
      const settled = await Promise.allSettled(
        backends.map((backend) => backend.search({ ...request, query, principals, limit })),
      );
      const hits: SearchHit[] = [];
      const failedBackends: string[] = [];
      for (const [index, result] of settled.entries()) {
        const backend = backends[index]!;
        if (result.status === "rejected") {
          failedBackends.push(backend.name);
          opts.onBackendError?.(backend.name, result.reason);
          continue;
        }
        for (const hit of result.value.slice(0, limit)) hits.push({ ...hit, backend: backend.name });
      }
      hits.sort((a, b) => (b.score ?? 0) - (a.score ?? 0) || (b.createdAt ?? 0) - (a.createdAt ?? 0));
      return { hits: hits.slice(offset, limit), failedBackends };
    },
  };
}
