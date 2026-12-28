import { bootTenant, inBootTenant } from "../../tenants/boot.ts";
import { mcpRawRoutes, mcpRoutes } from "./mcp.ts";
import { browserModelRoutes } from "./browser-model.ts";
import { sandboxModelRoutes } from "./sandbox-model.ts";
import { deploymentLiveSmokeRoutes } from "./deployment-live-smoke.ts";
import { composioRoutes } from "./composio.ts";
import { composioAuthorizeRoutes } from "./composio-authorize.ts";
import { composioCallbackRoutes } from "./composio-callback.ts";
import { composioTwitterMediaRoutes } from "./composio-twitter-media.ts";
import { composioProxyRoutes } from "./composio-proxy.ts";
import { watcherRoutes } from "./watchers.ts";
import { harnessSessionRoutes } from "./harness-sessions.ts";
import { gmailPushRoutes } from "./gmail-push.ts";
import { loopIngressRoutes, loopIngressRawRoutes } from "./loop-ingress.ts";
import { sendJson } from "../http.ts";
import { type ApiCtx, type BaseCtx, type Route } from "./route.ts";
import { connectorRoutes } from "./connectors.ts";
import { appRawRoutes, appRoutes } from "./apps.ts";
import { appSharingRoutes } from "./app-sharing.ts";
import { seededAppRoutes } from "./seeded-apps.ts";
import { appPinRoutes } from "./app-pins.ts";
import { todoRoutes } from "./todos.ts";
import { sharingRoutes } from "./sharing.ts";
import { blobRoutes, browserUploadRoutes } from "./blobs.ts";
import { webhookRawRoutes, webhookRoutes } from "./webhooks.ts";
import { runEventRoutes } from "./run-events.ts";
import { turnRoutes } from "./turns.ts";
import { webTurnRoutes } from "./web-turns.ts";
import { approvalGrantRoutes } from "./approval-grants.ts";
import { webEventRoutes } from "./web-events.ts";
import { webMeRoutes } from "./web-me.ts";
import { pushDeviceRoutes } from "./push-devices.ts";
import { voiceRoutes } from "./voice.ts";
import { meetingRoutes } from "./meetings.ts";
import { credentialRoutes } from "./credentials.ts";
import { brokerGitHttp, GIT_HTTP_BROKER_PREFIX } from "../git-http-broker.ts";
import { keychainRoutes } from "./keychain.ts";
import { secretDropRoutes } from "./secret-drop.ts";
import { memoryBrainRoutes } from "./memory-brain.ts";
import { adminRoutes } from "./admin.ts";
import { spendExport } from "./admin/spend.ts";
import { skillPackRoutes } from "./skill-packs.ts";
import { fileUploadRoutes } from "./file-uploads.ts";
import { surfaceRoutes } from "./surface.ts";
import { fileContentRoutes } from "./file-content.ts";
import { cronRoutes } from "./crons.ts";
import { loopRoutes } from "./loops.ts";
import { reachRoutes } from "./reach.ts";
import { directoryRoutes } from "./directory.ts";
import { contextRoutes } from "./context.ts";
import { pinRoutes } from "./pins.ts";
import { uiCanvasRoutes } from "./ui-canvas.ts";
import { desktopCallRoutes } from "./desktop-calls.ts";
import { desktopDownloadRoutes } from "./desktop-download.ts";
import { surfaceCacheRoutes } from "./surface-cache.ts";
import { environmentRoutes } from "./environments.ts";
import { emojiRoutes } from "./emoji.ts";
import { autoPilotRoutes } from "./auto-pilot.ts";
import { contextPolicyRoutes } from "./context-policy.ts";
import { deploymentLayerRoutes } from "./deployment-layer.ts";
import { egressAuditRoutes } from "./egress-audit.ts";
import { slackEventRawRoutes } from "./slack-events.ts";
import { genericChatEventRawRoutes } from "./generic-chat-events.ts";
import { authBrokerRoutes } from "./auth-broker.ts";
import { inboxRoutes } from "./inbox.ts";
import { loopItemRoutes } from "./loop-items.ts";
import { searchRoutes } from "./search.ts";
import { userModelAuthRoutes } from "./user-model-auth.ts";
import { swarmRoutes } from "./swarms.ts";
import { personaRoutes } from "./personas.ts";

