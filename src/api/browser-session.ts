import type { IncomingMessage } from "node:http";
import { deriveKey, impersonationFor, openSession, readCookie } from "../../plugins/portal/src/session.ts";
import { originOf, sameOriginRequest } from "../../plugins/chassis/src/http.ts";
import { openPersonalToken } from "../auth/personal-token.ts";
import { personalTokenOf } from "../../plugins/chassis/src/personal-token.ts";
import type { PortalIdentity } from "../auth/portal-identity.ts";
import { isStrongSigningSecret, MIN_SIGNING_SECRET_LENGTH } from "../auth/source-auth.ts";
import { orgId } from "../config.ts";
import { canonicalPerson, samePerson } from "../directory/person.ts";
import { reportFailure } from "../util/errors.ts";
import { bootTenant } from "../tenants/boot.ts";
import { labelOfAppHost } from "../tenants/app-handle.ts";
import type { ServerDeps } from "./deps.ts";
import { apiRoutes } from "./routes/index.ts";
import { compilePath, findRoute, type Route } from "./routes/route.ts";
import { activePrincipal } from "./routes/shared.ts";
import type { Tenant } from "../tenants/context.ts";

export const API_ALIASES: ReadonlyMap<string, string> = new Map([
  ["GET /api/personal-tokens", "/v1/personal-tokens"],
  ["POST /api/personal-tokens", "/v1/personal-tokens"],
  ["DELETE /api/personal-tokens/:id", "/v1/personal-tokens/:id"],
  ["GET /api/sessions", "/v1/sessions"],
  ["GET /api/sessions/row", "/v1/sessions/row"],
  ["GET /api/sessions/tails", "/v1/sessions/tails"],
  ["GET /api/sessions/:id/children", "/v1/sessions/:id/children"],
  ["GET /api/sessions/:id/side-chats", "/v1/sessions/:id/side-chats"],
  ["GET /api/sessions/:id/approvals", "/v1/sessions/:id/approvals"],
  ["GET /api/sessions/:id/background", "/v1/sessions/:id/background"],
  ["GET /api/sessions/:id/background/:pid/output", "/v1/sessions/:id/background/:pid/output"],
  ["GET /api/sessions/:id/items/:seq", "/v1/sessions/:id/items/:seq"],
  ["GET /api/sessions/:id/participants", "/v1/sessions/:id/participants"],
  ["POST /api/sessions/:id/participants", "/v1/sessions/:id/participants"],
  ["DELETE /api/sessions/:id/participants/:memberId", "/v1/sessions/:id/participants/:memberId"],
  ["GET /api/sessions/:id", "/v1/sessions/:id"],
  ["GET /api/search", "/v1/sessions/search"],
  ["GET /api/resources/search", "/v1/resources/search"],
  ["GET /api/contexts", "/v1/contexts"],
  ["GET /api/scope-resources", "/v1/scope-resources"],
  ["GET /api/scope-pins", "/v1/scope-pins"],
  ["PUT /api/scope-pins/:id", "/v1/scope-pins/:id"],
  ["DELETE /api/scope-pins/:id", "/v1/scope-pins/:id"],
  ["GET /api/personas", "/v1/personas"],
  ["GET /api/personas/:id", "/v1/personas/:id"],
  ["GET /api/personas/:id/versions", "/v1/personas/:id/versions"],
  ["GET /api/personas/:id/slack", "/v1/personas/:id/slack"],
  ["GET /api/skills", "/v1/skills"],
  ["GET /api/skills/:id", "/v1/skills/:id"],
  ["GET /api/memory", "/v1/memory"],
  ["GET /api/spend", "/v1/spend"],
  ["GET /api/files", "/v1/files"],
  ["GET /api/files/:id", "/v1/files/:id"],
  ["GET /api/webhooks", "/v1/webhooks"],
  ["GET /api/webhooks/:id/events", "/v1/webhooks/:id/events"],
  ["GET /api/user-model-auth/status", "/v1/user-model-auth/status"],
  ["GET /api/connectors", "/v1/connectors/oauth/status"],
  ["GET /api/directory/channels", "/v1/directory/channels"],
  ["GET /api/directory/teams", "/v1/directory/teams"],
  ["GET /api/ui-state", "/v1/ui-state"],
  ["GET /api/custom-emoji", "/v1/custom-emoji"],
  ["GET /api/crons/:id/runs", "/v1/crons/:id/runs"],
  ["GET /api/runs/active", "/v1/runs"],
  ["GET /api/runs/:id/events", "/v1/runs/:id/events"],
  ["GET /api/runs/:id", "/v1/runs/:id"],
  ["POST /api/user-model-auth/account", "/v1/user-model-auth/account"],
  ["POST /api/user-model-auth/api-key", "/v1/user-model-auth/api-key"],
  ["POST /api/user-model-auth/disconnect", "/v1/user-model-auth/disconnect"],
  ["POST /api/user-model-auth/chatgpt/start", "/v1/user-model-auth/chatgpt/start"],
  ["POST /api/user-model-auth/chatgpt/poll", "/v1/user-model-auth/chatgpt/poll"],
  ["POST /api/user-model-auth/claude/start", "/v1/user-model-auth/claude/start"],
  ["POST /api/user-model-auth/claude/complete", "/v1/user-model-auth/claude/complete"],
  ["POST /api/composio/slack/reply-status", "/v1/composio/slack/reply-status"],
  ["POST /api/composio/slack/reply", "/v1/composio/slack/reply"],
  ["POST /api/composio/slack/complete", "/v1/composio/slack/complete"],
  ["POST /api/composio/disconnect", "/v1/composio/disconnect"],
  ["POST /api/personas", "/v1/personas"],
  ["POST /api/personas/suggest", "/v1/personas/suggest"],
  ["PATCH /api/personas/:id", "/v1/personas/:id"],
  ["DELETE /api/personas/:id", "/v1/personas/:id"],
  ["PUT /api/personas/:id/access", "/v1/personas/:id/access"],
  ["POST /api/personas/:id/versions/:version/restore", "/v1/personas/:id/versions/:version/restore"],
  ["POST /api/sessions", "/v1/sessions"],
  ["POST /api/sessions/:id", "/v1/sessions/:id"],
  ["PUT /api/sessions/:id/persona", "/v1/sessions/:id/persona"],
  ["POST /api/sessions/:id/share", "/v1/sessions/:id/share"],
  ["POST /api/sessions/:id/title", "/v1/sessions/:id/title"],
  ["POST /api/sessions/:id/next-prompt", "/v1/sessions/:id/next-prompt"],
  ["POST /api/sessions/:id/detach", "/v1/sessions/:id/detach"],
  ["POST /api/sessions/:id/clear", "/v1/sessions/:id/clear"],
  ["POST /api/sessions/:id/goal/cancel", "/v1/sessions/:id/goal/cancel"],
  ["POST /api/sessions/:id/goal/resume", "/v1/sessions/:id/goal/resume"],
  ["POST /api/sessions/:id/expand", "/v1/sessions/:id/expand"],
  ["POST /api/sessions/:id/fork", "/v1/sessions/:id/fork"],
  ["PUT /api/ui-state", "/v1/ui-state"],
  ["POST /api/skills", "/v1/skills"],
  ["PUT /api/skills/:id", "/v1/skills/:id"],
  ["DELETE /api/skills/:id", "/v1/skills/:id"],
  ["POST /api/skills/:id/restore", "/v1/skills/:id/restore"],
  ["PATCH /api/memory", "/v1/memory"],
  ["DELETE /api/memory", "/v1/memory"],
  ["POST /api/connectors/revoke", "/v1/connectors/oauth/revoke"],
  ["POST /api/keychain/approvals/:id", "/v1/keychain/approvals/:id"],
  ["PATCH /api/runs/:id/input", "/v1/runs/:id/input"],
  ["POST /api/crons/:id/disable", "/v1/crons/:id/disable"],
  ["POST /api/crons/:id/run", "/v1/crons/:id/run"],
  ["POST /api/crons/:id/enable", "/v1/crons/:id/enable"],
  ["PATCH /api/crons/:id", "/v1/crons/:id"],
  ["DELETE /api/crons/:id", "/v1/crons/:id"],
  ["GET /api/sessions/:id/swarm", "/v1/sessions/:id/swarm"],
  ["POST /api/sessions/:id/swarm", "/v1/sessions/:id/swarm"],
  ["GET /api/runtime-config", "/v1/runtime-config"],
  ["PUT /api/runtime-config", "/v1/runtime-config"],
  ["GET /api/channel-header-pin", "/v1/channel-header-pin"],
  ["PUT /api/channel-header-pin", "/v1/channel-header-pin"],
  ["POST /api/personas/:id/credentials", "/v1/personas/:id/credentials"],
  ["DELETE /api/personas/:id/credentials/:grantId", "/v1/personas/:id/credentials/:grantId"],
  ["POST /api/personas/:id/slack/create", "/v1/personas/:id/slack/create"],
  ["PUT /api/personas/:id/slack", "/v1/personas/:id/slack"],
  ["DELETE /api/personas/:id/slack", "/v1/personas/:id/slack"],
  ["GET /api/files/by-name/content", "/v1/files/by-name/content"],
  ["GET /api/files/:id/content", "/v1/files/:id/content"],
  ["GET /api/files/:id/content/:name", "/v1/files/:id/content"],
  ["GET /api/playgrounds/:id", "/v1/playgrounds/:id"],
  ["POST /api/turn", "/v1/web/turn"],
  ["DELETE /api/ephemeral", "/v1/web/ephemeral"],
  ["POST /api/approvals/:requestId", "/v1/web/approvals/:requestId"],
  ["GET /api/approval-grants", "/v1/web/approval-grants"],
  ["DELETE /api/approval-grants/:id", "/v1/web/approval-grants/:id"],
  ["POST /api/runs/:id/signal", "/v1/web/runs/:id/signal"],
  ["POST /api/desktop/calls/:callId/claim", "/v1/web/desktop/calls/:callId/claim"],
  ["POST /api/desktop/calls/:callId/result", "/v1/web/desktop/calls/:callId/result"],
  ["GET /api/desktop/download", "/v1/web/desktop/download"],
  ["GET /api/deliveries/events", "/v1/web/events"],
  ["GET /me", "/v1/web/me"],
  ["PUT /api/push/device", "/v1/web/push/device"],
  ["DELETE /api/push/device", "/v1/web/push/device"],
  ["POST /api/push/active", "/v1/web/push/active"],
  ["POST /api/runs/:id/withdraw", "/v1/runs/:id/withdraw"],
  ["GET /api/composio/callback", "/v1/composio/callback"],
  ["GET /api/dictation", "/v1/web/dictation"],
  ["POST /api/dictation", "/v1/web/dictation"],
  ["GET /api/full-autonomy", "/v1/web/full-autonomy"],
  ["PUT /api/full-autonomy", "/v1/web/full-autonomy"],
  ["GET /api/voice", "/v1/web/voice"],
  ["PUT /api/voice", "/v1/web/voice"],
  ["POST /api/voice/sessions", "/v1/web/voice/sessions"],
  ["POST /api/voice/control", "/v1/web/voice/control"],
  ["GET /api/meetings", "/v1/web/meetings"],
  ["POST /api/meetings", "/v1/web/meetings"],
  ["GET /api/meeting-calendar", "/v1/web/meeting-calendar"],
  ["GET /api/meeting-agenda", "/v1/web/meeting-agenda"],
  ["GET /api/shared-meetings", "/v1/web/shared-meetings"],
  ["POST /api/meetings/:id/speech", "/v1/web/meetings/:id/speech"],
  ["POST /api/meetings/:id/stop", "/v1/web/meetings/:id/stop"],
  ["POST /api/meetings/:id/alive", "/v1/web/meetings/:id/alive"],
  ["GET /api/meetings/:id", "/v1/web/meetings/:id"],
  ["PUT /api/meetings/:id/notes", "/v1/web/meetings/:id/notes"],
  ["GET /api/ui-canvas/:sessionId", "/v1/ui/canvases/:sessionId"],
  ["GET /api/ui-canvas/:sessionId/script.js", "/v1/ui/canvases/:sessionId/script.js"],
  ["POST /api/ui-canvas/observe/:callId", "/v1/ui/observe/:callId/result"],
  ["POST /api/ui-canvas/:sessionId", "/v1/ui/canvases/:sessionId"],
  ["GET /api/admin/connector-catalog", "/v1/connectors/catalog"],
  ["GET /api/crons", "/v1/crons"],
  ["GET /api/composio/slack", "/v1/composio/slack"],
  ["POST /api/composio/slack/authorize", "/v1/composio/slack/authorize"],
  ["GET /api/composio/toolkits", "/v1/composio/toolkits"],
  ["GET /api/composio/connections", "/v1/composio/connections"],
  ["POST /api/composio/authorize", "/v1/composio/authorize"],
  ["GET /api/contexts/:scope/ambient-policy", "/v1/contexts/:scope/ambient-policy"],
  ["PUT /api/contexts/:scope/ambient-policy", "/v1/contexts/:scope/ambient-policy"],
  ["GET /api/directory/resolve", "/v1/directory/resolve"],
  ["GET /api/directory/suggested", "/v1/directory/suggested"],
  ["GET /api/scope-labels", "/v1/scope-labels"],
  ["POST /api/suggested-activities", "/v1/suggested-activities"],
  ["POST /api/suggested-activities/dismiss", "/v1/suggested-activities/dismiss"],
  ["POST /api/connectors/:provider/start", "/v1/connectors/oauth/:provider/start"],
  ["GET /api/app-return", "/v1/app-return"],
  ["GET /api/keychain/overview", "/v1/keychain/overview"],
  ["POST /api/keychain/grants/:id/revoke", "/v1/keychain/grants/:id/revoke"],
  ["POST /api/keychain/drops", "/v1/keychain/drops"],
  ["DELETE /api/keychain/credentials/:id", "/v1/keychain/credentials/:id"],
  ["GET /api/apps", "/v1/apps"],
  ["GET /api/apps/:id", "/v1/apps/:id"],
  ["GET /api/apps/:id/thumbnail", "/v1/apps/:id/thumbnail"],
  ["GET /api/shares/:type/:id", "/v1/shares/:type/:id"],
  ["POST /api/shares/:type/:id", "/v1/shares/:type/:id"],
  ["POST /api/apps/:id/display-name", "/v1/apps/:id/display-name"],
  ["POST /api/apps/:id/icon", "/v1/apps/:id/icon"],
  ["POST /api/apps/:id/name", "/v1/apps/:id/name"],
  ["POST /api/apps/:id/embed-ancestors", "/v1/apps/:id/embed-ancestors"],
  ["POST /api/apps/:id/archive", "/v1/apps/:id/archive"],
  ["POST /api/apps/:id/restore", "/v1/apps/:id/restore"],
  ["POST /api/seeded-apps/:seed", "/v1/seeded-apps/:seed"],
  ["GET /api/app-pins", "/v1/app-pins"],
  ["PUT /api/app-pins", "/v1/app-pins"],
  ["PUT /api/app-pins/:id", "/v1/app-pins/:id"],
  ["DELETE /api/app-pins/:id", "/v1/app-pins/:id"],
  ["GET /api/todos", "/v1/todos"],
  ["POST /api/todos/:id", "/v1/todos/:id"],
  ["POST /api/webhooks", "/v1/webhooks"],
  ["POST /api/webhooks/:id/update", "/v1/webhooks/:id/update"],
  ["POST /api/webhooks/:id/disable", "/v1/webhooks/:id/disable"],
  ["POST /api/webhooks/:id/enable", "/v1/webhooks/:id/enable"],
  ["POST /api/blobs", "/v1/web/blobs"],
  ["POST /api/files/upload", "/v1/files/upload"],
  ["PUT /api/files/:id/content", "/v1/files/:id/content"],
  ["GET /api/inbox", "/v1/inbox"],
  ["POST /api/inbox/selection", "/v1/inbox/selection"],
  ["POST /api/inbox/sent-chat", "/v1/loops/inbox/sent-chat"],
  ["POST /api/inbox/sync-cron", "/v1/loops/inbox/sync-cron"],
  ["GET /api/inbox/sent", "/v1/connectors/gmail/sent"],
  ["GET /api/inbox/sent/:messageId", "/v1/connectors/gmail/sent/:messageId"],
  ["GET /api/loops", "/v1/loops"],
  ["POST /api/loops", "/v1/loops"],
  ["GET /api/loops/:id", "/v1/loops/:id"],
  ["PATCH /api/loops/:id", "/v1/loops/:id"],
  ["DELETE /api/loops/:id", "/v1/loops/:id"],
  ["GET /api/loops/:id/ingestion", "/v1/loops/:id/ingestion"],
  ["POST /api/loops/:id/ingestion", "/v1/loops/:id/ingestion"],
  ["PATCH /api/loops/:id/ingestion/:sourceId", "/v1/loops/:id/ingestion/:sourceId"],
  ["POST /api/loops/:id/fire", "/v1/loops/:id/fire"],
  ["POST /api/loops/:id/triage/preview", "/v1/loops/:id/triage/preview"],
  ["POST /api/loops/:id/outputs/:outputId/decide", "/v1/loops/:id/outputs/:outputId/decide"],
  ["POST /api/loops/:id/grants", "/v1/loops/:id/grants"],
  ["POST /api/loops/:id/autopilot", "/v1/loops/:id/autopilot"],
  ["GET /api/loops/:id/items", "/v1/loops/:id/items"],
  ["GET /api/loops/:id/items/:itemId", "/v1/loops/:id/items/:itemId"],
  ["GET /api/loops/:id/items/:itemId/image", "/v1/loops/:id/items/:itemId/image"],
  ["POST /api/loops/:id/items/:itemId/action", "/v1/loops/:id/items/:itemId/action"],
  ["POST /api/loops/:id/items/:itemId/followup", "/v1/loops/:id/items/:itemId/followup"],
  ["GET /share/internal/:token", "/v1/web/shares/internal/:token"],
  ["GET /share/external/:token", "/v1/web/shares/external/:token"],
  ["GET /share/internal/:token/files/:fileId", "/v1/shared-sessions/:token/files/:fileId"],
  ["GET /share/external/:token/files/:fileId", "/v1/public-shares/:token/files/:fileId"],
  ...apiRoutes.flatMap((route): Array<[string, string]> =>
    "path" in route && route.browser && route.path.startsWith("/v1/admin/")
      ? [[`${route.method} /api/admin/${route.path.slice("/v1/admin/".length)}`, route.path]]
      : [],
  ),
]);

