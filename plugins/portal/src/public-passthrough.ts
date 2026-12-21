import { INBOX_PUSH, WEBHOOK_PUSH, LOOP_PUSH, SLACK_PUSH, SLACK_APP_PUSH } from "../../chassis/src/push-routes.ts";
import { findRoute } from "../../chassis/src/router.ts";
import { FORWARD_OAUTH_HEADERS, FORWARD_WEBHOOK_HEADERS } from "./proxy.ts";

export interface PublicPassthroughMatch {
  readonly headers: readonly string[];
  readonly forwardSearch: boolean;
}

const AUTHENTICATED_HEADERS = ["authorization", "content-type"] as const;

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

const pushRoutes = [
  { ...INBOX_PUSH, headers: AUTHENTICATED_HEADERS, forwardSearch: false },
  { ...SLACK_PUSH, headers: SLACK_EVENT_HEADERS, forwardSearch: true },
  { ...SLACK_APP_PUSH, headers: SLACK_EVENT_HEADERS, forwardSearch: true },
  { ...WEBHOOK_PUSH, headers: WEBHOOK_HEADERS, forwardSearch: true },
  { ...LOOP_PUSH, headers: WEBHOOK_HEADERS, forwardSearch: true },
];

export function matchPublicPassthrough(method: string, pathname: string): PublicPassthroughMatch | null {
  if (
    (pathname === "/v1/slack/managed/installation" && (method === "POST" || method === "DELETE")) ||
    (pathname === "/v1/slack/managed/events" && method === "POST")
  ) {
    return { headers: AUTHENTICATED_HEADERS, forwardSearch: false };
  }
  if (pathname === "/v1/surfaces/generic-chat/events" && method === "POST") {
    return { headers: GENERIC_CHAT_HEADERS, forwardSearch: false };
  }
  if ((pathname === "/v1/surfaces/ando/events" || pathname === "/v1/surfaces/teams/activities") && method === "POST") {
    return { headers: BEARER_HOST_HEADERS, forwardSearch: false };
  }
  if (method === "POST" && !pathname.endsWith("/")) return findRoute(pushRoutes, method, pathname)?.route ?? null;
  if (method === "GET" && (pathname === "/v1/spend/export" || pathname === "/v1/apps/export")) {
    return { headers: EXPORT_HEADERS, forwardSearch: true };
  }
  if (method === "GET" && pathname === "/v1/slack/oauth/callback") {
    return { headers: FORWARD_OAUTH_HEADERS, forwardSearch: true };
  }
  return null;
}
