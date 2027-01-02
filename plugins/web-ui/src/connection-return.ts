import type { PickerState } from "./connection-picker";

export interface ConnectionAttempt {
  state: string;
  user: string;
  service: { id: string; name: string };
  accountId: string;
  replaces?: string;
  widget: string;
  expiresAt: number;
  path: string;
  picker: PickerState;
  scrollTop: number;
}
export const ACCOUNT_ID = /^ca_[a-zA-Z0-9_-]+$/;
const key = (user: string) => `qm-connection-return:${user}`;

export function saveConnectionAttempt(attempt: ConnectionAttempt): void {
  sessionStorage.setItem(key(attempt.user), JSON.stringify(attempt));
}

function storedAttempt(user: string): ConnectionAttempt | null {
  try {
    return JSON.parse(sessionStorage.getItem(key(user)) ?? "null") as ConnectionAttempt | null;
  } catch {
    return null;
  }
}

export function readConnectionAttempt(user: string, state: string, path: string): ConnectionAttempt | null {
  const attempt = storedAttempt(user);
  return attempt?.user === user && attempt.state === state && attempt.path === path && attempt.expiresAt > Date.now()
    ? attempt
    : null;
}

export function clearConnectionAttempt(user: string): void {
  try {
    sessionStorage.removeItem(key(user));
  } catch {
    return;
  }
}

let initialReturnUrl: URL | null = null;
let capturedReturn: {
  user: string;
  widget: string;
  url: URL;
  attempt: ConnectionAttempt | null;
  verified: boolean;
} | null = null;
export function captureConnectionReturn(url: string): void {
  initialReturnUrl = new URL(url);
  capturedReturn = null;
}
export function isConnectionReturn(): boolean {
  return initialReturnUrl?.searchParams.has("composioReturn") === true;
}
export function takeConnectionReturn(
  user: string,
  widget: string,
): { url: URL; attempt: ConnectionAttempt | null; verified: boolean } | null {
  if (!isConnectionReturn()) return null;
  if (capturedReturn) return capturedReturn.user === user && capturedReturn.widget === widget ? capturedReturn : null;
  if ((storedAttempt(user)?.widget ?? "welcome") !== widget) return null;
  const url = new URL(initialReturnUrl!.href);
  capturedReturn = {
    user,
    widget,
    verified: false,
    url,
    attempt: readConnectionAttempt(user, url.searchParams.get("composioReturn")!, url.pathname),
  };
  return capturedReturn;
}

export function completeConnectionReturn(user: string, state: string): void {
  if (capturedReturn?.user === user && capturedReturn.attempt?.state === state) capturedReturn.verified = true;
}
