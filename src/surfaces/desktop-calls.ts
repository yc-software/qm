import { randomUUID } from "node:crypto";
import { verifyPossessionProof } from "../auth/possession-proof.ts";
import type { ReplayDedupe } from "../auth/replay-dedupe.ts";
import { hashId } from "../util/crypto.ts";
import { personKey } from "../directory/person.ts";
import type { RunSignalStore } from "../runs/run-signal-store.ts";
import type { SessionStateBus } from "../runs/session-state-bus.ts";
import type { ClientToolResult, DesktopInstallation, TurnRequest } from "../types.ts";
import { webUiUrl } from "../util/conversation-links.ts";
import { relayToClient, signalClient, type ClientAddress } from "./client-relay.ts";
import { uiStateId, UI_STATE_MAX_BYTES, type UiStateStore } from "./ui-state.ts";

const RESULT_MARGIN_MS = 10_000;
const LIST_WAIT_MS = 2_000;
const UNNAMED_MAC = "Unnamed Mac";

function noDesktop(publicWebUrl?: string): ClientToolResult {
  const url = webUiUrl(publicWebUrl, "/api/desktop/download");
  return {
    content: `No QM desktop app answered, so nothing ran on the person's Mac. Give the best help you can without it. Suggesting the app is unwelcome if it already came up in this conversation, if they don't want to install anything, if setting it up failed, if their words or file paths point to Linux or Windows, or if the task can be done without their Mac; then don't mention it. Otherwise, if they asked you to do the step, end with this one sentence, naming the step in place of “that”: “I can do that for you via QM’s ${url ? `[desktop app](${url})` : "desktop app"} if you like.” Unless they ask, add nothing else about the app: no benefits, setup steps or requests to open it.`,
    isError: true,
  };
}

export const NO_MAC_ANSWER_TEXT =
  "The Mac this call was sent to did not answer, so nothing ran. Call desktop with list set to true to see which of the person's Macs are open, then name one as machine.";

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
  unproven?: string;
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

export async function desktopInstallationIdOf(
  proof: unknown,
  deps: { portalUrl?: string | undefined; replayDedupe?: ReplayDedupe | undefined },
  route: string,
): Promise<string | undefined> {
  if (typeof proof !== "string") return undefined;
  const { portalUrl, replayDedupe } = deps;
  const checked =
    portalUrl && replayDedupe
      ? await verifyPossessionProof(proof, { method: "POST", url: new URL(route, portalUrl).href }, replayDedupe)
      : { rejected: "this instance has no public URL or replay store to check it against" };
  if ("key" in checked) return hashId(["desktop-installation", checked.key], 24);
  console.warn(`[desktop] installation proof for ${route} rejected:`, checked.rejected);
  return undefined;
}

export async function desktopInstallationOfTurn(
  deps: Parameters<typeof desktopInstallationIdOf>[1] & { uiState?: UiStateStore | undefined },
  principalId: string,
  proof: unknown,
  name: string | undefined,
): Promise<string | undefined> {
  const id = await desktopInstallationIdOf(proof, deps, "/api/turn");
  if (id && deps.uiState) await recordDesktopInstallation(deps.uiState, principalId, id, name);
  return id;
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
  deps: RelayDeps & { publicWebUrl?: string | undefined },
  turn: ClientAddress & {
    runId?: string;
    clientId?: string;
    typedOn?: TurnRequest["typedOn"];
  },
): DesktopCall | undefined {
  const { bus, uiState, signals } = deps;
  const { runId, clientId, typedOn, ...to } = turn;
  const installationId = typedOn?.desktopApp ? typedOn.installationId : undefined;
  if (!runId) return undefined;
  const desktopCall: DesktopCall = async (args, timeoutMs, signal) => {
    const { list, machine, ...rest } = (args ?? {}) as { list?: unknown; machine?: unknown; code?: unknown };
    if (list !== true && typeof rest.code !== "string") return { content: DESKTOP_CODE_REQUIRED_TEXT, isError: true };
    const callId = randomUUID();
    const named = typeof machine === "string" && machine ? machine : undefined;
    const target = named ?? installationId;
    const unproven = typedOn?.desktopApp === true && !target ? typedOn.window : undefined;
    const pin = {
      ...(clientId && !named ? { clientId } : {}),
      ...(target ? { machine: target } : {}),
      ...(unproven ? { unproven } : {}),
    };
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
      return machines.length ? { content: JSON.stringify({ machines }) } : noDesktop(deps.publicWebUrl);
    }
    const claimed = last === undefined ? undefined : Boolean(last?.claimedBy);
    if (outcome === "cancelled" && claimed !== false) signalClient(bus, to, { kind: "desktop", callId, stop: true });
    if (outcome === "timeout" && claimed === false)
      return target || unproven ? { content: NO_MAC_ANSWER_TEXT, isError: true } : noDesktop(deps.publicWebUrl);
    return outcome;
  };
  desktopCall.installation = async (machine) => {
    const known = knownMacs(await uiState.get(knownMacsKey(to.actorId)));
    const only = !machine && typedOn?.desktopApp === false && known.length === 1 ? known[0] : undefined;
    if (only) return { ...only, implied: true };
    const id = machine || installationId;
    return known.find((m) => m.id === id);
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
  let refused: string | undefined;
  const row = await uiState.update(idOf(principalId, callId), (current) => {
    won = false;
    refused = undefined;
    const call = pendingOf(current);
    if (!call || call.claimedBy || (call.clientId && call.clientId !== clientId)) return current;
    if (call.machine && call.machine !== id) refused = `it is for machine ${call.machine}`;
    else if (call.unproven && installation && call.unproven !== clientId)
      refused = "it was typed in another window, which proved no key";
    if (refused) return current;
    won = true;
    if (call.list) {
      const machines = (call.machines ?? []).filter((m) => m.id !== id);
      return { ...current, value: { ...call, machines: [...machines, { id, name: name ?? UNNAMED_MAC }] } };
    }
    return { ...current, value: { ...call, claimedBy: clientId } };
  });
  const call = pendingOf(row);
  if (refused)
    console.info(
      `[desktop] claim on call ${callId} by ${installation ? `Mac ${installation}` : "an app with no key"} refused: ${refused}`,
    );
  if (call && installation) await recordDesktopInstallation(uiState, principalId, installation, name);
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
