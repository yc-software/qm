import type { TurnRuntimePurpose } from "../resolution/config-store.ts";
import type { TurnRequestFields } from "../types.ts";
import { GENERIC_CHAT } from "../surfaces/generic-chat/protocol.ts";

export function usesModelPicker(input: Pick<TurnRequestFields, "model" | "origin"> & { surface?: string }): boolean {
  return input.surface === "web" || (input.surface === GENERIC_CHAT && input.origin?.kind === "human" && !!input.model);
}

export function infrequentCronTurn(input: { surface?: string; automated: boolean; infrequentCron?: boolean }): boolean {
  return input.automated && input.surface === "cron" && input.infrequentCron === true;
}

export function turnRuntimePurpose(
  input: { surface?: string; automated: boolean; infrequentCron?: boolean },
  subagent = false,
): TurnRuntimePurpose | undefined {
  if (subagent) return "subagent";
  if (infrequentCronTurn(input)) return "infrequentCron";
  if (input.automated && (input.surface === "cron" || input.surface === "loop")) return "cron";
  return undefined;
}

export function resolveTurnFastMode(
  requested: boolean | undefined,
  humanTurn: boolean,
  interactiveDefault: boolean,
): boolean | undefined {
  if (typeof requested === "boolean") return requested;
  return humanTurn && interactiveDefault ? true : undefined;
}
