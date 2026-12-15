import { randomUUID } from "node:crypto";
import { EmbeddedJWK, jwtVerify } from "jose";
import { hashId } from "../util/crypto.ts";
import { errMessage } from "../util/errors.ts";
import { personKey } from "../directory/person.ts";
import type { RunSignalStore } from "../runs/run-signal-store.ts";
import type { SessionStateBus } from "../runs/session-state-bus.ts";
import type { ClientToolResult, DesktopInstallation } from "../types.ts";
import { relayToClient, signalClient, type ClientAddress } from "./client-relay.ts";
import { uiStateId, UI_STATE_MAX_BYTES, type UiStateStore } from "./ui-state.ts";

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
  machine?: string;
  claimedBy?: string;
  list?: true;
  machines?: DesktopMachine[];
}

type RelayDeps = { bus: SessionStateBus; uiState: UiStateStore; signals: RunSignalStore };

const idOf = (principalId: string, callId: string) => uiStateId(personKey(principalId), `desktop:${callId}`);
const pendingOf = (row: { value: unknown } | null): PendingCall | null => (row?.value as PendingCall) ?? null;
type KnownMac = { id: string; name?: string };

const knownMacsKey = (principalId: string) => uiStateId(personKey(principalId), "desktop-installations:known");
const knownMacs = (row: { value: unknown } | null): KnownMac[] => (row?.value as KnownMac[] | undefined) ?? [];

const PROOF_WINDOW = "5 minutes";

export async function desktopInstallationIdOf(
  proof: unknown,
  portalUrl: string | undefined,
  route: string,
): Promise<string | undefined> {
  if (typeof proof !== "string" || !portalUrl) return undefined;
  try {
    const { payload, protectedHeader } = await jwtVerify(proof, EmbeddedJWK, {
      algorithms: ["EdDSA"],
      typ: "dpop+jwt",
      maxTokenAge: PROOF_WINDOW,
      clockTolerance: PROOF_WINDOW,
    });
    const { htm, htu } = payload;
    const key = protectedHeader.jwk?.x;
    if (htm !== "POST" || htu !== new URL(route, portalUrl).href || !key)
      throw new Error(`it proves ${String(htm)} ${String(htu)}`);
    return hashId(["desktop-installation", key], 24);
  } catch (error) {
    console.warn("[desktop] installation proof rejected:", errMessage(error));
    return undefined;
  }
}

async function recordDesktopInstallation(
  uiState: UiStateStore,
  principalId: string,
  id: string,
  name: string | undefined,
): Promise<void> {
  const key = knownMacsKey(principalId);
  const known = knownMacs(await uiState.get(key)).find((mac) => mac.id === id);
  if (known && (!name || known.name === name)) return;
  let forgotten: string[] = [];
  await uiState.mutateMany([
    {
      id: key,
      apply: (row) => {
        const macs = knownMacs(row);
        const mac = { ...macs.find((m) => m.id === id), id, ...(name ? { name } : {}) };
        const value = [...macs.filter((m) => m.id !== id), mac];
        forgotten = [];
        while (Buffer.byteLength(JSON.stringify(value)) > UI_STATE_MAX_BYTES) forgotten.push(value.shift()!.id);
        return { value, updatedAt: Date.now() };
      },
    },
  ]);
  if (forgotten.length)
    console.warn(
      "[desktop] known Macs passed UI_STATE_MAX_BYTES; forgot the earliest",
      JSON.stringify({ limit: UI_STATE_MAX_BYTES, forgotten }),
    );
}

export function desktopCallFor(
  deps: Partial<RelayDeps>,
  turn: ClientAddress & { runId?: string; clientId?: string; clientName?: string; installationId?: string },
): DesktopCall | undefined {
  const { bus, uiState, signals } = deps;
  const { runId, clientId, clientName, installationId, ...to } = turn;
  if (!bus || !uiState || !signals || !runId) return undefined;
  const desktopCall: DesktopCall = async (args, timeoutMs, signal) => {
    const { list, machine, ...rest } = (args ?? {}) as { list?: unknown; machine?: unknown; code?: unknown };
    if (list !== true && typeof rest.code !== "string") return { content: DESKTOP_CODE_REQUIRED_TEXT, isError: true };
    const callId = randomUUID();
    const named = typeof machine === "string" && machine ? machine : undefined;
    const target = named ?? installationId;
    const pin = { ...(clientId && !named ? { clientId } : {}), ...(target ? { machine: target } : {}) };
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
    const known = knownMacs(await uiState.get(knownMacsKey(to.actorId)));
    const only = !machine && !installationId && !clientId && known.length === 1 ? known[0] : undefined;
    if (only) return { ...only, implied: true };
    const id = machine || installationId;
    const own =
      !machine && installationId ? { id: installationId, ...(clientName ? { name: clientName } : {}) } : undefined;
    return known.find((m) => m.id === id) ?? own;
  };
  return desktopCall;
}

export async function claimDesktopCall(
  uiState: UiStateStore,
  principalId: string,
  callId: string,
  client: { id: string; installation?: string | undefined; name?: string | undefined },
) {
  const { id: clientId, installation, name } = client;
  const id = installation ?? clientId;
  let won = false;
  const row = await uiState.update(idOf(principalId, callId), (current) => {
    won = false;
    const call = pendingOf(current);
    const otherMac = call?.machine && call.machine !== id;
    if (!call || call.claimedBy || (call.clientId && call.clientId !== clientId) || otherMac) return current;
    won = true;
    if (call.list) {
      const machines = (call.machines ?? []).filter((m) => m.id !== id);
      return { ...current, value: { ...call, machines: [...machines, { id, name: name ?? UNNAMED_MAC }] } };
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
