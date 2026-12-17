import { CLIENT_SURFACE_HEADER } from "../../chassis/src/client-surface.ts";
import { swallow } from "../../chassis/src/errors.ts";
import { reportRequestTiming, stopBrowserErrors } from "./browser-errors.ts";
import { webClientSurface } from "./desktop-computer.ts";
import { stopAnalytics } from "./product-analytics.ts";
import { SIGNIN_REQUIRED_EVENT, signinRedirect } from "./signin-return.ts";

const BASE_URL = ((import.meta as unknown as { env?: { BASE_URL?: string } }).env?.BASE_URL ?? "/").replace(/\/$/, "");

export function withBase(path: string): string {
  return `${BASE_URL}${path.startsWith("/") ? path : `/${path}`}`;
}

export const desktopDownloadUrl = (): string => withBase("/api/desktop/download");
export const DESKTOP_REQUIREMENTS = "Requires Apple Silicon and macOS 13 or later.";

export function fileContentUrl(id: string, name?: string): string {
  const base = `/api/files/${encodeURIComponent(id)}/content`;
  return withBase(name ? `${base}/${encodeURIComponent(name)}` : base);
}

export class ApiError extends Error {
  status: number;
  body: unknown;
  constructor(message: string, status: number, body?: unknown) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.body = body;
  }
}

export interface SigninRequired {
  mode?: "portal" | "dev";
}

let onSigninRequired: ((detail: SigninRequired) => void) | null = null;

export function setSigninRequiredHandler(fn: (detail: SigninRequired) => void): void {
  onSigninRequired = fn;
}

function reportSigninRequired(detail: SigninRequired): void {
  onSigninRequired?.(detail);
}

let servedRelease: string | null = null;

export function servedReleaseChanged(): boolean {
  const booted = document.querySelector<HTMLMetaElement>('meta[name="qm-release"]')?.content;
  return Boolean(booted && servedRelease && servedRelease !== booted);
}

export class NetworkError extends TypeError {
  constructor(cause: TypeError) {
    super("Couldn't reach QM. Check your connection and try again.", { cause });
    this.name = "NetworkError";
  }
}

export async function webFetch(
  input: RequestInfo | URL,
  init?: RequestInit & { redirectOnUnauthorized?: boolean },
): Promise<Response> {
  const startMs = Date.now();
  const request = input instanceof Request ? input : null;
  const url = request?.url ?? String(input);
  const method = init?.method ?? request?.method ?? "GET";
  let response: Response;
  try {
    response = await fetch(input, init);
  } catch (error) {
    reportRequestTiming(url, method, startMs, null);
    throw error instanceof TypeError ? new NetworkError(error) : error;
  }
  reportRequestTiming(url, method, startMs, response.status);
  servedRelease = response.headers.get("x-qm-release") ?? servedRelease;
  if (response.status !== 401 || init?.redirectOnUnauthorized === false) return response;
  stopBrowserErrors();
  stopAnalytics();
  let body: unknown;
  try {
    body = await response.clone().json();
  } catch {
    body = null;
  }
  const redirect = signinRedirect((body as { loginUrl?: unknown } | null)?.loginUrl, window.location);
  if (redirect) window.location.assign(redirect);
  else {
    reportSigninRequired((body ?? {}) as SigninRequired);
    window.dispatchEvent(new Event(SIGNIN_REQUIRED_EVENT));
  }
  return response;
}

export async function api<T = unknown>(path: string, init?: RequestInit): Promise<T> {
  const headers = new Headers({ "content-type": "application/json" });
  new Headers(init?.headers).forEach((value, name) => headers.set(name, value));
  headers.set(CLIENT_SURFACE_HEADER, webClientSurface());
  const r = await webFetch(withBase(path), { ...init, headers });
  const text = await r.text();
  let body: unknown = {};
  try {
    body = text ? JSON.parse(text) : {};
  } catch (e) {
    swallow("web-ui: parse api response body", e);
  }
  if (!r.ok) {
    const details = body as { message?: string; reason?: string; error?: string } | null;
    const msg = details?.message ?? details?.reason ?? details?.error ?? `HTTP ${r.status}`;
    throw new ApiError(msg, r.status, body);
  }
  return body as T;
}
