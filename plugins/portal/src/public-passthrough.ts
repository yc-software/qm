import { APP_PUSH, INBOX_PUSH } from "../../chassis/src/inbox-push.ts";
import { FORWARD_OAUTH_HEADERS, FORWARD_WEBHOOK_HEADERS } from "./proxy.ts";

export interface PublicPassthroughMatch {
  readonly headers: readonly string[];
  readonly forwardSearch: boolean;
}

const MANAGED_SLACK_HEADERS = ["authorization", "content-type"] as const;

const GENERIC_CHAT_HEADERS = [
  "content-type",
  "content-length",
  "x-agent-app-request-timestamp",
  "x-agent-app-signature",
] as const;

const BEARER_HOST_HEADERS = ["authorization", "content-type", "content-length"] as const;

const SLACK_EVENT_HEADERS = [
  ...FORWARD_WEBHOOK_HEADERS,
  "content-length",
  "x-slack-retry-num",
  "x-slack-retry-reason",
] as const;

const EXPORT_HEADERS = ["authorization", "accept"] as const;
const WEBHOOK_HEADERS = [...FORWARD_WEBHOOK_HEADERS, "authorization"] as const;

export function matchPublicPassthrough(method: string, pathname: string): PublicPassthroughMatch | null {
  if (pathname === "/mcp" && (method === "POST" || method === "GET"))
    return { headers: [...BEARER_HOST_HEADERS, "accept", "mcp-protocol-version", "origin"], forwardSearch: false };
  for (const route of [INBOX_PUSH, APP_PUSH])
    if (method === route.method && pathname === route.path) return route.passthrough;
  if (
    (pathname === "/v1/slack/managed/installation" && (method === "POST" || method === "DELETE")) ||
    (pathname === "/v1/slack/managed/events" && method === "POST")
  ) {
    return { headers: MANAGED_SLACK_HEADERS, forwardSearch: false };
  }
  if (pathname === "/v1/surfaces/generic-chat/events" && method === "POST") {
    return { headers: GENERIC_CHAT_HEADERS, forwardSearch: false };
  }
  if ((pathname === "/v1/surfaces/ando/events" || pathname === "/v1/surfaces/teams/activities") && method === "POST") {
    return { headers: BEARER_HOST_HEADERS, forwardSearch: false };
  }
  if (method === "POST" && (pathname === "/slack/events" || /^\/slack\/events\/app\/[^/]+$/.test(pathname))) {
    return { headers: SLACK_EVENT_HEADERS, forwardSearch: true };
  }
  if (method === "GET" && (pathname === "/v1/spend/export" || pathname === "/v1/apps/export")) {
    return { headers: EXPORT_HEADERS, forwardSearch: true };
  }
  if (
    method === "POST" &&
    (/^\/v1\/webhooks\/incoming\/[^/]+$/.test(pathname) || /^\/v1\/loop-ingress\/[^/]+$/.test(pathname))
  ) {
    return { headers: WEBHOOK_HEADERS, forwardSearch: true };
  }
  if (method === "POST" && isReleaseNotice(pathname)) return { headers: BEARER_HOST_HEADERS, forwardSearch: false };
  if (method === "GET" && pathname === "/v1/slack/oauth/callback") {
    return { headers: FORWARD_OAUTH_HEADERS, forwardSearch: true };
  }
  return null;
}

function isReleaseNotice(pathname: string): boolean {
  const [empty, v1, sandboxes, id, notice, ...rest] = pathname.split("/");
  return (
    empty === "" && v1 === "v1" && sandboxes === "sandboxes" && !!id && notice === "release-notice" && !rest.length
  );
}