const aliasMatchers = [...API_ALIASES].map(([key, target]) => {
  const [method, path] = key.split(" ", 2) as [string, string];
  return { method, path: compilePath(path), target: target.split("/") };
});

export function apiAlias(method: string, pathname: string, signedInOnly = false): string | null {
  for (const alias of aliasMatchers) {
    const params: Record<string, string> = {};
    if (alias.method !== method || !alias.path.test(pathname, params)) continue;
    const target = alias.target
      .map((seg) => (seg.startsWith(":") ? encodeURIComponent(params[seg.slice(1)]!) : seg))
      .join("/");
    const route = findRoute(apiRoutes, method, target)?.route;
    return route?.browser || (route?.auth === "public" && !signedInOnly) ? target : null;
  }
  return null;
}

export function appHostRequest(
  req: IncomingMessage,
  deps: Pick<ServerDeps, "deployAppsDomain" | "deployGateSecret">,
): boolean {
  if (req.headers["x-qm-app-host"] === "1") return true;
  return !!deps.deployGateSecret && labelOfAppHost(req.headers.host, deps.deployAppsDomain) !== undefined;
}

function portalSessionCookie(cookies: string | undefined, secret: string, maxAgeSeconds: number, now: number) {
  return openSession(
    readCookie(cookies, "portal_session"),
    deriveKey(secret, "portal.session.v1"),
    now,
    orgId(),
    maxAgeSeconds,
  );
}

