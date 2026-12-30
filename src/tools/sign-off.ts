import { screenApprovalInput, screenApprovalText } from "../core/approval-requester.ts";
import { hashId } from "../util/crypto.ts";
import { pgTextSafe } from "../util/text.ts";
import type { IncompleteInput } from "../types.ts";
import { NeedsApproval } from "./primitives.ts";

export interface SignOffStep {
  summary: string;
  key: string;
  incompleteInput?: IncompleteInput;
  decision: string | null | Record<string, unknown>;
}

export function screenSignOff({
  summary,
  decision,
  incompleteInput,
}: Pick<SignOffStep, "summary" | "decision" | "incompleteInput">) {
  let text = typeof decision === "string" ? decision : undefined;
  if (decision && typeof decision === "object") {
    const screened = screenApprovalInput(decision, incompleteInput);
    if (screened.json) text = `${summary}\n${screened.json}`;
    else incompleteInput = screened.incompleteInput;
  }
  const command = text ?? summary;
  const visible = screenApprovalText(command);
  if (visible !== command) incompleteInput ??= "secret_pattern";
  else if (!text?.trim()) incompleteInput ??= "omitted";
  else if (pgTextSafe(text) !== text) incompleteInput ??= "serialization";
  return { visible, incompleteInput };
}

export function inTurnSignOff(authorize: (command: string, approvalKey?: string, exact?: boolean) => boolean) {
  return async (step: SignOffStep | string): Promise<boolean> => {
    const action = typeof step === "string" ? { summary: step, key: step, decision: step } : step;
    const { visible, incompleteInput } = screenSignOff(action);
    const key = `signoff:${hashId([action.key], 64)}`;
    if (!incompleteInput && authorize(visible, key, true)) return true;
    const pending = new NeedsApproval(visible, "needs your sign-off", {
      approvalKey: key,
      grantModes: { session: false, always: false },
    });
    pending.summary = screenApprovalText(action.summary);
    if (incompleteInput) pending.incompleteInput = incompleteInput;
    else pending.completeText = "signoff";
    throw pending;
  };
}

function brainForgetStep(ids: readonly string[]): SignOffStep | undefined {
  const refs = ids.filter((id) => id.includes(":")).toSorted();
  if (!refs.length) return undefined;
  const summary = `Forget brain facts ${refs.join(" ")}`;
  return { summary, key: `memory-forget:${refs.join(",")}`, decision: summary };
}

export async function signOffForget(ids: readonly string[], signOff: (step: SignOffStep) => Promise<boolean>) {
  const step = brainForgetStep(ids);
  return !step || signOff(step);
}
