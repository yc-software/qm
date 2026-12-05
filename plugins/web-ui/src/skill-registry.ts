import type { SkillItem } from "./composer";

export interface SkillShelf {
  key: string;
  kind: string;
  skills: SkillItem[];
}

export type SkillEmptyState = "none" | "loading" | "filtered" | "empty";

const SHELF_ORDER = ["personal", "group", "channel", "persona", "team", "org"];
const PERSONAL_HUE = 265;
const ORG_HUE = 50;
const SHELF_HUES = [150, 200, 235, 310, 345, 20, 175];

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

export function shelfHue(kind: string, key: string): number {
  if (kind === "personal") return PERSONAL_HUE;
  if (kind === "org") return ORG_HUE;
  let hash = 2166136261;
  for (let i = 0; i < key.length; i++) hash = Math.imul(hash ^ key.charCodeAt(i), 16777619);
  return SHELF_HUES[(hash >>> 0) % SHELF_HUES.length]!;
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

export function searchSkills(
  skills: readonly SkillItem[],
  query: string,
  label: (skill: SkillItem) => string,
  variants: ReadonlyMap<string, SkillItem[]> = new Map(),
): SkillItem[] {
  const words = query.trim().toLowerCase().replace(/^\//, "").split(/\s+/).filter(Boolean);
  if (!words.length) return [...skills];
  return skills.filter((skill) => {
    const haystack = [
      skill.name,
      skill.description,
      label(skill),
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