export function sessionCookieTenant(req: IncomingMessage, secret: string, maxAgeSeconds: number): string | undefined {
  return portalSessionCookie(req.headers.cookie, secret, maxAgeSeconds, Date.now())?.t;
}

export function browserSessionTenant(req: IncomingMessage, deps: BrowserLaneDeps): string | undefined {
  if (misconfiguration(deps)) return undefined;
  if (personalTokenOf(req.headers.authorization) !== null)
    return openPersonalToken(req.headers.authorization, deps.portalSession!.secret)?.tenant;
  return sessionCookieTenant(req, deps.portalSession!.secret, deps.portalSession!.maxAgeSeconds);
}

const RELAY_IDENTITY_HEADERS = ["x-admin-actor", "x-as-principal"];

interface BrowserRefusal {
  status: 401 | 403 | 503;
  error: string;
  message: string;
}

type BrowserLaneDeps = Pick<ServerDeps, "portalSession" | "signingSecret" | "portalUrl">;

function misconfiguration(deps: BrowserLaneDeps): string | null {
  const secret = deps.portalSession?.secret;
  if (!secret?.trim()) return "PORTAL_SESSION_SECRET is not set";
  if (!isStrongSigningSecret(secret))
    return `PORTAL_SESSION_SECRET is shorter than ${MIN_SIGNING_SECRET_LENGTH} characters`;
  if (secret.trim() === deps.signingSecret) return "PORTAL_SESSION_SECRET must differ from CORE_SIGNING_SECRET";
  if (!originOf(deps.portalUrl ?? ""))
    return `PUBLIC_WEB_URL is not an absolute URL (got ${JSON.stringify(deps.portalUrl ?? "")})`;
  if (!Number.isFinite(deps.portalSession?.maxAgeSeconds))
    return "PORTAL_SESSION_TTL_S / PORTAL_SESSION_MAX_TTL_S are not finite numbers";
  return null;
}

