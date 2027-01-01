import { WorkAdmissionClosed, type AdmittedWork } from "../util/admitted-work.ts";
import { inboxSource, loadInboxVoiceProfile } from "./inbox-loop.ts";
import type { FileArtifactStore } from "../files/file-artifact-store.ts";
import { cronTriggerAuthority } from "../cron/authority.ts";
import type { CronStore } from "../cron/cron-store.ts";
import { boundLoopCron } from "./authority.ts";
import type { TurnRequest, TurnResult } from "../types.ts";
import type { Loop, LoopItem, LoopOutput } from "./types.ts";
import {
  destinationVisible,
  ownerPersona,
  runTrigger,
  type TriggerDeps,
  type TriggerOutcome,
} from "../triggers/run-trigger.ts";
import { reachEnqueue } from "../reach/reach.ts";
import { errMessage } from "../util/errors.ts";
import { userFacingFailureClause } from "../../plugins/chassis/src/failure-copy.ts";
import { isRunnable, type LoopStore } from "./loop-store.ts";
import type { LoopItemLedger } from "./item-ledger.ts";
import type { LoopOutputStore } from "./output-store.ts";
import type { ShipGrantStore } from "./ship-grant-store.ts";
import {
  DEFAULT_MAX_ATTEMPTS,
  DuplicateLoopFireError,
  runLoopFire,
  type CapturedArtifact,
  type FireSummary,
  fireNeedsAttention,
  fireOutcome,
} from "./runner.ts";
import { isTransientErrorCode, isTransientFailure, TransientTurnFailure } from "../core/turn-error.ts";
import { principalDestination } from "../reach/reach.ts";
import { collectVitals, evaluateGovernor, healthWorsened } from "./governor.ts";
import { unresolvedOutput } from "./output-store.ts";
import { decideShip, outputCandidate } from "./ship-gate.ts";
import { consolidates, prioritizes } from "./ledger-view.ts";
import { heldMembers, parseTriageDecisions, planTriage, previewWork, triageWork } from "./triage.ts";
import type { TriagePatch } from "./item-ledger.ts";
import { adapterForItem } from "./sources/index.ts";
import { claimThenBind } from "../tenants/claim.ts";
import {
  loopFireThreadRef,
  loopFireItemThreadRef,
  loopItemThreadRef,
  followUpPrompt,
  itemActionPrompt,
  liftBlock,
  splitProposalReply,
  fencedJson,
  listField,
  parseIntake,
  parseOutputs,
  parseJudgeReply,
  notDone,
  excerptReply,
  excerpt,
  intakePrompt,
  triagePrompt,
  workPrompt,
  judgePrompt,
  shipPrompt,
  type StageInput,
} from "./loop-stages.ts";
import type { InboxPass, InboxPassSummary } from "./verdict/pass.ts";

export interface LoopFireDeps {
  admittedWork?: AdmittedWork;
  lock?: import("../persistence/advisory-lock.ts").AdvisoryLock;
  loops: LoopStore;
  crons?: Pick<CronStore, "get">;
  triageEnabledFor?: (owner: string) => Promise<boolean>;
  items: LoopItemLedger;
  outputs: LoopOutputStore;
  grants: ShipGrantStore;
  files: Pick<FileArtifactStore, "listOwnedByScopes" | "open">;
  trigger: TriggerDeps;
  inboxPass?: InboxPass;
}

interface LoopFireResult {
  status: TurnResult["status"];
  note?: string;
  summary?: FireSummary;
  inFlight?: boolean;
  duplicate?: boolean;
}

interface ItemTurnResult {
  ok: boolean;
  reply?: string;
  note?: string;
  userNote?: string;
  sessionId?: string;
}

type LoopFollowUpOptions = Pick<TurnRequest, "model" | "thinkingLevel" | "fastMode" | "attachments">;

type StageOptions = LoopFollowUpOptions & Pick<TurnRequest, "readOnly"> & { onClaimed?: () => Promise<void> };

interface LoopFireOptions {
  enumerate?: boolean;
  onClaimed?: () => Promise<void>;
  webhookOrigin?: true;
}

function carryWebhook(loop: Loop, from: { webhookOrigin?: true } | undefined): Loop {
  return from?.webhookOrigin ? { ...loop, webhookOrigin: true } : loop;
}

