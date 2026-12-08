import type { SkillItem } from "./composer";
import { matchesTerms, searchTerms } from "./text-search.ts";

export interface SkillShelf {
  key: string;
  skills: SkillItem[];
}

export type SkillEmptyState = "none" | "loading" | "filtered" | "empty";

const SHELF_ORDER = ["personal", "group", "channel", "persona", "team", "org"];

export function isArchivedSkill(skill: SkillItem): boolean {
  return skill.status === "archived";
}

export function shelfKey(skill: Pick<SkillItem, "scope" | "scopeId">): string {
  return skill.scopeId ?? skill.scope;
}

export function skillVariants(skills: readonly SkillItem[]): Map<string, SkillItem[]> {
  const byName = new Map<string, SkillItem[]>();
  for (const skill of skills) {
    if (!skill.id || isArchivedSkill(skill)) continue;
    byName.set(skill.name, [...(byName.get(skill.name) ?? []), skill]);
  }
  const variants = new Map<string, SkillItem[]>();
  for (const sameName of byName.values()) {
    if (sameName.length < 2) continue;
    for (const skill of sameName)
      variants.set(
        skill.id!,
        sameName.filter((other) => other !== skill),
      );
  }
  return variants;
}

export function queryWords(query: string): string[] {
  const trimmed = query.trim();
  return searchTerms(trimmed.startsWith("/") ? trimmed.slice(1) : trimmed);
}

export function searchSkills(skills: readonly SkillItem[], query: string): SkillItem[] {
  const words = queryWords(query);
  return skills.filter((skill) =>
    matchesTerms(`${skill.name} ${skill.description} ${skill.pack ? `pack ${skill.pack.upstreamName}` : ""}`, words),
  );
}

export function shelveSkills(
  skills: readonly SkillItem[],
  label: (skill: SkillItem) => string,
  ownKey: string | undefined,
): SkillShelf[] {
  const rank = (skill: SkillItem): number => {
    if (shelfKey(skill) === ownKey) return -1;
    const at = SHELF_ORDER.indexOf(skill.scope);
    return at < 0 ? SHELF_ORDER.length : at;
  };
  const shelves = new Map<string, SkillShelf & { label: string; rank: number }>();
  for (const skill of skills) {
    const key = shelfKey(skill);
    const shelf = shelves.get(key) ?? { key, label: label(skill), rank: rank(skill), skills: [] };
    shelf.skills.push(skill);
    shelves.set(key, shelf);
  }
  return [...shelves.values()]
    .sort((a, b) => a.rank - b.rank || a.label.localeCompare(b.label))
    .map(({ key, skills: members }) => ({ key, skills: members.sort((a, b) => a.name.localeCompare(b.name)) }));
}

export function skillEmptyState(total: number, visible: number, loading: boolean, searching: boolean): SkillEmptyState {
  if (loading && total === 0) return "loading";
  if (visible > 0) return "none";
  return searching ? "filtered" : "empty";
}
