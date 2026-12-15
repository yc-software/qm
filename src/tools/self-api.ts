import type { RequestListener } from "node:http";
import { inject } from "light-my-request";
import { errMessage } from "../util/errors.ts";
import { approvedReplays, CAPABILITY_HEADER } from "../api/contract.ts";
import { trimTrailingSlashes } from "../util/text.ts";

export interface SelfApiResponse {
  status: number;
  body: unknown;
  requestId?: string;
}

export type SelfApiCall = (
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE",
  path: string,
  body?: unknown,
  signal?: AbortSignal,
  approvedRequestId?: string,
) => Promise<SelfApiResponse>;

export interface InProcessApi {
  listener?: RequestListener;
}

export function createSelfApiCall(baseUrl: string, capability: string, inProcess?: InProcessApi): SelfApiCall {
  baseUrl = trimTrailingSlashes(baseUrl);
  return async (method, path, body, signal, approvedRequestId) => {
    const [pathname = ""] = path.split("?");
    if (pathname.split("/").some((segment) => segment === "." || segment === "..")) {
      throw new Error(`Invalid API path: ${path}`);
    }
    const headers = { [CAPABILITY_HEADER]: capability, "content-type": "application/json" };
    const payload = body !== undefined ? JSON.stringify(body) : undefined;
    let response: Response;
    if (approvedRequestId) {
      const listener = inProcess?.listener;
      if (!listener) throw new Error("approved requests run only inside core, where the API is served");
      const injected = await inject(
        (req, res) => {
          approvedReplays.set(req, approvedRequestId);
          listener(req, res);
        },
        { method, url: path, headers, ...(payload !== undefined ? { payload } : {}), ...(signal ? { signal } : {}) },
      );
      response = new Response(injected.rawPayload.length ? injected.rawPayload : null, {
        status: injected.statusCode,
        headers: Object.entries(injected.headers).flatMap(([k, v]) => (v === undefined ? [] : [[k, String(v)]])),
      });
    } else {
      response = await fetch(`${baseUrl}${path}`, {
        method,
        headers,
        ...(payload !== undefined ? { body: payload } : {}),
        redirect: "error",
        signal,
      });
    }
    const requestId = response.headers.get("x-request-id") ?? response.headers.get("request-id") ?? undefined;
    const result = { status: response.status, ...(requestId ? { requestId } : {}) };
    let raw: string;
    try {
      raw = await response.text();
    } catch (error) {
      throw new Error(`HTTP ${response.status}${requestId ? ` request ${requestId}` : ""}: ${errMessage(error)}`, {
        cause: error,
      });
    }
    try {
      return { ...result, body: JSON.parse(raw) as unknown };
    } catch {
      return { ...result, body: raw };
    }
  };
}
