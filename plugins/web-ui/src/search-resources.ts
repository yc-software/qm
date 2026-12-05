import { deepLinkPath } from "./deep-link.ts";
import { matchesTerms, searchTerms } from "./text-search.ts";

export interface ResourceHit {
  title: string;
  description: string;
  group: string;
  href: string;
}
export interface ResourceSearchResponse {
  hits: Array<{
    id: string;
    kind: "skills" | "crons" | "apps" | "webhooks" | "contexts";
    title: string;
    snippet: string;
  }>;
  failed: string[];
  limited?: string[];
}
const labels: Record<string, string> = {
  skills: "Skills",
  crons: "Crons",
  apps: "Apps",
  webhooks: "Webhooks",
  contexts: "Projects",
};

export function resourceResults(
  result: ResourceSearchResponse,
  base: string,
): { hits: ResourceHit[]; failed: string[] } {
  return {
    hits: result.hits.map((hit) => ({
      title: hit.title,
      description: hit.snippet,
      group: labels[hit.kind]!,
      href: deepLinkPath(
        base,
        hit.kind,
        null,
        hit.kind === "contexts" ? hit.id : null,
        hit.kind === "contexts" ? null : hit.id,
      ),
    })),
    failed: result.failed.map((kind) => labels[kind] ?? kind),
  };
}

export function matchResources(hits: ResourceHit[], query: string): ResourceHit[] {
  const terms = searchTerms(query);
  if (!terms.length) return [];
  return hits.filter((h) => matchesTerms(`${h.title} ${h.description} ${h.group}`, terms));
}
