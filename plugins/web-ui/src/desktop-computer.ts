import { errMessage } from "../../chassis/src/errors.ts";
import { reportHandledError } from "./browser-errors.ts";

type Result = {
  content: string;
  isError?: boolean;
  images?: Array<{ data: string; mimeType: "image/png" | "image/jpeg" }>;
};
export type Desk = {
  call(args: unknown, clientId: string, deadline: number): Promise<Result>;
  stop?(clientId: string): Promise<unknown>;
  name?(): Promise<string>;
  installation?(): Promise<string>;
};
type Claim = { runId: string; args: unknown; deadline: number };
type Post = (path: string, body: unknown) => Promise<unknown>;

const windowId = crypto.randomUUID();
const running = new Map<string, string>();
const claiming = new Set<string>();
const stopped = new Set<string>();
const unlessGone = (error: unknown) => {
  if ((error as { status?: number }).status === 404) return null;
  throw error;
};

function desktop(): Desk | undefined {
  return (globalThis as { window?: { qmDesktop?: { computer?: Desk; platform?: string } } }).window?.qmDesktop
    ?.platform === "darwin"
    ? (globalThis as { window?: { qmDesktop?: { computer?: Desk } } }).window?.qmDesktop?.computer
    : undefined;
}

export function inDesktopApp(): boolean {
  return Boolean((globalThis as { window?: { qmDesktop?: unknown } }).window?.qmDesktop);
}

export function webClientSurface(): "desktop" | "browser" {
  return inDesktopApp() ? "desktop" : "browser";
}

export function desktopTurnId(): string | undefined {
  return desktop() ? windowId : undefined;
}

let machineName: string | undefined;
let installationKey: string | undefined;
let asking: Promise<void> | undefined;

export function primeDesktop(desk = desktop()): Promise<void> {
  const missingName = !machineName && desk?.name;
  const missingInstallation = !installationKey && desk?.installation;
  if (!desk || !(missingName || missingInstallation)) return Promise.resolve();
  const report = (error: unknown) => reportHandledError("desktop-computer", error);
  asking ??= Promise.all([
    missingName &&
      desk.name?.().then((name) => {
        machineName = name || undefined;
      }, report),
    missingInstallation &&
      desk.installation?.().then((id) => {
        installationKey = id || undefined;
      }, report),
  ])
    .then(() => undefined)
    .finally(() => {
      asking = undefined;
    });
  return asking;
}

export function desktopTurnName(desk = desktop()): string | undefined {
  if (!machineName) void primeDesktop(desk);
  return machineName;
}

export function desktopTurnInstallationKey(desk = desktop()): string | undefined {
  if (!installationKey) void primeDesktop(desk);
  return desk ? installationKey : undefined;
}

const installationField = () => (installationKey ? { desktopInstallationKey: installationKey } : {});

void primeDesktop();

export async function answerDesktopCall(callId: string, post: Post, desk = desktop()): Promise<void> {
  if (!desk || claiming.has(callId) || running.has(callId)) return;
  const path = `/api/desktop/calls/${encodeURIComponent(callId)}`;
  claiming.add(callId);
  await primeDesktop(desk);
  const claim = (await post(`${path}/claim`, { desktopClientId: windowId, ...installationField() })
    .catch(unlessGone)
    .finally(() => claiming.delete(callId))) as Claim | null;
  const stop = stopped.delete(callId);
  if (!claim) return;
  if (stop) {
    await post(`${path}/result`, {
      desktopClientId: windowId,
      result: { content: "The turn was stopped before the call started, so nothing ran on the Mac.", isError: true },
    }).catch(unlessGone);
    return;
  }
  running.set(callId, claim.runId);
  const result = await desk
    .call(claim.args, claim.runId, claim.deadline)
    .catch((error: unknown): Result => ({ content: errMessage(error), isError: true }))
    .finally(() => running.delete(callId));
  await post(`${path}/result`, { desktopClientId: windowId, result }).catch(async (error: unknown) => {
    reportHandledError("desktop-computer", error);
    await post(`${path}/result`, {
      desktopClientId: windowId,
      result: {
        content: `The desktop app ran the call but couldn't send its result: ${errMessage(error)}`,
        isError: true,
      },
    });
  });
}

export function stopDesktopCall(callId: string, desk = desktop()): void {
  const runId = running.get(callId);
  if (runId) void desk?.stop?.(runId);
  else if (claiming.has(callId)) stopped.add(callId);
}

export async function reportDesktopMachine(callId: string, post: Post, desk = desktop()): Promise<void> {
  if (!desk) return;
  await primeDesktop(desk);
  await post(`/api/desktop/calls/${encodeURIComponent(callId)}/claim`, {
    desktopClientId: windowId,
    ...installationField(),
    ...(machineName ? { name: machineName } : {}),
  }).catch(unlessGone);
}

export function handleDesktopSignal(ui: { callId?: string; stop?: boolean; list?: boolean }, post: Post): void {
  if (!ui.callId) return;
  if (ui.stop) return stopDesktopCall(ui.callId);
  if (ui.list)
    return void reportDesktopMachine(ui.callId, post).catch((error: unknown) =>
      reportHandledError("desktop-computer", error),
    );
  void answerDesktopCall(ui.callId, post).catch((error: unknown) => reportHandledError("desktop-computer", error));
}
