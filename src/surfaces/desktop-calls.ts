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
  installation?: (machine?: string) => Promise<DesktopInstallation | undefined>;
};

interface PendingCall {
  runId: string;
  args: unknown;
  deadline: number;
  clientId?: string;
  installation?: string;
  claimedBy?: string;
  list?: true;
  machines?: DesktopMachine[];
}

type RelayDeps = { bus: SessionStateBus; uiState: UiStateStore; signals: RunSignalStore };

const idOf = (principalId: string, callId: string) => uiStateId(personKey(principalId), `desktop:${callId}`);
const pendingOf = (row: { value: unknown } | null): PendingCall | null => (row?.value as PendingCall) ?? null;
type Installations = Record<string, { name?: string }>;

const installationsKey = (principalId: string) => uiStateId(personKey(principalId), "desktop-installations:known");
const installationsOf = (row: { value: unknown } | null): Installations => (row?.value as Installations) ?? {};

export const desktopInstallationKeySchema = z.base64url().length(43);

export const desktopInstallationIdOf = (key: unknown): string | undefined =>
  desktopInstallationKeySchema.safeParse(key).success ? hashId(["desktop-installation", key as string], 24) : undefined;

export async function recordDesktopInstallation(
  uiState: UiStateStore,
  principalId: string,
  id: string,
  name: string | undefined,
): Promise<void> {
  const key = installationsKey(principalId);
  const known = installationsOf(await uiState.get(key))[id];
  if (known && (!name || known.name === name)) return;
  const withThis = (row: { value: unknown } | null) => ({
    value: { ...installationsOf(row), [id]: { ...installationsOf(row)[id], ...(name ? { name } : {}) } },
    updatedAt: Date.now(),
  });
  for (;;) {
    if (await uiState.update(key, withThis)) return;
    if (await uiState.insertIfAbsent(key, withThis(null))) return;
  }
}

export function desktopCallFor(
  deps: Partial<RelayDeps>,
  turn: ClientAddress & { runId?: string; clientId?: string; installationId?: string },
): DesktopCall | undefined {
  const { bus, uiState, signals } = deps;
  const { runId, clientId, installationId, ...to } = turn;
  if (!bus || !uiState || !signals || !runId) return undefined;
  const desktopCall: DesktopCall = async (args, timeoutMs, signal) => {
    const { list, machine, ...rest } = (args ?? {}) as { list?: unknown; machine?: unknown; code?: unknown };
    if (list !== true && typeof rest.code !== "string") return { content: DESKTOP_CODE_REQUIRED_TEXT, isError: true };
    const callId = randomUUID();
    const named = typeof machine === "string" && machine ? machine : undefined;
    const pin = named
      ? { installation: named }
      : { ...(clientId ? { clientId } : {}), ...(installationId ? { installation: installationId } : {}) };
    const pending: PendingCall =
      list === true
        ? { runId, args: null, deadline: Date.now() + LIST_WAIT_MS, list: true }
        : { runId, args: rest, deadline: Date.now() + timeoutMs - RESULT_MARGIN_MS, ...pin };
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
  desktopCall.installation = async (machine) => {
    const known = installationsOf(await uiState.get(installationsKey(to.actorId)));
    const ids = Object.keys(known);
    const only = !clientId && ids.length === 1 ? ids[0] : undefined;
    const id = machine || installationId || only;
    if (!id || !Object.hasOwn(known, id)) return undefined;
    return { id, ...known[id], ...(!machine && id === only ? { implied: true } : {}) };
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
  let won = false;
  const row = await uiState.update(idOf(principalId, callId), (current) => {
    won = false;
    const call = pendingOf(current);
    const otherMac = call?.installation ? call.installation !== installation : call?.list && !installation;
    if (!call || call.claimedBy || (call.clientId && call.clientId !== clientId) || otherMac) return current;
    won = true;
    if (call.list && installation) {
      const machines = (call.machines ?? []).filter((m) => m.id !== installation);
      return {
        ...current,
        value: { ...call, machines: [...machines, { id: installation, name: name ?? UNNAMED_MAC }] },
      };
    }
    return { ...current, value: { ...call, claimedBy: clientId } };
  });
  const call = pendingOf(row);
  if (won && installation) await recordDesktopInstallation(uiState, principalId, installation, name);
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