export const rawRoutes: ReadonlyArray<Route<BaseCtx>> = [
  ...mcpRawRoutes,
  {
    method: "GET",
    path: "/healthz",
    auth: "public",
    tenant: "none",
    handle: ({ res, deps }) => sendJson(res, deps.draining?.aborted ? 503 : 200, { ok: !deps.draining?.aborted }),
  },
  {
    method: "GET",
    path: "/readyz",
    auth: "public",
    tenant: "none",
    handle: async ({ res, deps }) => {
      if (deps.draining?.aborted) return sendJson(res, 503, { ok: false });
      const controller = new AbortController();
      let timer: ReturnType<typeof setTimeout> | undefined;
      const deadline = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          controller.abort();
          reject(new Error("Readiness deadline exceeded"));
        }, 1000);
      });
      try {
        await Promise.race([
          Promise.resolve().then(() => inBootTenant(bootTenant(), () => deps.checkReadiness(controller.signal))),
          deadline,
        ]);
        sendJson(res, 200, { ok: true });
      } catch {
        sendJson(res, 503, { ok: false });
      } finally {
        clearTimeout(timer);
      }
    },
  },
  ...slackEventRawRoutes,
  ...genericChatEventRawRoutes,
  { method: "GET", path: "/v1/spend/export", auth: "public", handle: spendExport },
  { match: (_m, p) => p.startsWith(GIT_HTTP_BROKER_PREFIX), auth: { aud: "credential-broker" }, handle: brokerGitHttp },
  ...appRawRoutes,
  ...blobRoutes,
  ...gmailPushRoutes,
  ...webhookRawRoutes,
  ...loopIngressRawRoutes,
];

function closedToNotebookOnly(routes: ReadonlyArray<Route<ApiCtx>>): Route<ApiCtx>[] {
  return routes.map((route) => ({
    ...route,
    handle: (ctx) =>
      ctx.method !== "GET" && ctx.capability?.memory?.notebookOnly
        ? sendJson(ctx.res, 403, {
            error: "forbidden",
            message: "a notebook-only turn can't create or change automations",
          })
        : route.handle(ctx),
  }));
}

export const apiRoutes: ReadonlyArray<Route<ApiCtx>> = [
  ...mcpRoutes,
  ...browserModelRoutes,
  ...browserUploadRoutes,
  ...sandboxModelRoutes,
  ...swarmRoutes,
  ...personaRoutes,
  ...searchRoutes,
  ...deploymentLayerRoutes,
  ...deploymentLiveSmokeRoutes,
  ...turnRoutes,
  ...webTurnRoutes,
  ...approvalGrantRoutes,
  ...webEventRoutes,
  ...webMeRoutes,
  ...pushDeviceRoutes,
  ...voiceRoutes,
  ...meetingRoutes,
  ...runEventRoutes,
  ...credentialRoutes,
  ...keychainRoutes,
  ...secretDropRoutes,
  ...memoryBrainRoutes,
  ...connectorRoutes,
  ...composioRoutes,
  ...composioAuthorizeRoutes,
  ...composioCallbackRoutes,
  ...composioTwitterMediaRoutes,
  ...composioProxyRoutes,
  ...adminRoutes,
  ...skillPackRoutes,
  ...fileUploadRoutes,
  ...fileContentRoutes,
  ...surfaceRoutes,
  ...contextPolicyRoutes,
  ...reachRoutes,
  ...closedToNotebookOnly([
    ...watcherRoutes,
    ...harnessSessionRoutes,
    ...cronRoutes,
    ...loopItemRoutes,
    ...loopRoutes,
    ...webhookRoutes,
    ...loopIngressRoutes,
  ]),
  ...directoryRoutes,
  ...contextRoutes,
  ...pinRoutes,
  ...uiCanvasRoutes,
  ...desktopCallRoutes,
  ...desktopDownloadRoutes,
  ...surfaceCacheRoutes,
  ...environmentRoutes,
  ...emojiRoutes,
  ...autoPilotRoutes,
  ...inboxRoutes,
  ...appRoutes,
  ...appSharingRoutes,
  ...seededAppRoutes,
  ...appPinRoutes,
  ...todoRoutes,
  ...sharingRoutes,
  ...egressAuditRoutes,
  ...authBrokerRoutes,
  ...userModelAuthRoutes,
];
