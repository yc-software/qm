import type { LoopOutput, LoopOutputState, LoopShipResult } from "./types.ts";
import type { DurableMap } from "../persistence/durable-map.ts";
import { contentPart } from "../triggers/trigger-store.ts";
import { hashId } from "../util/crypto.ts";
import { randomUUID } from "node:crypto";

export interface CaptureOutputInput {
  loopId: string;
  itemId: string;
  attemptId: string;
  ordinal?: number;
  shipAction: string;
  title: string;
  capturedBy: LoopOutput["capturedBy"];
  label?: string;
  externalRef?: string;
  summary?: string;
}

interface ClassifyOutputInput {
  title?: string;
  summary?: string;
  label?: string;
  externalRef?: string;
}

interface DecideOutputInput {
  actorId: string;
  note?: string;
}

export interface LoopOutputStore {
  capture(input: CaptureOutputInput): Promise<LoopOutput>;
  get(id: string): Promise<LoopOutput | null>;
  byLoop(loopId: string): Promise<LoopOutput[]>;
  byItem(itemId: string | readonly string[]): Promise<LoopOutput[]>;
  awaitingReview(loopId: string): Promise<LoopOutput[]>;
  classify(id: string, input: ClassifyOutputInput): Promise<LoopOutput | null>;
  promoteAttempt(itemId: string, attemptId: string): Promise<LoopOutput[]>;
  supersedeAttempt(itemId: string, attemptId: string): Promise<LoopOutput[]>;
  supersedeActiveSiblings(itemId: string | readonly string[], exceptOutputId: string): Promise<LoopOutput[]>;
  claimShipping(id: string, claimedAt?: number): Promise<LoopOutput | null>;
  beginShipAttempt(id: string, claimToken: string, shipFireKey: string): Promise<LoopOutput | null>;
  markUnconfirmed(id: string, claimToken: string): Promise<LoopOutput | null>;
  confirmShipped(id: string, input: DecideOutputInput): Promise<LoopOutput | null>;
  completeShipping(
    id: string,
    claimToken: string,
    input: DecideOutputInput,
    result: LoopShipResult,
  ): Promise<LoopOutput | null>;
  failShipping(id: string, claimToken: string): Promise<LoopOutput | null>;
  returnToLoop(id: string, input: DecideOutputInput): Promise<LoopOutput | null>;
  expireOlderThan(loopId: string, cutoff: number): Promise<LoopOutput[]>;
  deleteByLoop(loopId: string): Promise<void>;
}

function loopOutputId(
  loopId: string,
  itemId: string,
  attemptId: string,
  shipAction: string,
  ordinal: number,
  externalRef?: string,
): string {
  return hashId([
    contentPart(loopId),
    contentPart(itemId),
    contentPart(attemptId),
    contentPart(shipAction),
    contentPart(ordinal),
    contentPart(externalRef),
  ]);
}

const SHIP_LEASE_MS = 600_000;

const DECIDED: ReadonlySet<LoopOutputState> = new Set<LoopOutputState>(["shipped", "returned"]);

export function isDecided(output: LoopOutput): boolean {
  return DECIDED.has(output.state);
}

export function unresolvedOutput(output: LoopOutput): boolean {
  return output.state === "ready" || output.state === "shipping" || output.state === "unconfirmed";
}

