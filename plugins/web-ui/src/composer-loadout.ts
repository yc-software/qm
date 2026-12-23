import type { Api, Model } from "@earendil-works/pi-ai";
import type { ModelMetadata } from "./pi-models.ts";
import { modelBrand } from "./icons.ts";
import { EFFORT_LEVELS, migrateStoredModelValue, type EffortLevel, type ModelOption } from "./model-options.ts";

export interface LoadoutEntry {
  value: string;
  effort: EffortLevel;
  fast: boolean;
}

const ULTRAFAST_BASE_MODELS = new Map([
  ["gpt-6-astra-ultrafast", "gpt-6-astra"],
  ["gpt-6.1-sol-ultrafast", "gpt-6.1-sol"],
  ["gpt-6.2-sol-ultrafast", "gpt-6.2-sol"],
  ["gpt-6.2-astra-ultrafast", "gpt-6.2-astra"],
]);

export function isUltrafastModel(modelId: string): boolean {
  return ULTRAFAST_BASE_MODELS.has(modelId);
}

export function presetModelId(value: string): string {
  return ULTRAFAST_BASE_MODELS.get(value) ?? value;
}

export function ultrafastChoice(options: readonly ModelOption[], selected: ModelOption): ModelOption | undefined {
  const id = selected.model.id;
  const target = ULTRAFAST_BASE_MODELS.get(id) ?? [...ULTRAFAST_BASE_MODELS].find(([, base]) => base === id)?.[0];
  return options.find((option) => option.model.id === target);
}

function uniqueLoadout(entries: readonly LoadoutEntry[]): LoadoutEntry[] {
  const seen = new Set<string>();
  return entries.filter(({ value }) => {
    const modelId = presetModelId(value);
    if (seen.has(modelId)) return false;
    seen.add(modelId);
    return true;
  });
}

export function parseLoadout(raw: string | null): LoadoutEntry[] {
  try {
    const parsed: unknown = JSON.parse(raw ?? "[]");
    if (!Array.isArray(parsed)) return [];
    const entries: LoadoutEntry[] = [];
    for (const entry of parsed) {
      if (
        !entry ||
        typeof entry !== "object" ||
        typeof entry.value !== "string" ||
        !entry.value.trim() ||
        !EFFORT_LEVELS.some(({ value }) => value === entry.effort)
      )
        continue;
      entries.push({ value: entry.value, effort: entry.effort, fast: entry.fast === true });
    }
    return uniqueLoadout(entries);
  } catch {
    return [];
  }
}

export function upsertLoadout(entries: readonly LoadoutEntry[], entry: LoadoutEntry): LoadoutEntry[] {
  const next = uniqueLoadout(entries);
  const index = next.findIndex(({ value }) => presetModelId(value) === presetModelId(entry.value));
  if (index >= 0) next[index] = { ...entry };
  else next.push({ ...entry });
  return next;
}

export function reconcileLoadout(
  entries: readonly LoadoutEntry[],
  options: readonly ModelOption[],
  active: LoadoutEntry,
): LoadoutEntry[] {
  const available = new Set(options.map(({ value }) => value));
  const next = uniqueLoadout(entries).filter((entry) => available.has(entry.value));
  return available.has(active.value) ? upsertLoadout(next, active) : next;
}

export function effortLevelsForModel(model?: Model<Api>): Array<{ value: EffortLevel; label: string }> {
  const advertised = (model as ModelMetadata | undefined)?.effortLevels;
  const levels = EFFORT_LEVELS.filter(({ value }) => {
    if (value === "auto") return false;
    if (advertised) return advertised.includes(value);
    return value !== "adaptive" && value !== "default";
  });
  return [EFFORT_LEVELS.find(({ value }) => value === "auto")!, ...levels];
}

const GRADED_EFFORTS = EFFORT_LEVELS.slice(EFFORT_LEVELS.findIndex(({ value }) => value === "low")).map(
  ({ value }) => value,
);

export function offeredEffort(model: Model<Api> | undefined, effort: EffortLevel, fallback?: EffortLevel): EffortLevel {
  const offered = effortLevelsForModel(model).map(({ value }) => value);
  if (offered.includes(effort)) return effort;
  const index = GRADED_EFFORTS.indexOf(effort);
  const nearer = index < 0 ? [] : [...GRADED_EFFORTS.slice(index + 1), ...GRADED_EFFORTS.slice(0, index).reverse()];
  return (
    nearer.find((level) => offered.includes(level)) ?? (fallback && offered.includes(fallback) ? fallback : offered[0]!)
  );
}

