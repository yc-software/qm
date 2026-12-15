import { randomUUID } from "node:crypto";
import { z } from "zod";
import { hashId } from "../util/crypto.ts";
import { personKey } from "../directory/person.ts";
import type { RunSignalStore } from "../runs/run-signal-store.ts";
import type { SessionStateBus } from "../runs/session-state-bus.ts";
import type { ClientToolResult, DesktopInstallation } from "../types.ts";
import { relayToClient, signalClient, type ClientAddress } from "./client-relay.ts";
import { uiStateId, type UiStateStore } from "./ui-state.ts";

const RESULT_MARGIN_MS = 10_000;
const LIST_WAIT_MS = 2_000;
const UNNAMED_MAC = "Unnamed Mac";

export const NO_DESKTOP_TEXT =
  "No QM desktop app answered, so nothing ran on the person's Mac. Ask them to open the QM desktop app on their Mac, then try again.";

export const DESKTOP_PERSON_ONLY_TEXT =
  "The desktop tool runs only in a turn started by a message the person addressed to you themselves, or by work that message started. This turn was started some other way, so nothing ran on their Mac. If they want it done, ask them to send the request as a new message.";
export const DESKTOP_UNAVAILABLE_TEXT =
  "This server can't relay desktop calls for this turn, so nothing ran on the person's Mac.";

export const DESKTOP_CODE_REQUIRED_TEXT =
  "Pass code to run on the person's Mac, or set list to true to see which Macs have the QM desktop app open.";

type DesktopMachine = { id: string; name: string };

export type DesktopCall = ((
  args: unknown,
  timeoutMs: number,
  signal?: AbortSignal,
) => Promise<ClientToolResult | "timeout" | "cancelled">) & {
  machineName?: (id: string) => string | undefined;
  installation?: (machine?: string) => Promise<DesktopInstallation | undefined>;
};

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
const installationKey = (principalId: string, id: string) =>
  uiStateId(personKey(principalId), `desktop-installation:${id}`);

export const desktopInstallationIdOf = (key: unknown): string | undefined =>
  z.base64url().length(43).safeParse(key).success ? hashId(["desktop-installation", key as string], 32) : undefined;

export async function recordDesktopInstallation(
  uiState: UiStateStore,
  principalId: string,
  id: string,
  name: string | undefined,
): Promise<void> {
  const row = { value: name ? { name } : {}, updatedAt: Date.now() };
  if (name) await uiState.put(installationKey(principalId, id), row);
  else await uiState.insertIfAbsent(installationKey(principalId, id), row);
}

export function desktopCallFor(
  deps: Partial<RelayDeps>,
  turn: ClientAddress & { runId?: string; clientId?: string; clientName?: string; installationId?: string },
): DesktopCall | undefined {
  const { bus, uiState, signals } = deps;
  const { runId, clientId, clientName, installationId, ...to } = turn;
  if (!bus || !uiState || !signals || !runId) return undefined;
  const names = new Map<string, string>(clientId && clientName ? [[clientId, clientName]] : []);
  const desktopCall: DesktopCall = async (args, timeoutMs, signal) => {
    const { list, machine, ...rest } = (args ?? {}) as { list?: unknown; machine?: unknown; code?: unknown };
    if (list !== true && typeof rest.code !== "string") return { content: DESKTOP_CODE_REQUIRED_TEXT, isError: true };
    const callId = randomUUID();
    const pin = (typeof machine === "string" && machine) || clientId;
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
      for (const m of machines) if (m.name !== UNNAMED_MAC) names.set(m.id, m.name);
      return machines.length ? { content: JSON.stringify({ machines }) } : { content: NO_DESKTOP_TEXT, isError: true };
    }
    const claimed = last === undefined ? undefined : Boolean(last?.claimedBy);
    if (outcome === "cancelled" && claimed !== false) signalClient(bus, to, { kind: "desktop", callId, stop: true });
    if (outcome === "timeout" && claimed === false) return { content: NO_DESKTOP_TEXT, isError: true };
    return outcome;
  };
  desktopCall.machineName = (id) => names.get(id);
  desktopCall.installation = async (machine) => {
    const id = machine || (clientId && installationId);
    const row = id ? await uiState.get(installationKey(to.actorId, id)) : null;
    if (!id || !row) return undefined;
    const { name } = row.value as { name?: string };
    return name ? { id, name } : { id };
  };
  return desktopCall;
}

export async function claimDesktopCall(
  uiState: UiStateStore,
  principalId: string,
  callId: string,
  client: { id: string; installationKey?: string | undefined; name?: string | undefined },
) {
  const { id: clientId, name } = client;
  const installation = desktopInstallationIdOf(client.installationKey);
  const machineId = installation ?? clientId;
  let won = false;
  const row = await uiState.update(idOf(principalId, callId), (current) => {
    won = false;
    const call = pendingOf(current);
    if (!call || call.claimedBy || (call.clientId && call.clientId !== clientId && call.clientId !== installation))
      return current;
    won = true;
    if (call.list) {
      const machines = (call.machines ?? []).filter((m) => m.id !== machineId);
      return { ...current, value: { ...call, machines: [...machines, { id: machineId, name: name ?? UNNAMED_MAC }] } };
    }
    return { ...current, value: { ...call, claimedBy: clientId } };
  });
  const call = pendingOf(row);
  if (won && call?.list && installation) await recordDesktopInstallation(uiState, principalId, installation, name);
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
