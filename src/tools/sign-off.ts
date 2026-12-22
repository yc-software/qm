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

export function inTurnSignOff(authorize: (command: string, approvalKey?: string, exact?: boolean) => boolean) {
  return async (step: SignOffStep | string): Promise<boolean> => {
    const action: SignOffStep = typeof step === "string" ? { summary: step, key: step, decision: step } : step;
    const { summary, key: plain, decision } = action;
    let incompleteInput = action.incompleteInput;
    const key = `signoff:${hashId([plain], 64)}`;
    let text = typeof decision === "string" ? decision : undefined;
    if (decision && typeof decision === "object") {
      const screened = screenApprovalInput(decision);
      if (screened.json) text = `${summary}\n${screened.json}`;
      else incompleteInput = screened.incompleteInput;
    }
    const command = text ?? summary;
    const visible = screenApprovalText(command);
    if (authorize(visible, key, true)) return true;
    const pending = new NeedsApproval(visible, "needs your sign-off", {
      approvalKey: key,
      grantModes: { session: false, always: false },
    });
    pending.summary = summary === command ? visible : screenApprovalText(summary);
    if (incompleteInput) pending.incompleteInput = incompleteInput;
    else if (visible !== command) pending.incompleteInput = "secret_pattern";
    else if (!text?.trim()) pending.incompleteInput = "omitted";
    else if (pgTextSafe(text) !== text) pending.incompleteInput = "serialization";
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
