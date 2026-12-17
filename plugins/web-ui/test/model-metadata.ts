import type { ModelMetadata } from "../src/pi-models.ts";
import type { EffortLevel } from "../src/model-options.ts";

const LABELS: Record<EffortLevel, string> = {
  auto: "Default",
  adaptive: "Auto",
  default: "Provider default",
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "Extra high",
  max: "Max",
  ultracode: "Ultracode",
};

export function efforts(levels: EffortLevel[] = ["auto", "low", "medium", "high", "xhigh", "max", "ultracode"]) {
  return {
    efforts: levels.map((value) => ({ value, label: LABELS[value] })),
    nearestEffort: Object.fromEntries(levels.map((level) => [level, level])),
    releaseOrder: 0,
    latest: true,
  };
}

export function metadata(id: string, name = id, provider = "openai"): ModelMetadata {
  return {
    id,
    name,
    label: name,
    buttonLabel: name,
    provider,
    api: provider === "anthropic" ? "anthropic-messages" : "openai-completions",
    reasoning: false,
    input: ["text"],
    contextWindow: 98765,
    maxTokens: 4321,
    cost: { input: 7, output: 17, cacheRead: 0.2, cacheWrite: 9 },
    fastMode: false,
    defaultEffort: provider === "anthropic" ? "low" : "auto",
    ...efforts(),
  };
}
