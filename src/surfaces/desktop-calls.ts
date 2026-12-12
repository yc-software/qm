import { randomUUID } from "node:crypto";
import { personKey } from "../directory/person.ts";
import type { RunSignalStore } from "../runs/run-signal-store.ts";
import type { SessionStateBus } from "../runs/session-state-bus.ts";
import type { ClientToolResult } from "../types.ts";
import { relayToClient, signalClient, type ClientAddress } from "./client-relay.ts";
import { uiStateId, type UiStateStore } from "./ui-state.ts";

const RESULT_MARGIN_MS = 10_000;
const LIST_WAIT_MS = 2_000;
const UNNAMED_MAC = "Unnamed Mac";

export const NO_DESKTOP_TEXT =
  "No QM desktop app answered, so nothing ran on the person's Mac: the app is closed, asleep or offline, and calling again won't reach it. Tell the person once, answer what you can from other tools and connectors, and use desktop again only after they say the app is open.";

export const DESKTOP_PERSON_ONLY_TEXT =
  "The desktop tool runs only in a turn started by a message the person addressed to you themselves, or by work that message started. This turn was started some other way, so nothing ran on their Mac. If they want it done, ask them to send the request as a new message.";
export const DESKTOP_UNAVAILABLE_TEXT =
  "This server can't relay desktop calls for this turn, so nothing ran on the person's Mac.";

export const DESKTOP_CODE_REQUIRED_TEXT =
  "Pass code to run on the person's Mac, or set list to true to see which Macs have the QM desktop app open.";

type DesktopMachine = { id: string; name: string };

export type DesktopCall = (
  args: unknown,
  timeoutMs: number,
  signal?: AbortSignal,
) => Promise<ClientToolResult | "timeout" | "cancelled">;

interface PendingCall {
  runId: string;
  args: unknown;
  deadline: number;
  clientId?: string;
  claimedBy?: string;
  list?: true;
  machines?: DesktopMachine[];
}

type RelayDeps = { bus: SessionStateBus; uiState: UiStateStore; signals: RunSignalStore };

const idOf = (principalId: string, callId: string) => uiStateId(personKey(principalId), `desktop:${callId}`);
const pendingOf = (row: { value: unknown } | null): PendingCall | null => (row?.value as PendingCall) ?? null;

export function desktopCallFor(
  deps: Partial<RelayDeps>,
  turn: ClientAddress & { runId?: string; clientId?: string },
): DesktopCall | undefined {
  const { bus, uiState, signals } = deps;
  const { runId, clientId, ...to } = turn;
  if (!bus || !uiState || !signals || !runId) return undefined;
  return async (args, timeoutMs, signal) => {
    const { list, machine, ...rest } = (args ?? {}) as { list?: unknown; machine?: unknown; code?: unknown };
    if (list !== true && typeof rest.code !== "string") return { content: DESKTOP_CODE_REQUIRED_TEXT, isError: true };
    const callId = randomUUID();
    const pin = typeof machine === "string" ? machine : clientId;
    const pending: PendingCall =
      list === true
        ? { runId, args: null, deadline: Date.now() + LIST_WAIT_MS, list: true }
        : { runId, args: rest, deadline: Date.now() + timeoutMs - RESULT_MARGIN_MS, ...(pin ? { clientId: pin } : {}) };
    const { outcome, last } = await relayToClient(
      { bus, uiState, signals },
      {
        to,
        pendingId: idOf(to.actorId, callId),
        pending: { ...pending },
        ui: { kind: "desktop", callId, ...(pending.list ? { list: true } : {}) },
        timeoutMs: pending.list ? LIST_WAIT_MS : timeoutMs,
        ...(signal ? { signal } : {}),
      },
    );
    if (pending.list) {
      if (outcome === "cancelled") return outcome;
      if (last === undefined) return { content: DESKTOP_UNAVAILABLE_TEXT, isError: true };
      const machines = (last?.machines as DesktopMachine[] | undefined) ?? [];
      return machines.length ? { content: JSON.stringify({ machines }) } : { content: NO_DESKTOP_TEXT, isError: true };
    }
    const claimed = last === undefined ? undefined : Boolean(last?.claimedBy);
    if (outcome === "cancelled" && claimed !== false) signalClient(bus, to, { kind: "desktop", callId, stop: true });
    if (outcome === "timeout" && claimed === false) return { content: NO_DESKTOP_TEXT, isError: true };
    return outcome;
  };
}

export async function claimDesktopCall(
  uiState: UiStateStore,
  principalId: string,
  callId: string,
  clientId: string,
  name?: string,
) {
  let won = false;
  const row = await uiState.update(idOf(principalId, callId), (current) => {
    won = false;
    const call = pendingOf(current);
    if (!call || call.claimedBy || (call.clientId && call.clientId !== clientId)) return current;
    won = true;
    if (call.list) {
      const machines = (call.machines ?? []).filter((m) => m.id !== clientId);
      return { ...current, value: { ...call, machines: [...machines, { id: clientId, name: name ?? UNNAMED_MAC }] } };
    }
    return { ...current, value: { ...call, claimedBy: clientId } };
  });
  const call = pendingOf(row);
  if (won && call?.list) return { list: true as const };
  return won && call?.claimedBy === clientId ? { runId: call.runId, args: call.args, deadline: call.deadline } : null;
}

export async function answerDesktopCall(
  deps: { uiState: UiStateStore; signals: RunSignalStore },
  principalId: string,
  callId: string,
  clientId: string,
  result: ClientToolResult,
): Promise<boolean> {
  const call = pendingOf(await deps.uiState.get(idOf(principalId, callId)));
  if (call?.claimedBy !== clientId) return false;
  return Boolean(
    await deps.signals.send(call.runId, {
      kind: "client_result",
      callId,
      result,
      dedupeKey: `client:${call.runId}:${callId}`,
    }),
  );
}