async function isAdmin(deps: ServerDeps, tenant: Tenant | undefined, principalId: string): Promise<boolean> {
  if (!deps.admin || !(await activePrincipal(deps, principalId))) return false;
  if (!tenant) throw new Error("No tenant is bound to this request");
  const status = await deps.admin.adminStatusOf(tenant, { id: principalId, type: "internal" });
  return status.isAdmin && status.role !== "owner";
}

export async function browserIdentity(
  req: IncomingMessage,
  method: string,
  deps: ServerDeps,
  route: Pick<Route, "browser" | "personalToken"> | undefined,
  tenant: Tenant | undefined,
): Promise<PortalIdentity | BrowserRefusal> {
  const now = Date.now();
  const problem = misconfiguration(deps);
  if (problem) {
    reportFailure("browser_session.misconfigured", new Error(problem));
    return { status: 503, error: "unavailable", message: "browser sign-in is not configured on this server" };
  }
  const { secret, maxAgeSeconds, apiOrigins } = deps.portalSession!;
  for (const header of RELAY_IDENTITY_HEADERS) delete req.headers[header];
  if (personalTokenOf(req.headers.authorization) !== null) {
    const opened = openPersonalToken(req.headers.authorization, secret);
    const owner =
      opened && tenant?.id === opened.tenant ? await deps.personalTokens?.identity(tenant, opened.id) : undefined;
    if (!owner) return { status: 401, error: "unauthorized", message: "invalid, expired or revoked personal token" };
    if (!route?.personalToken)
      return {
        status: 403,
        error: "sign_in_required",
        message: "A personal token can't do this. Sign in to QM instead.",
      };
    if (method !== "GET" && (await deps.admin?.adminStatusOf(tenant!, { id: owner.p, type: "internal" }))?.isAdmin)
      return {
        status: 403,
        error: "read_only_token",
        message: "An admin's personal token can only read sessions. Sign in to QM to send messages.",
      };
    return owner;
  }
  const cookies = req.headers.cookie;
  const session = portalSessionCookie(cookies, secret, maxAgeSeconds, now);
  if (!session)
    return { status: 401, error: "unauthorized", message: "a sign-in session for this organization is required" };
  if ((session.t ?? bootTenant()) !== tenant?.id)
    return { status: 401, error: "unauthorized", message: "a sign-in session for this organization is required" };
  if (session.appOnly)
    return { status: 403, error: "app_only_session", message: "this sign-in only permits access to shared apps" };
  const listedOrigin =
    route?.browser === "embed" &&
    typeof req.headers.origin === "string" &&
    apiOrigins?.has(req.headers.origin) === true;
  if (method !== "GET" && method !== "HEAD" && !listedOrigin && !sameOriginRequest(req, originOf(deps.portalUrl!)))
    return { status: 403, error: "forbidden", message: "cross-origin request refused" };
  await deps.identity?.refresh();
  const sub = canonicalPerson(session.sub);
  const foreign = req.headers.origin !== undefined && !sameOriginRequest(req, originOf(deps.portalUrl!));
  const imp = foreign
    ? null
    : impersonationFor({ sub, org: session.org }, cookies, deriveKey(secret, "portal.impersonate.v1"), now);
  const target = imp && (await isAdmin(deps, tenant, sub)) ? imp.target : null;
  return {
    p: target ?? sub,
    authenticatedAs: session.sub,
    ...(target ? { imp: sub } : {}),
    ...(!target && session.name ? { n: session.name } : {}),
    exp: session.exp * 1000,
  };
}

