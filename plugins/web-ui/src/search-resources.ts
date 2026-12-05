import { Box, Clock, Folder, Rocket, Webhook, type IconNode } from "lucide";
import { deepLinkPath } from "./deep-link.ts";

export interface ResourceHit {
  title: string;
  description: string;
  group: string;
  glyph: IconNode;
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
const kinds: Record<string, { group: string; glyph: IconNode }> = {
  skills: { group: "Skills", glyph: Box },
  crons: { group: "Crons", glyph: Clock },
  apps: { group: "Apps", glyph: Rocket },
  webhooks: { group: "Webhooks", glyph: Webhook },
  contexts: { group: "Projects", glyph: Folder },
};

export function resourceResults(
  result: ResourceSearchResponse,
  base: string,
): { hits: ResourceHit[]; failed: string[] } {
  return {
    hits: result.hits.map((hit) => ({
      title: hit.title,
      description: hit.snippet,
      ...kinds[hit.kind]!,
      href: deepLinkPath(
        base,
        hit.kind,
        null,
        hit.kind === "contexts" ? hit.id : null,
        hit.kind === "contexts" ? null : hit.id,
      ),
    })),
    failed: result.failed.map((kind) => kinds[kind]?.group ?? kind),
  };
}

export function matchResources(hits: ResourceHit[], query: string): ResourceHit[] {
  const terms = query.trim().toLocaleLowerCase().split(/\s+/).filter(Boolean);
  if (!terms.length) return [];
  return hits.filter((h) => {
    const text = `${h.title} ${h.description} ${h.group}`.toLocaleLowerCase();
    return terms.every((term) => text.includes(term));
  });
}
