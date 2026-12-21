import type { Principal } from "../types.ts";
import { SEARCH_MAX_LIMIT, type BackendSearchHit, type SearchBackend, type SearchRequest } from "./core-search.ts";

export function createIntersectionBackend(opts: {
  name: string;
  key: (hit: BackendSearchHit) => string;
  searchForPrincipal: (principal: Principal, request: SearchRequest) => Promise<BackendSearchHit[]>;
}): SearchBackend {
  return {
    name: opts.name,
    async search(request) {
      const widest = request.principals.length > 1 ? { ...request, limit: SEARCH_MAX_LIMIT } : request;
      const resultSets = await Promise.all(
        request.principals.map((principal) => opts.searchForPrincipal(principal, widest)),
      );
      const [first, ...rest] = resultSets;
      if (!first) return [];
      const visible = rest.map((hits) => new Set(hits.map(opts.key)));
      return first.filter((hit) => visible.every((keys) => keys.has(opts.key(hit)))).slice(0, request.limit);
    },
  };
}