export async function verifyActivePortalIdentity(
  actor: PortalIdentity,
  identity: ServerDeps["identity"],
  forceRefresh = false,
): Promise<PortalIdentity | null> {
  if (identity) {
    const verified = ({ p, imp, authenticatedAs }: PortalIdentity) =>
      identity.classify(p).type === "internal" &&
      (!authenticatedAs ||
        (identity.classify(authenticatedAs).type === "internal" && samePerson(authenticatedAs, imp ?? p)));
    await identity.refresh(forceRefresh);
    if (!verified(actor) && !forceRefresh && actor.authenticatedAs) await identity.refresh(true);
    if (!verified(actor)) return null;
  }
  return { ...actor, p: canonicalPerson(actor.p), ...(actor.imp ? { imp: canonicalPerson(actor.imp) } : {}) };
}

export function withRouteActor(
  field: Route["actor"],
  req: IncomingMessage,
  url: URL,
  body: unknown,
  principalId: string,
): unknown {
  const [where, name] = (field ?? "").split(".", 2);
  const own = (values: unknown[]) =>
    values.every((value) => typeof value === "string" && samePerson(value, principalId));
  if (where === "query" && name && own(url.searchParams.getAll(name))) {
    url.searchParams.set(name, principalId);
    req.url = `${url.pathname}${url.search}`;
  }
  if (where === "body" && name && body && typeof body === "object" && !Array.isArray(body)) {
    if (own(Object.hasOwn(body, name) ? [(body as Record<string, unknown>)[name]] : []))
      return { ...body, [name]: principalId };
  }
  return body;
}
