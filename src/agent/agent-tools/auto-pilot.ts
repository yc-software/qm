import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { findingText, mergeable, type ReviewRecord } from "../../auto-pilot/review.ts";
import type { ReviewOutcome } from "../../auto-pilot/service.ts";
import { errMessage } from "../../util/errors.ts";
import { sandboxSelector, text, type ToolKit } from "./kit.ts";

function report({ record, repoGuardrails }: ReviewOutcome): string {
  const text = described(record, repoGuardrails?.count);
  if (repoGuardrails?.memoryProblem)
    return `${text}\nThe repo's guardrails in memory could not be read (${repoGuardrails.memoryProblem}), so only the generic guardrails and .auto-pilot/ on the base branch were used; tell the person.`;
  if (repoGuardrails?.count === 0)
    return `${text}\nThis repo has no guardrails of its own: if this conversation has not started them, start the auto-pilot skill's guardrails.md in a background subagent now and do not wait for it.`;
  return text;
}

function described(record: ReviewRecord, repoGuardrails?: number): string {
  const waived = new Map(record.waivers?.map((w) => [w.finding, w.reason]));
  const lines = record.findings.map((f) => {
    const reason = waived.get(findingText(f));
    return `- ${findingText(f)}\n  fix: ${f.fix}${reason === undefined ? "" : `\n  waived: ${reason}`}`;
  });
  const against = repoGuardrails === undefined ? "" : ` against the generic and ${repoGuardrails} repo guardrails`;
  const head = `[review ${record.verdict}] ${record.subject.kind} ${record.id}, reviewed by ${record.model}${against}.`;
  const open = record.findings.filter((f) => !waived.has(findingText(f))).length;
  const next =
    record.verdict === "accept" || (record.findings.length && !open)
      ? "QM recorded it: exactly this content may now be pushed or published."
      : `QM did not clear it: ${open} finding(s) are open. Fix each and review again. Only the person can keep one: ask them, and with their reason call waive with the finding text exactly as shown; they approve it on a card.`;
  const tier = record.tier && [
    `Tier: ${record.tier.label}${record.tier.decision ? `, tier reviewer: ${record.tier.decision}` : ""}${record.tier.reason ? ` (${record.tier.reason})` : ""}.`,
    ...record.tier.reasons.map((reason) => `- ${reason}`),
    mergeable(record)
      ? `For this conversation's own PR, follow approve.md through checks, reviews and confirmed merge via the broker with sha ${record.id}. No separate merge request from the person is needed.`
      : "It may not merge without a human. Follow approve.md and tell the person what needs their decision.",
  ];
  return [head, ...lines, next, ...(tier ?? [])].join("\n");
}

export function autoPilotTools(kit: ToolKit) {
  const { ref, recordCall, recordResult } = kit;
  const sandbox_id = sandboxSelector("Sandbox holding the checkout or directory; omit for the default.");

  const review = defineTool({
    name: "auto_pilot_review",
    label: "auto_pilot review",
    description:
      "QM's core reviews a change against the generic and repo guardrails with a fresh model and records the verdict the push and publish gates read. For a checkout, commit first and give dir and base (the freshly fetched branch it merges into); HEAD is reviewed from where it left base. Omit base only when there is nothing to merge into, as in a new repository: the whole tree is reviewed. For an app, give publish_dir.",
    parameters: Type.Object({
      dir: Type.Optional(Type.String({ description: "The checkout." })),
      base: Type.Optional(
        Type.String({ description: "The ref the change merges into, e.g. origin/main; omit for a new repository." }),
      ),
      publish_dir: Type.Optional(Type.String({ description: "The directory an app publish will ship." })),
      sandbox_id,
    }),
    async execute(callId, params) {
      const autoPilot = ref.current?.autoPilot;
      await recordCall(callId, { tool: "auto_pilot", action: "review", ...params });
      const where = params.sandbox_id ? { sandboxId: params.sandbox_id } : {};
      const checkout = params.dir
        ? { dir: params.dir, ...(params.base ? { base: params.base } : {}), ...where }
        : undefined;
      const request = params.publish_dir ? { publishDir: params.publish_dir, ...where } : checkout;
      if (!autoPilot || !request)
        return recordResult(
          callId,
          { tool: "auto_pilot", action: "review", ok: false },
          text(
            autoPilot ? "[error] give dir (with base), or publish_dir" : "[error] auto-pilot is not on for this turn",
          ),
          true,
        );
      try {
        const outcome = await autoPilot.review(request);
        return recordResult(callId, { tool: "auto_pilot", action: "review", ok: true }, text(report(outcome)));
      } catch (error) {
        return recordResult(
          callId,
          { tool: "auto_pilot", action: "review", ok: false },
          text(`[error] the review did not run, nothing was recorded: ${errMessage(error)}`),
          true,
        );
      }
    },
  });

  const waive = defineTool({
    name: "auto_pilot_waive",
    label: "auto_pilot waive",
    description:
      "Keep findings of a recorded review that the person chose to accept, each with their reason. The person approves the exact call on a card.",
    parameters: Type.Object({
      id: Type.String({ description: "The commit or content id the review names." }),
      waivers: Type.Array(
        Type.Object({
          finding: Type.String({ description: "The finding's text exactly as the review showed it." }),
          reason: Type.String({ description: "The person's reason, in their words." }),
        }),
        { minItems: 1 },
      ),
    }),
    async execute(callId, params) {
      const autoPilot = ref.current?.autoPilot;
      await recordCall(callId, { tool: "auto_pilot", action: "waive", id: params.id });
      try {
        if (!autoPilot) throw new Error("auto-pilot is not on for this turn");
        const record = await autoPilot.waive(params.id, params.waivers);
        return recordResult(callId, { tool: "auto_pilot", action: "waive", ok: true }, text(described(record)));
      } catch (error) {
        return recordResult(
          callId,
          { tool: "auto_pilot", action: "waive", ok: false },
          text(`[error] ${errMessage(error)}`),
          true,
        );
      }
    },
  });

  return { review, waive };
}