export function createLoopOutputStore(
  backing: DurableMap<LoopOutput>,
  onEvent?: (output: LoopOutput) => void,
): LoopOutputStore {
  const forLoop = async (loopId: string): Promise<LoopOutput[]> =>
    (await backing.select({ where: { field: "loopId", anyOfFold: [loopId] } })).filter(
      (output) => output.loopId === loopId,
    );

  const ofItem = async (itemId: string | readonly string[]): Promise<LoopOutput[]> => {
    const ids = [itemId].flat();
    if (!ids.length) return [];
    return (await backing.select({ where: { field: "itemId", anyOfFold: ids } })).filter((o) => ids.includes(o.itemId));
  };
  const byAttempt = async (itemId: string, attemptId: string): Promise<LoopOutput[]> =>
    (await ofItem(itemId)).filter((output) => output.attemptId === attemptId);
  const applyAll = async (
    outputs: readonly Pick<LoopOutput, "id">[],
    when: (output: LoopOutput) => boolean,
    change: (output: LoopOutput, now: number) => LoopOutput,
  ): Promise<LoopOutput[]> => {
    const now = Date.now();
    const changed = await backing.mutateMany(
      outputs.map(({ id }) => ({ id, apply: (output) => (output && when(output) ? change(output, now) : null) })),
    );
    for (const output of changed) onEvent?.(output);
    return changed;
  };
  const applyIf = async (
    id: string,
    when: (output: LoopOutput) => boolean,
    change: (output: LoopOutput, now: number) => LoopOutput,
  ): Promise<LoopOutput | null> => (await applyAll([{ id }], when, change))[0] ?? null;
  const holdsClaim = (claimToken: string) => (output: LoopOutput) =>
    output.state === "shipping" && output.claimToken === claimToken;
  const supersede = (output: LoopOutput, now: number): LoopOutput => ({
    ...output,
    state: "superseded",
    updatedAt: now,
  });

  return {
    async capture(input) {
      const id = loopOutputId(
        input.loopId,
        input.itemId,
        input.attemptId,
        input.shipAction,
        input.ordinal ?? 0,
        input.externalRef,
      );
      const now = Date.now();
      const prior = (await ofItem(input.itemId)).filter(
        (output) =>
          output.loopId === input.loopId &&
          output.attemptId !== input.attemptId &&
          output.shipAction === input.shipAction &&
          output.externalRef === input.externalRef,
      );
      const candidate: LoopOutput = {
        id,
        loopId: input.loopId,
        itemId: input.itemId,
        attemptId: input.attemptId,
        shipAction: input.shipAction,
        title: input.title,
        state: "staged",
        capturedBy: input.capturedBy,
        createdAt: now,
        updatedAt: now,
        ...(prior.length ? { supersedesOutputIds: prior.map((output) => output.id) } : {}),
        ...(input.label !== undefined ? { label: input.label } : {}),
        ...(input.externalRef !== undefined ? { externalRef: input.externalRef } : {}),
        ...(input.summary !== undefined ? { summary: input.summary } : {}),
      };
      const captured = await backing.putIfAbsent(id, candidate);
      onEvent?.(captured);
      return captured;
    },
    get: (id) => backing.get(id),
    byLoop: forLoop,
    byItem: ofItem,
    async awaitingReview(loopId) {
      return (await forLoop(loopId))
        .filter((output) => output.state === "ready")
        .sort((a, b) => a.createdAt - b.createdAt);
    },
    async classify(id, input) {
      return applyIf(
        id,
        () => true,
        (output, now) => ({ ...output, ...input, updatedAt: now }),
      );
    },
    async promoteAttempt(itemId, attemptId) {
      return applyAll(
        await byAttempt(itemId, attemptId),
        (output) => output.state === "staged",
        (output, now) => ({ ...output, state: "ready", updatedAt: now }),
      );
    },
    async supersedeAttempt(itemId, attemptId) {
      return applyAll(
        await byAttempt(itemId, attemptId),
        (output) => output.state === "staged" || output.state === "ready",
        supersede,
      );
    },
    async supersedeActiveSiblings(itemId, exceptOutputId) {
      return applyAll(
        (await ofItem(itemId)).filter((output) => output.id !== exceptOutputId),
        (output) => output.state === "staged" || unresolvedOutput(output),
        supersede,
      );
    },
    async claimShipping(id, claimedAt = Date.now()) {
      return applyIf(
        id,
        (output) =>
          output.state === "ready" ||
          (output.state === "shipping" && (output.claimedAt ?? 0) + SHIP_LEASE_MS <= claimedAt),
        (output) => ({ ...output, state: "shipping", claimedAt, claimToken: randomUUID(), updatedAt: claimedAt }),
      );
    },
    async beginShipAttempt(id, claimToken, shipFireKey) {
      return applyIf(id, holdsClaim(claimToken), (output, now) => ({ ...output, shipFireKey, updatedAt: now }));
    },
    async markUnconfirmed(id, claimToken) {
      return applyIf(id, holdsClaim(claimToken), (output, now) => ({
        ...output,
        state: "unconfirmed",
        claimedAt: undefined,
        claimToken: undefined,
        updatedAt: now,
      }));
    },
    async confirmShipped(id, input) {
      return applyIf(
        id,
        (output) => output.state === "unconfirmed",
        (output, now) => ({
          ...output,
          state: "shipped",
          decidedBy: input.actorId,
          decidedAt: now,
          updatedAt: now,
          ...(input.note !== undefined ? { decisionNote: input.note } : {}),
        }),
      );
    },
    async completeShipping(id, claimToken, input, result) {
      return applyIf(id, holdsClaim(claimToken), (output, now) => ({
        ...output,
        state: "shipped",
        decidedBy: input.actorId,
        decidedAt: now,
        updatedAt: now,
        shipResult: result,
        claimedAt: undefined,
        claimToken: undefined,
        ...(input.note !== undefined ? { decisionNote: input.note } : {}),
      }));
    },
    async failShipping(id, claimToken) {
      return applyIf(id, holdsClaim(claimToken), (output, now) => ({
        ...output,
        state: "ready",
        claimedAt: undefined,
        claimToken: undefined,
        updatedAt: now,
      }));
    },
    async returnToLoop(id, input) {
      return applyIf(
        id,
        (output) => output.state === "ready" || output.state === "unconfirmed",
        (output, now) => ({
          ...output,
          state: "returned",
          decidedBy: input.actorId,
          decidedAt: now,
          updatedAt: now,
          ...(input.note !== undefined ? { decisionNote: input.note } : {}),
        }),
      );
    },
    async expireOlderThan(loopId, cutoff) {
      return applyAll(
        (await forLoop(loopId)).filter((output) => output.createdAt < cutoff),
        (output) => output.state === "ready",
        (output, now) => ({ ...output, state: "expired", updatedAt: now }),
      );
    },
    async deleteByLoop(loopId) {
      await backing.deleteMany((await forLoop(loopId)).map((output) => output.id));
    },
  };
}
