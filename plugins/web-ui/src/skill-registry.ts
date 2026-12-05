import type { SkillItem } from "./composer";

export interface SkillShelf {
  key: string;
  kind: string;
  skills: SkillItem[];
}

export type SkillEmptyState = "none" | "loading" | "filtered" | "empty";

const SHELF_ORDER = ["personal", "group", "channel", "persona", "team", "org"];
const PERSONAL_TINT = "--skill-hue:277;--skill-sat:1";
const ORG_TINT = "--skill-hue:250;--skill-sat:0.12";
const SHELF_HUES = [150, 340, 200, 60];

function rank(order: readonly string[], kind: string): number {
  const at = order.indexOf(kind);
  return at < 0 ? order.length : at;
}

export function isArchivedSkill(skill: SkillItem): boolean {
  return skill.status === "archived";
}

export function shelfKey(skill: Pick<SkillItem, "scope" | "scopeId">): string {
  return skill.scopeId ?? skill.scope;
}

export function shelfTints(shelves: ReadonlyArray<Pick<SkillShelf, "key" | "kind">>): Map<string, string> {
  const tints = new Map<string, string>();
  const taken = new Set<number>();
  for (const { key, kind } of shelves) {
    if (kind === "personal" || kind === "org") {
      tints.set(key, kind === "org" ? ORG_TINT : PERSONAL_TINT);
      continue;
    }
    let hash = 2166136261;
    for (let i = 0; i < key.length; i++) hash = Math.imul(hash ^ key.charCodeAt(i), 16777619);
    let slot = (hash >>> 0) % SHELF_HUES.length;
    for (let step = 1; step < SHELF_HUES.length && taken.has(slot); step++) slot = (slot + 1) % SHELF_HUES.length;
    taken.add(slot);
    tints.set(key, `--skill-hue:${SHELF_HUES[slot]};--skill-sat:1`);
  }
  return tints;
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
  const words = query.trim().toLowerCase();
  return (words.startsWith("/") ? words.slice(1) : words).split(" ").filter(Boolean);
}

export function searchSkills(
  skills: readonly SkillItem[],
  query: string,
  variants: ReadonlyMap<string, SkillItem[]> = new Map(),
): SkillItem[] {
  const words = queryWords(query);
  if (!words.length) return [...skills];
  return skills.filter((skill) => {
    const haystack = [
      skill.name,
      skill.description,
      skill.pack ? `pack ${skill.pack.upstreamName}` : "",
      skill.id && variants.has(skill.id) ? "variant override" : "",
    ]
      .join(" ")
      .toLowerCase();
    return words.every((word) => haystack.includes(word));
  });
}

export function shelveSkills(skills: readonly SkillItem[], label: (skill: SkillItem) => string): SkillShelf[] {
  const shelves = new Map<string, SkillShelf & { label: string }>();
  for (const skill of skills) {
    const key = shelfKey(skill);
    const shelf = shelves.get(key) ?? { key, kind: skill.scope, label: label(skill), skills: [] };
    shelf.skills.push(skill);
    shelves.set(key, shelf);
  }
  return [...shelves.values()]
    .sort((a, b) => rank(SHELF_ORDER, a.kind) - rank(SHELF_ORDER, b.kind) || a.label.localeCompare(b.label))
    .map(({ key, kind, skills: members }) => ({
      key,
      kind,
      skills: members.sort((a, b) => a.name.localeCompare(b.name)),
    }));
}

export function skillEmptyState(total: number, visible: number, loading: boolean): SkillEmptyState {
  if (loading && total === 0) return "loading";
  if (visible > 0) return "none";
  return total > 0 ? "filtered" : "empty";
}