export interface LoopFireService {
  fire(loopId: string, fireKey: string, cronId?: string, options?: LoopFireOptions): Promise<LoopFireResult>;
  followUp(
    loop: Loop,
    item: LoopItem,
    message: string,
    actorId: string,
    options?: LoopFollowUpOptions,
  ): Promise<LoopItem | null>;
  itemAction(
    loop: Loop,
    item: LoopItem,
    kind: string,
    args: Record<string, unknown>,
    options?: LoopFollowUpOptions,
  ): Promise<ItemTurnResult>;
  shipOutput(
    loopId: string,
    outputId: string,
    actorId: string,
    note?: string,
    options?: { webhookOrigin?: true },
  ): Promise<LoopOutput | null>;
  previewTriage(loop: Loop, triage: Loop["triage"]): Promise<TriagePreview[]>;
  returnOutput(
    loopId: string,
    outputId: string,
    actorId: string,
    note: string,
    options?: { webhookOrigin?: true },
  ): Promise<LoopOutput | null>;
  sweepStale(now: number): Promise<void>;
}

type TriagePreview = { id: string } & TriagePatch;

function transientOutcome(outcome: TriggerOutcome): boolean {
  if (outcome.authzFailed || !outcome.ran) return false;
  return outcome.status === "failed" && isTransientErrorCode(outcome.errorCode);
}

function notRunnable(loop: Loop): LoopFireResult {
  if (loop.state !== "quarantined") return { status: "silent", note: "loop is not runnable" };
  const reason = loop.healthReason ? `: ${loop.healthReason}` : "";
  return { status: "failed", note: `loop is quarantined${reason}; a person must clear the quarantine to resume it` };
}

