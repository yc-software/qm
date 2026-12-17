import type { Api, Model } from "@earendil-works/pi-ai";
import type { ModelMetadata } from "./pi-models.ts";
import { modelBrand } from "./icons.ts";
import { defaultEffortForModel, migrateStoredModelValue, type EffortLevel, type ModelOption } from "./model-options.ts";
import { cachedModelMetadata } from "./runtime-config-cache.ts";

export interface LoadoutEntry {
  value: string;
  effort: EffortLevel;
  fast: boolean;
}

function metadata(model: Model<Api> | undefined): ModelMetadata | undefined {
  return model as ModelMetadata | undefined;
}

export function isUltrafastModel(modelId: string): boolean {
  return !!cachedModelMetadata(modelId)?.ultrafastOf;
}

export function ultrafastCost(modelId: string): string {
  return cachedModelMetadata(modelId)?.ultrafastCost ?? "";
}

export function presetModelId(value: string): string {
  return cachedModelMetadata(value)?.ultrafastOf ?? value;
}

export function ultrafastChoice(options: readonly ModelOption[], selected: ModelOption): ModelOption | undefined {
  const base = metadata(selected.model)?.ultrafastOf;
  return options.find(({ model }) => (base ? model.id === base : metadata(model)?.ultrafastOf === selected.model.id));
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
        typeof entry.effort !== "string"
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
  return metadata(model)?.efforts ?? [];
}

export function effortLabel(model: Model<Api> | undefined, effort: string): string {
  return effortLevelsForModel(model).find(({ value }) => value === effort)?.label ?? effort;
}

export function offeredEffort(model: Model<Api> | undefined, effort: EffortLevel): EffortLevel {
  return metadata(model)?.nearestEffort[effort] ?? defaultEffortForModel(model);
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

function release(option: ModelOption): number {
  return metadata(option.model)?.releaseOrder ?? Number.MAX_SAFE_INTEGER;
}

export function groupModelsByProvider(options: readonly ModelOption[]): ModelProviderGroup[] {
  const groups = new Map<string, { rank: number; options: ModelOption[] }>();
  for (const option of options) {
    const group = groups.get(option.groupLabel);
    if (group) {
      group.options.push(option);
      continue;
    }
    const brand = modelBrand(option.displayProvider ?? String(option.model.provider));
    const rank = BRAND_ORDER.findIndex((key) => key === brand);
    groups.set(option.groupLabel, { rank: rank < 0 ? BRAND_ORDER.length : rank, options: [option] });
  }
  return [...groups]
    .sort(([a, x], [b, y]) => x.rank - y.rank || a.localeCompare(b))
    .map(([label, { options }]) => {
      const ordered = options.sort(
        (a, b) => Number(!!metadata(b.model)?.latest) - Number(!!metadata(a.model)?.latest) || release(a) - release(b),
      );
      return { label, options: ordered, latest: ordered.filter(({ model }) => metadata(model)?.latest).length };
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
