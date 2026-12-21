import type { IncomingMessage, ServerResponse } from "node:http";
import { CLIENT_SURFACE_HEADER } from "../../chassis/src/client-surface.ts";

const ALLOWED_METHODS = "GET, POST";
const ALLOWED_HEADERS = `content-type, ${CLIENT_SURFACE_HEADER}`;
const EXPOSED_HEADERS = "content-disposition";
const PREFLIGHT_MAX_AGE_S = 600;

const CHAT_API_ROUTES = [
  ["GET", "/me"],
  ["POST", "/api/turn"],
  ["GET", "/api/runs/active"],
  ["GET", "/api/runs/:id"],
  ["GET", "/api/runs/:id/events"],
  ["POST", "/api/runs/:id/signal"],
  ["POST", "/api/runs/:id/withdraw"],
  ["GET", "/api/sessions"],
  ["GET", "/api/sessions/:id"],
  ["GET", "/api/sessions/:id/approvals"],
  ["POST", "/api/approvals/:id"],
  ["POST", "/api/blobs"],
  ["GET", "/api/runtime-config"],
  ["GET", "/api/files/:fileId/content{/:name}?"],
].map(([method, pathname]) => ({ method, pattern: new URLPattern({ pathname }) }));

export function parseAllowedOrigins(raw: string | undefined): { origins: Set<string>; problems: string[] } {
  const origins = new Set<string>();
  const problems: string[] = [];
  for (const entry of (raw ?? "").split(",").map((part) => part.trim())) {
    if (!entry) continue;
    let url: URL;
    try {
      url = new URL(entry);
    } catch {
      problems.push(`PORTAL_API_ALLOWED_ORIGINS entry "${entry}" is not a URL`);
      continue;
    }
    if (url.origin !== entry) {
      problems.push(
        `PORTAL_API_ALLOWED_ORIGINS entry "${entry}" must be a bare origin (scheme, host and optional port, no path or trailing slash), e.g. "${url.origin}"`,
      );
      continue;
    }
    if (url.protocol !== "https:" && url.hostname !== "localhost" && url.hostname !== "127.0.0.1") {
      problems.push(`PORTAL_API_ALLOWED_ORIGINS entry "${entry}" must use https`);
      continue;
    }
    origins.add(url.origin);
  }
  return { origins, problems };
}

export function isChatApiRoute(method: string, pathname: string): boolean {
  return CHAT_API_ROUTES.some((route) => {
    const match = route.method === method && route.pattern.exec({ pathname });
    return !!match && match.pathname.groups.fileId !== "by-name";
  });
}

export function prepareCors(
  req: IncomingMessage,
  res: ServerResponse,
  pathname: string,
  allowed: ReadonlySet<string>,
): string | undefined {
  if (allowed.size === 0) return undefined;
  const method = req.method === "OPTIONS" ? String(req.headers["access-control-request-method"] ?? "") : req.method;
  if (!isChatApiRoute(method ?? "", pathname)) return undefined;
  res.setHeader("vary", "Origin");
  const origin = req.headers.origin;
  if (typeof origin !== "string" || !allowed.has(origin)) return undefined;
  res.setHeader("access-control-allow-origin", origin);
  res.setHeader("access-control-allow-credentials", "true");
  res.setHeader("access-control-expose-headers", EXPOSED_HEADERS);
  return origin;
}

export function answerPreflight(res: ServerResponse): void {
  res.writeHead(204, {
    "access-control-allow-methods": ALLOWED_METHODS,
    "access-control-allow-headers": ALLOWED_HEADERS,
    "access-control-max-age": String(PREFLIGHT_MAX_AGE_S),
    "cache-control": "no-store",
  });
  res.end();
}