export function createLoopFireService(deps: LoopFireDeps): LoopFireService {
  const admitted = <T>(work: () => Promise<T>): Promise<T> => deps.admittedWork?.run(work) ?? work();
  async function stageTurn(
    loop: Loop,
    fireKey: string,
    threadRef: string,
    input: StageInput,
    options?: StageOptions,
  ): Promise<TriggerOutcome> {
    let cron;
    try {
      const bound = await boundLoopCron(loop, deps.crons);
      cron = bound?.loopId === loop.id ? bound : null;
    } catch (e) {
      return { authzFailed: true, ran: false, note: errMessage(e) };
    }
    return runTrigger(deps.trigger, {
      ...cronTriggerAuthority(cron ?? loop),
      ...(loop.webhookOrigin ? { webhookOrigin: true } : {}),
      ...(typeof input === "string" ? { input } : input),
      fireKey,
      threadRef,
      surface: "loop",
      ...ownerPersona(loop.ownerScopeId),
      ...(options?.model ? { model: options.model } : {}),
      ...(options?.thinkingLevel ? { thinkingLevel: options.thinkingLevel } : {}),
      ...(typeof options?.fastMode === "boolean" ? { fastMode: options.fastMode } : {}),
      ...(options?.attachments?.length ? { attachments: options.attachments } : {}),
      ...(options?.readOnly ? { readOnly: true } : {}),
      ...(options?.onClaimed ? { onClaimed: options.onClaimed } : {}),
    });
  }

  async function decideTriage(
    loop: Loop,
    work: { open: LoopItem[]; pending: LoopItem[]; context: LoopItem[] },
    fireKey: string,
    threadRef: string,
  ): Promise<Map<string, TriagePatch>> {
    const prompt = triagePrompt(loop, work.context, work.pending);
    const outcome = await stageTurn(loop, fireKey, threadRef, prompt.stage, { readOnly: true });
    const failure = stageFailure("triage", outcome);
    if (failure) throw failure.error;
    const parsed = fencedJson(outcome.reply ?? "");
    if (parsed === undefined) throw new Error("triage: reply was not parseable");
    return planTriage(loop, work.open, prompt.pending, parseTriageDecisions(listField(parsed, "items") ?? []));
  }

  async function previewTriage(loop: Loop, triage: Loop["triage"]): Promise<TriagePreview[]> {
    const draft = { ...loop, triage };
    if (!prioritizes(draft) && !consolidates(draft)) return [];
    const work = previewWork(await deps.items.byLoop(loop.id));
    if (work.open.length === 0) return [];
    const fireKey = `loop:${loop.id}:triage-preview:${Date.now()}`;
    const patches = await decideTriage(draft, work, fireKey, loopFireThreadRef(loop.id, fireKey));
    return work.open.map((item) => {
      const { priority, reason, groupId } = { ...item.triage, ...patches.get(item.id) };
      return {
        id: item.id,
        ...(priority ? { priority } : {}),
        ...(reason ? { reason } : {}),
        ...(groupId ? { groupId } : {}),
      };
    });
  }

  async function triage(loop: Loop, fireKey: string, threadRef: string): Promise<void> {
    if (!(await deps.triageEnabledFor?.(loop.owner))) return;
    const work = triageWork(loop, await deps.items.byLoop(loop.id));
    if (!work) return;
    const patches = await decideTriage(loop, work, `${fireKey}:triage`, threadRef);
    for (const [id, patch] of patches) await deps.items.setTriage(id, patch, "agent");
  }

  function stageFailure(stage: string, outcome: TriggerOutcome): { error: Error; userMessage: string } | null {
    if (outcome.authzFailed)
      return {
        error: new Error(`${stage}: authorization failed — ${outcome.note ?? "owner check"}`),
        userMessage: outcome.note ?? "the turn was not authorized to run",
      };
    if (!outcome.ran) {
      const message = `${stage}: turn did not run${outcome.note ? ` — ${outcome.note}` : ""}`;
      return {
        error: outcome.inFlight ? new TransientTurnFailure(message) : new Error(message),
        userMessage: outcome.note ?? "the turn did not run",
      };
    }
    if (outcome.status !== "ok" && outcome.status !== "silent") {
      const message = `${stage}: turn ${outcome.status ?? "failed"}${outcome.note ? ` — ${outcome.note}` : ""}`;
      return {
        error: transientOutcome(outcome) ? new TransientTurnFailure(message) : new Error(message),
        userMessage: outcome.userNote ?? userFacingFailureClause({ status: outcome.status }),
      };
    }
    return null;
  }

  async function applyGovernor(
    loopId: string,
    fired?: { summary?: FireSummary; transientFailure?: string },
    evaluatedAt = Date.now(),
  ): Promise<void> {
    const summary = fired?.summary;
    const loop = await deps.loops.get(loopId);
    if (!loop) return;
    const vitals = await collectVitals(loop, { items: deps.items, outputs: deps.outputs }, evaluatedAt);
    if (fired?.transientFailure !== undefined) vitals.transientFailure = excerpt(fired.transientFailure);
    if (summary?.undeclaredShipActions.length) {
      vitals.undeclaredShipActions = [
        ...new Set([...(vitals.undeclaredShipActions ?? []), ...summary.undeclaredShipActions]),
      ];
    }
    const verdict = evaluateGovernor(loop, vitals, evaluatedAt);
    const previous = loop.health;
    const quarantine = verdict.actions.some((action) => action.type === "quarantine");
    if (quarantine) {
      await deps.loops.setState(loop.id, "quarantined");
    }
    await deps.loops.setHealth(loop.id, verdict.health, verdict.reason, verdict.throttle);
    const destination = loop.destination ?? (quarantine ? principalDestination(loop.owner, loop.owner) : undefined);
    if (
      verdict.escalate &&
      healthWorsened(previous, verdict.health) &&
      destination &&
      (await destinationVisible(deps.trigger, loop.owner, destination))
    ) {
      const lines = [
        `Loop "${loop.name}" is ${verdict.health}${verdict.reason ? `: ${verdict.reason}` : ""}.`,
        ...verdict.actions.map(
          (action) => `- ${action.type}: ${action.reason}${action.recommendation ? ` — ${action.recommendation}` : ""}`,
        ),
      ];
      await reachEnqueue({
        deliveries: deps.trigger.deliveries,
        destination,
        text: lines.join("\n"),
        idempotencyKey: `loop:${loop.id}:health:${verdict.health}:${evaluatedAt}`,
        provenance: {
          trigger: "loop",
          surface: "loop",
          fireKey: `loop:${loop.id}:governor`,
          sourceScopeId: loop.ownerScopeId,
          sourceThreadRef: `loop:${loop.id}:governor`,
        },
      }).catch((e: unknown) => console.error("%s", `[loops] governor ping for ${loop.id} failed:`, errMessage(e)));
    }
  }

  async function recordFailedFire(loopId: string, failure: unknown): Promise<LoopFireResult> {
    const transient = isTransientFailure(failure);
    await deps.loops.recordFireOutcome(loopId, transient ? "transient" : "failed");
    await applyGovernor(loopId, transient ? { transientFailure: errMessage(failure) } : undefined);
    return { status: "failed", note: errMessage(failure) };
  }

  async function fire(
    loopId: string,
    fireKey: string,
    cronId?: string,
    options?: LoopFireOptions,
  ): Promise<LoopFireResult> {
    try {
      const work = () => fireAdmitted(loopId, fireKey, cronId, options);
      return await admitted(work);
    } catch (error) {
      if (error instanceof WorkAdmissionClosed) return { status: "refused", note: error.message };
      throw error;
    }
  }

  async function fireAdmitted(
    loopId: string,
    fireKey: string,
    cronId?: string,
    options?: LoopFireOptions,
  ): Promise<LoopFireResult> {
    const stored = await deps.loops.get(loopId);
    if (!stored) return { status: "failed", note: "loop not found" };
    const loop = carryWebhook(stored, options);
    try {
      await boundLoopCron(loop, deps.crons, cronId);
    } catch (e) {
      return { status: "failed", note: errMessage(e) };
    }
    if (loop.state === "enabled" && (await deps.trigger.idempotency.committed(`${fireKey}:intake`))) {
      return { status: "silent", note: "duplicate fire key", duplicate: true };
    }
    const threadRef = loopFireThreadRef(loopId, fireKey);
    let profile: Promise<string | undefined> | undefined;
    const voiceProfile = () => (profile ??= loadInboxVoiceProfile(deps.files, loop));
    if (inboxSource(loop)) {
      if (!isRunnable(loop)) return notRunnable(loop);
      if (!deps.inboxPass) return { status: "failed", note: "inbox pass is not wired" };
      await options?.onClaimed?.();
      const firedAt = Date.now();
      const discover = options?.enumerate !== false;
      let summary: InboxPassSummary;
      try {
        summary = await deps.inboxPass(loop, { discover, voiceProfile: await voiceProfile() });
        await triage(loop, fireKey, threadRef);
      } catch (error) {
        return recordFailedFire(loopId, error);
      }
      const note = `scanned ${summary.checked}, new ${summary.discovered}, verdicts ${summary.verdicts}${
        summary.failures.length ? `; failures: ${summary.failures.map(excerpt).join("; ")}` : ""
      }`;
      if (summary.failures.length && summary.checked === summary.failures.length) {
        const failed = await recordFailedFire(loopId, summary.firstError);
        return { ...failed, note: `${failed.note}; ${note}` };
      }
      if (summary.scanned) await deps.loops.recordScan(loopId, firedAt);
      await deps.loops.recordFireOutcome(loopId, "ok");
      await applyGovernor(loopId);
      return { status: "silent", note };
    }
    const maxAttempts = loop.caps?.maxItemAttempts ?? DEFAULT_MAX_ATTEMPTS;
    const grants = await deps.grants.byLoop(loopId);
    const workOutputs = new Map<string, CapturedArtifact[]>();
    let members: Promise<LoopItem[]> | undefined;
    let held: Set<string> | undefined;

    let summary: FireSummary;
    try {
      summary = await runLoopFire(
        loop,
        { loops: deps.loops, items: deps.items, outputs: deps.outputs },
        {
          enumerate: async () => {
            if (options?.enumerate === false) return [];
            const outcome = await stageTurn(
              loop,
              `${fireKey}:intake`,
              threadRef,
              intakePrompt(loop),
              options?.onClaimed ? { onClaimed: options.onClaimed } : undefined,
            );
            if (!outcome.ran && !outcome.authzFailed)
              throw new DuplicateLoopFireError("duplicate fire key", Boolean(outcome.inFlight));
            const failure = stageFailure("intake", outcome);
            if (failure) throw failure.error;
            return parseIntake(outcome.reply ?? "");
          },
          triage: () => triage(loop, fireKey, threadRef),
          work: async ({ item, guidance }) => {
            const all = await (members ??= consolidates(loop) ? deps.items.byLoop(loop.id) : Promise.resolve([]));
            const heldIds = (held ??= heldMembers(loop, all));
            const itemThreadRef = loopFireItemThreadRef(loopId, fireKey, item.id);
            const similar = all.filter((member) => heldIds.has(member.id) && member.triage?.groupId === item.id);
            if (!item.webhookOrigin && similar.some((member) => member.webhookOrigin))
              await deps.items.markWebhookOrigin(item.id);
            const outcome = await stageTurn(
              [item, ...similar].reduce(carryWebhook, loop),
              `${fireKey}:work:${item.id}:${item.attempts}`,
              itemThreadRef,
              workPrompt(loop, item, guidance, similar, await voiceProfile()),
            );
            const failure = stageFailure("work", outcome);
            if (failure) throw failure.error;
            const parsed = fencedJson(outcome.reply ?? "");
            const proposal =
              parsed && typeof parsed === "object" && "proposal" in parsed
                ? adapterForItem(item)?.parseProposal(parsed.proposal)
                : null;
            if (proposal)
              await deps.items.setProposal(
                item.id,
                { data: proposal, by: "agent" },
                { expectedClaimToken: item.claimToken! },
              );
            const outputs = parseOutputs(outcome.reply ?? "");
            if (!proposal && !outputs) {
              const shown = outcome.reply ? `: ${excerpt(outcome.reply)}` : "";
              if (parsed && typeof parsed === "object" && "proposal" in parsed)
                throw new Error(`work: the proposal was not valid${shown}`);
              if (listField(parsed, "outputs"))
                throw new Error(`work: no outputs entry had a shipAction and a title${shown}`);
              throw new Error(`work: the reply had no readable outputs block${shown}`);
            }
            workOutputs.set(item.id, outputs ?? []);
            return { runId: outcome.sessionId ?? `${itemThreadRef}:work` };
          },
          captureOutputs: async ({ item }) => workOutputs.get(item.id) ?? [],
          evaluate: async ({ item, attempt }) => {
            const worked = (await deps.items.get(item.id)) ?? item;
            const outcome = await stageTurn(
              carryWebhook(loop, worked),
              `${fireKey}:judge:${item.id}:${attempt}`,
              loopFireItemThreadRef(loopId, fireKey, item.id),
              judgePrompt(loop, item),
            );
            const failure = stageFailure("judge", outcome);
            if (failure) throw failure.error;
            return parseJudgeReply(
              outcome.reply ?? "",
              loop.successChecks ?? [],
              loop.successCondition,
              attempt,
              maxAttempts,
            );
          },
          authorizeAutoShip: async (output) => {
            const currentLoop = await deps.loops.get(loop.id);
            if (!currentLoop || !isRunnable(currentLoop)) return null;
            const currentGrants = await deps.grants.byLoop(loop.id);
            return decideShip(currentLoop, outputCandidate(output), currentGrants).outcome === "auto"
              ? currentLoop
              : null;
          },
          ship: async ({ output }) =>
            shipOutput(loop.id, output.id, loop.owner, "auto-shipped by policy", {
              requireAuto: true,
              ...(loop.webhookOrigin ? { webhookOrigin: true } : {}),
            }),
        },
        grants,
      );
    } catch (e) {
      if (e instanceof DuplicateLoopFireError)
        return {
          status: "silent",
          note: "duplicate fire key",
          ...(e.inFlight ? { inFlight: true } : { duplicate: true }),
        };
      return recordFailedFire(loopId, e);
    }

    if (!summary.ran) return notRunnable(loop);
    const failed = summary.failures.length > 0;
    await applyGovernor(loopId, {
      summary,
      ...(fireOutcome(summary) === "transient" ? { transientFailure: summary.failures[0]! } : {}),
    });
    const note = [
      `enqueued ${summary.enqueued}, worked ${summary.worked}`,
      ...(summary.ready.length ? [`${summary.ready.length} held for review`] : []),
      ...(summary.shipped.length ? [`${summary.shipped.length} shipped`] : []),
      ...(summary.parked.length ? [`${summary.parked.length} parked`] : []),
      ...(summary.failures.length ? [`failures: ${summary.failures.map(excerpt).join("; ")}`] : []),
    ].join("; ");
    if (failed) return { status: "failed", note, summary };
    return { status: fireNeedsAttention(summary) ? "ok" : "silent", note, summary };
  }

  async function shipOutput(
    loopId: string,
    outputId: string,
    actorId: string,
    note?: string,
    options: { requireAuto?: boolean; webhookOrigin?: true } = {},
  ): Promise<LoopOutput | null> {
    let loop = await deps.loops.get(loopId);
    let output = await deps.outputs.get(outputId);
    if (!loop || !output || output.loopId !== loopId) return null;
    if (output.state === "shipped") return output;
    const decisionItemId = output.itemId;
    const decisionToken = await deps.items.acquireDecision(decisionItemId);
    if (!decisionToken) return null;
    try {
      output = await deps.outputs.get(outputId);
      if (!output || output.loopId !== loopId) return null;
      const item = await deps.items.get(output.itemId);
      if (!item || item.status !== "ready" || !item.outputIds.includes(outputId)) return null;
      loop = await deps.loops.get(loopId);
      if (!loop || !isRunnable(loop)) return null;
      if (options.requireAuto) {
        const grants = await deps.grants.byLoop(loopId);
        if (decideShip(loop, outputCandidate(output), grants).outcome !== "auto") return null;
      }
      if (output.state === "unconfirmed") {
        const shipped = await deps.outputs.confirmShipped(outputId, { actorId, ...(note ? { note } : {}) });
        if (shipped) await settleItem(loopId, shipped.itemId);
        return shipped;
      }
      const claimed = await deps.outputs.claimShipping(outputId);
      if (!claimed) return null;
      const claimToken = claimed.claimToken!;
      if (output.state === "shipping") return deps.outputs.markUnconfirmed(outputId, claimToken);
      const fireKey = `loop:${loopId}:ship:${outputId}`;
      if (!(await deps.outputs.beginShipAttempt(outputId, claimToken, fireKey))) return null;
      const outcome = await stageTurn(
        carryWebhook(carryWebhook(loop, options), item),
        fireKey,
        loopFireThreadRef(loopId, fireKey),
        shipPrompt(loop, claimed, note),
      );
      if (!outcome.ran && !outcome.authzFailed && (await deps.outputs.get(outputId))?.shipFireKey === fireKey) {
        return deps.outputs.markUnconfirmed(outputId, claimToken);
      }
      const undelivered = stageFailure("ship", outcome) ?? notDone("ship", outcome);
      if (undelivered) {
        await (outcome.ran
          ? deps.outputs.markUnconfirmed(outputId, claimToken)
          : deps.outputs.failShipping(outputId, claimToken));
        throw undelivered.error;
      }
      const shipped = await deps.outputs.completeShipping(
        outputId,
        claimToken,
        { actorId, ...(note ? { note } : {}) },
        {
          ...(outcome.status !== undefined ? { status: outcome.status } : {}),
          ...(outcome.note !== undefined ? { note: outcome.note } : {}),
          ...(outcome.reply !== undefined ? { reply: outcome.reply } : {}),
          ...(outcome.sessionId !== undefined ? { sessionId: outcome.sessionId } : {}),
        },
      );
      if (shipped) await settleItem(loopId, shipped.itemId);
      return shipped;
    } finally {
      await deps.items.releaseDecision(decisionItemId, decisionToken);
    }
  }

  async function settleItem(loopId: string, itemId: string): Promise<void> {
    const item = await deps.items.get(itemId);
    if (!item || item.status !== "ready") return;
    const outputs = await deps.outputs.byItem(itemId);
    if (outputs.every((output) => !unresolvedOutput(output))) await deps.items.markShipped(itemId);
  }

  async function returnOutput(
    loopId: string,
    outputId: string,
    actorId: string,
    note: string,
    options: { webhookOrigin?: true } = {},
  ): Promise<LoopOutput | null> {
    const output = await deps.outputs.get(outputId);
    if (!output || output.loopId !== loopId || (output.state !== "ready" && output.state !== "unconfirmed"))
      return null;
    const decisionToken = await deps.items.acquireDecision(output.itemId);
    if (!decisionToken) return null;
    try {
      if ((await deps.outputs.byItem(output.itemId)).some((candidate) => candidate.state === "shipping")) return null;
      if (options.webhookOrigin) await deps.items.markWebhookOrigin(output.itemId);
      const returned = await deps.outputs.returnToLoop(outputId, { actorId, note });
      if (returned) {
        await deps.outputs.supersedeActiveSiblings(returned.itemId, returned.id);
        await deps.items.returnToWork(returned.itemId, note);
      }
      return returned;
    } finally {
      await deps.items.releaseDecision(output.itemId, decisionToken);
    }
  }

  async function sweepStale(now: number): Promise<void> {
    await claimThenBind(deps.loops.claimTenants, async () => {
      for (const { id, state, governor, lastFiredAt, createdAt } of await deps.loops.list())
        if (state === "enabled" && now - (lastFiredAt ?? createdAt) > (governor?.staleFireMs ?? Infinity))
          await applyGovernor(id, undefined, now);
    });
  }

  async function followUp(
    loop: Loop,
    item: LoopItem,
    message: string,
    actorId: string,
    options?: LoopFollowUpOptions,
  ): Promise<LoopItem | null> {
    await deps.items.appendThread(item.id, [{ role: "human", text: message, actorId }]);
    const asked = { ...item, thread: (await deps.items.get(item.id))?.thread ?? item.thread };
    const fireKey = `loop:${loop.id}:item:${item.id}:followup:${Date.now()}`;
    const prompt = followUpPrompt(loop, asked, message, await loadInboxVoiceProfile(deps.files, loop));
    const outcome = await stageTurn(
      carryWebhook(loop, item),
      fireKey,
      loopItemThreadRef(loop.id, item.id),
      prompt,
      options,
    );
    const failure = stageFailure("item turn", outcome);
    if (failure) {
      await deps.items.appendThread(item.id, [
        { role: "system", text: `The agent could not answer: ${failure.userMessage}` },
      ]);
      throw new Error(failure.userMessage);
    }
    const { text, proposal } = splitProposalReply(outcome.reply ?? "");
    if (text) {
      await deps.items.appendThread(item.id, [{ role: "agent", text: excerptReply(text) }]);
    }
    if (proposal) {
      const adapter = adapterForItem(asked);
      const data = adapter ? adapter.parseProposal(proposal) : proposal;
      if (data) {
        await deps.items.setProposal(item.id, {
          data,
          by: "agent",
          ...(outcome.sessionId ? { sessionId: outcome.sessionId } : {}),
        });
      }
    }
    return deps.items.get(item.id);
  }

  async function itemAction(
    loop: Loop,
    item: LoopItem,
    kind: string,
    args: Record<string, unknown>,
    options?: LoopFollowUpOptions,
  ): Promise<ItemTurnResult> {
    const fireKey = `loop:${loop.id}:item:${item.id}:action:${kind}:${Date.now()}`;
    const prompt = itemActionPrompt(loop, item, kind, args, await loadInboxVoiceProfile(deps.files, loop));
    const outcome = await stageTurn(
      carryWebhook(loop, item),
      fireKey,
      loopItemThreadRef(loop.id, item.id),
      prompt,
      options,
    );
    const failure = stageFailure("item action", outcome) ?? notDone("item action", outcome);
    if (failure) return { ok: false, note: failure.error.message, userNote: failure.userMessage };
    const { text } = liftBlock(outcome.reply ?? "", "done");
    return {
      ok: true,
      ...(text ? { reply: text } : {}),
      ...(outcome.sessionId ? { sessionId: outcome.sessionId } : {}),
    };
  }

  return {
    fire: (loopId, fireKey, cronId, options) =>
      deps.lock
        ? deps.lock.withLock(`loop-lifecycle:${loopId}`, () => fire(loopId, fireKey, cronId, options))
        : fire(loopId, fireKey, cronId, options),
    shipOutput: (...args) => admitted(() => shipOutput(...args)),
    returnOutput,
    sweepStale,
    followUp: (...args) => admitted(() => followUp(...args)),
    itemAction: (...args) => admitted(() => itemAction(...args)),
    previewTriage: (...args) => admitted(() => previewTriage(...args)),
  };
}
