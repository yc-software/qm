import { MODEL_REGISTRY } from "./model-registry.ts";

export const CODEX_SUBSCRIPTION_PREFIX = "codex/";
const MODEL_CLASS_SUFFIX = "-latest";

function isVersionPart(part: string): boolean {
  return part !== "" && [...part].every((char) => char === "." || (char >= "0" && char <= "9"));
}

function modelRelease(id: string): { family: string; version: number[] } {
  const parts = id.split("-");
  const version = parts.filter(isVersionPart).join(".");
  return {
    family: parts.filter((part) => !isVersionPart(part)).join("-"),
    version: version ? version.split(".").map(Number) : [],
  };
}

function selectable(id: string): boolean {
  return MODEL_REGISTRY.some((m) => m.id === id && m.base);
}

function newerFirst(a: string, b: string): number {
  const [x, y] = [modelRelease(a).version, modelRelease(b).version];
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const diff = (y[i] ?? -1) - (x[i] ?? -1);
    if (diff) return diff;
  }
  return 0;
}

export const MODEL_CLASSES: ReadonlyMap<string, readonly string[]> = new Map(
  [
    ...Map.groupBy(
      MODEL_REGISTRY.map((m) => m.id).filter((id) => modelRelease(id).version.length),
      (id) => modelRelease(id).family + MODEL_CLASS_SUFFIX,
    ),
  ].map(([name, ids]) => [name, ids.sort((a, b) => Number(selectable(b)) - Number(selectable(a)) || newerFirst(a, b))]),
);

export function modelClassOf(id: string): string {
  const name = modelRelease(id).family + MODEL_CLASS_SUFFIX;
  return MODEL_CLASSES.get(name)?.includes(id) ? name : id;
}

export function modelClassMembers(id: string): readonly string[] | undefined {
  const prefix = id.startsWith(CODEX_SUBSCRIPTION_PREFIX) ? CODEX_SUBSCRIPTION_PREFIX : "";
  return MODEL_CLASSES.get(id.slice(prefix.length))?.map((member) => prefix + member);
}

export function modelClassName(id: string, field: "name" | "buttonLabel" = "name"): string | undefined {
  const newest = modelClassMembers(id)?.[0];
  const unprefixed = newest?.startsWith(CODEX_SUBSCRIPTION_PREFIX)
    ? newest.slice(CODEX_SUBSCRIPTION_PREFIX.length)
    : newest;
  const text = MODEL_REGISTRY.find((m) => m.id === unprefixed)?.[field];
  if (!unprefixed || !text) return undefined;
  return text
    .replace(modelRelease(unprefixed).version.join("."), "")
    .split(" ")
    .map((word) => (word.endsWith("-") ? word.slice(0, -1) : word))
    .filter(Boolean)
    .join(" ");
}
