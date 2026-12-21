import { Bot, Box, Boxes, Brain, Clock, Rocket, Webhook, type IconNode } from "lucide";
import { deepLinkPath } from "./deep-link.ts";
import { matchesTerms, searchTerms } from "./text-search.ts";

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
    kind: "skills" | "crons" | "apps" | "webhooks" | "contexts" | "memory";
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
  contexts: { group: "Contexts", glyph: Boxes },
  memory: { group: "Memory", glyph: Brain },
};

function hitPath(base: string, hit: ResourceSearchResponse["hits"][number]): string {
  if (hit.kind === "contexts") return deepLinkPath(base, "contexts", null, hit.id);
  if (hit.kind === "memory") return `${deepLinkPath(base, "memory", null)}?fact=${encodeURIComponent(hit.id)}`;
  return deepLinkPath(base, hit.kind, null, null, hit.id);
}

export function resourceResults(
  result: ResourceSearchResponse,
  base: string,
): { hits: ResourceHit[]; failed: string[] } {
  return {
    hits: result.hits.map((hit) => ({
      title: hit.title,
      description: hit.snippet,
      ...kinds[hit.kind]!,
      href: hitPath(base, hit),
    })),
    failed: result.failed.map((kind) => kinds[kind]?.group ?? kind),
  };
}

export function matchBots(
  bots: ReadonlyArray<{ id: string; name: string; description: string }>,
  query: string,
  base: string,
): { hits: ResourceHit[]; named: boolean } {
  const terms = searchTerms(query);
  if (!terms.length) return { hits: [], named: false };
  const named = bots.filter((bot) => matchesTerms(bot.name, terms));
  const described = bots.filter((bot) => !named.includes(bot) && matchesTerms(`${bot.name} ${bot.description}`, terms));
  return {
    hits: [...named, ...described].map((bot) => ({
      title: bot.name,
      description: bot.description,
      group: "Bots",
      glyph: Bot,
      href: deepLinkPath(base, "personas", null, null, bot.id),
    })),
    named: named.length > 0,
  };
}

export function matchResources(hits: ResourceHit[], query: string): ResourceHit[] {
  const terms = searchTerms(query);
  if (!terms.length) return [];
  return hits.filter((h) => matchesTerms(`${h.title} ${h.description} ${h.group}`, terms));
}
