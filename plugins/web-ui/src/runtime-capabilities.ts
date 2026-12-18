import type { Api, Model } from "@earendil-works/pi-ai";

export type EffortLevel = "low" | "medium" | "high" | "xhigh" | "max" | "ultracode" | "auto" | "adaptive" | "default";

export function defaultEffortForModel(model: Model<Api> | undefined): EffortLevel {
  return ((model as { defaultEffort?: EffortLevel } | undefined)?.defaultEffort ?? "auto") as EffortLevel;
}