export function modelLoadoutOptions(options: readonly ModelOption[], entries: readonly LoadoutEntry[]): ModelOption[] {
  const saved = new Map(uniqueLoadout(entries).map((entry) => [presetModelId(entry.value), entry.value]));
  return [...new Set(options.map((option) => presetModelId(option.value)))].flatMap((modelId) => {
    const compatible = options.filter((option) => presetModelId(option.value) === modelId);
    const preferred =
      compatible.find(({ value }) => value === saved.get(modelId)) ??
      compatible.find(({ model }) => model.id === modelId) ??
      compatible[0];
    return preferred ? [preferred] : [];
  });
}

const BRAND_ORDER = ["claude", "openai", "gemini"] as const;

export interface ModelProviderGroup {
  label: string;
  options: ModelOption[];
  latest: number;
}

function isDigit(char: string | undefined): boolean {
  return char !== undefined && char >= "0" && char <= "9";
}

function familyKey(text: string): string {
  return [...text.toLowerCase()].filter((char) => char !== char.toUpperCase() || isDigit(char)).join("");
}

function labelRelease(label: string): { family: string; version: number[] } {
  const name = label.slice(label.lastIndexOf("/") + 1);
  const start = [...name].findIndex(isDigit);
  if (start < 0) return { family: familyKey(name), version: [] };
  let end = start;
  while (isDigit(name[end]) || name[end] === ".") end++;
  return {
    family: familyKey(name.slice(0, start) + name.slice(end)),
    version: name.slice(start, end).split(".").filter(Boolean).map(Number),
  };
}

function newestFirst(a: number[], b: number[]): number {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const diff = (b[i] ?? -1) - (a[i] ?? -1);
    if (diff) return diff;
  }
  return 0;
}

export function groupModelsByProvider(options: readonly ModelOption[]): ModelProviderGroup[] {
  const groups = new Map<string, { source: string; rank: number; options: ModelOption[] }>();
  const makers = new Map(
    [...Map.groupBy(options, (option) => option.source)].map(([source, group]) => [
      source,
      new Set(group.map(({ groupLabel }) => groupLabel)).size,
    ]),
  );
  for (const option of options) {
    const label =
      option.source && makers.get(option.source) === 1
        ? option.source
        : [option.source, option.groupLabel].filter(Boolean).join(" · ");
    const group = groups.get(label);
    if (group) {
      group.options.push(option);
      continue;
    }
    const brand = modelBrand(option.displayProvider ?? String(option.model.provider));
    const rank = BRAND_ORDER.findIndex((key) => key === brand);
    groups.set(label, {
      source: option.source ?? "",
      rank: rank < 0 ? BRAND_ORDER.length : rank,
      options: [option],
    });
  }
  return [...groups]
    .sort(([a, x], [b, y]) => x.source.localeCompare(y.source) || x.rank - y.rank || a.localeCompare(b))
    .map(([label, { options }]) => {
      const families = new Set<string>();
      const [latest, older] = [[], []] as [ModelOption[], ModelOption[]];
      for (const { option, family } of options
        .map((option) => ({ option, ...labelRelease(option.label) }))
        .sort((x, y) => newestFirst(x.version, y.version))) {
        (families.has(family) ? older : latest).push(option);
        families.add(family);
      }
      return { label, options: [...latest, ...older], latest: latest.length };
    });
}

const LOADOUT_STORAGE_KEY = "web-ui:loadout";

export function loadLoadout(key = LOADOUT_STORAGE_KEY): LoadoutEntry[] {
  try {
    const entries = parseLoadout(localStorage.getItem(key));
    const migrated = entries.map((entry) => ({ ...entry, value: migrateStoredModelValue(entry.value) }));
    const normalized = uniqueLoadout(migrated);
    if (migrated.some((entry, index) => entry.value !== entries[index]!.value)) saveLoadout(normalized, key);
    return normalized;
  } catch {
    return [];
  }
}

export function saveLoadout(entries: LoadoutEntry[], key = LOADOUT_STORAGE_KEY): void {
  try {
    localStorage.setItem(key, JSON.stringify(entries));
  } catch {
    return;
  }
}

export function loadoutActions(
  options: () => readonly ModelOption[],
  current: () => LoadoutEntry,
  choose: (option: ModelOption, entry: LoadoutEntry) => void,
  supportsFast: (modelId: string) => boolean,
) {
  const apply = (entry: LoadoutEntry) => {
    const option = options().find((candidate) => candidate.value === entry.value);
    if (!option) return;
    choose(option, {
      value: option.value,
      effort: offeredEffort(option.model, entry.effort),
      fast: entry.fast && supportsFast(option.model.id),
    });
  };
  const selected = () => options().find((option) => option.value === current().value);
  return {
    apply,
    selectEffort: (effort: EffortLevel) => apply({ ...current(), effort }),
    toggleFastMode: () => {
      const option = selected();
      const target = option && isUltrafastModel(option.model.id) ? ultrafastChoice(options(), option) : undefined;
      apply({ ...current(), ...(target ? { value: target.value } : {}), fast: !current().fast });
    },
  };
}
