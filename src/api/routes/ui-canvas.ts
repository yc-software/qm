import { randomUUID } from "node:crypto";
import { relayToClient, signalClient } from "../../surfaces/client-relay.ts";
import type { UiSignal } from "../../runs/session-state-bus.ts";
import {
  readUiCanvas,
  uiObserveKey,
  UiCanvasTooLargeError,
  ALWAYS_ON_CANVAS,
  writeUiCanvas,
  type UiCanvas,
  type UiCanvasPatch,
} from "../../surfaces/ui-canvas.ts";
import { uiStateId, UI_STATE_MAX_BYTES } from "../../surfaces/ui-state.ts";
import { scopeId } from "../../types.ts";
import { sendJson } from "../http.ts";
import { carriesPersonAuthority } from "../artifact-share.ts";
import { selfReadAudience } from "../../auth/self-read-audience.ts";
import { conversationRef } from "./pins.ts";
import { attestableAudience, samePerson } from "../../directory/person.ts";
import { audit, isObj } from "./shared.ts";
import type { ApiCtx, Route } from "./route.ts";

const OBSERVE_TIMEOUT_MS = 15_000;
const MAX_SELECTOR_CHARS = 500;

interface UiTurn {
  actorId: string;
  sessionId: string;
  threadRef: string;
  runId: string;
}

async function liveWebTurn(ctx: ApiCtx): Promise<UiTurn | null> {
  const { res, deps } = ctx;
  const threadRef = await conversationRef(ctx);
  if (!threadRef) return null;
  const cap = ctx.capability!;
  if (!(await canvasEnabled(ctx, cap.actorId))) {
    sendJson(res, 403, {
      error: "feature_disabled",
      message: "The ui_canvas feature flag is off for this person. An org admin can enable it under feature flags.",
    });
    return null;
  }
  if (cap.surface !== "web" || !carriesPersonAuthority(cap)) {
    sendJson(res, 403, {
      error: "not_web_turn",
      message: "Only available on a web UI turn.",
    });
    return null;
  }
  const notPrivate = (): null => {
    sendJson(res, 403, {
      error: "not_private",
      message: "Only available in the person's own web conversations, not shared ones.",
    });
    return null;
  };
  if (!selfReadAudience(cap, cap.actorId).inOwnPrivate) return notPrivate();
  const session = await deps.sessions.getByThread(threadRef);
  if (!session || !(await ctx.app.botReadable([cap.actorId], [session])).length) {
    sendJson(res, 404, { error: "not_found", message: "no such conversation" });
    return null;
  }
  if (!attestableAudience(cap.actorId, session.scopeId)) return notPrivate();
  return {
    actorId: cap.actorId,
    sessionId: session.id,
    threadRef,
    runId: cap.runId!,
  };
}

function signalBrowser(ctx: ApiCtx, turn: Pick<UiTurn, "actorId" | "sessionId" | "threadRef">, ui: UiSignal): void {
  signalClient(ctx.deps.sessionStateBus, turn, ui);
}

function canvasSummary(canvas: UiCanvas | null): Record<string, unknown> | null {
  if (!canvas) return null;
  return {
    rev: canvas.rev,
    pinned: canvas.pinned,
    bytes: { html: canvas.html.length, css: canvas.css.length, js: canvas.js.length },
  };
}

function flag(ctx: ApiCtx, name: string): boolean {
  const b = isObj(ctx.body) ? ctx.body : {};
  const q = ctx.url.searchParams.get(name);
  return b[name] === true || q === "true" || q === "1";
}

function canvasTarget(ctx: ApiCtx, turn: Pick<UiTurn, "sessionId">): string {
  return flag(ctx, "alwaysOn") ? ALWAYS_ON_CANVAS : turn.sessionId;
}

async function getCanvas(ctx: ApiCtx): Promise<void> {
  const turn = await liveWebTurn(ctx);
  if (!turn) return;
  return sendJson(ctx.res, 200, {
    canvas: await readUiCanvas(ctx.deps.uiState!, turn.actorId, canvasTarget(ctx, turn)),
  });
}

function parsePatch(body: unknown): UiCanvasPatch | string {
  const b = isObj(body) ? body : {};
  const patch: UiCanvasPatch = {};
  for (const field of ["html", "css", "js"] as const) {
    if (b[field] === undefined) continue;
    if (typeof b[field] !== "string") return `${field} must be a string`;
    patch[field] = b[field];
  }
  for (const field of ["pinned", "replace"] as const) {
    if (b[field] === undefined) continue;
    if (typeof b[field] !== "boolean") return `${field} must be a boolean`;
    patch[field] = b[field];
  }
  if (Object.keys(patch).length === 0) return "pass html, css, js, pinned, or replace";
  return patch;
}

async function applyCanvas(
  ctx: ApiCtx,
  turn: Pick<UiTurn, "actorId" | "sessionId" | "threadRef">,
  patch: UiCanvasPatch | null,
): Promise<void> {
  const target = canvasTarget(ctx, turn);
  let canvas: UiCanvas | null;
  try {
    canvas = await writeUiCanvas(ctx.deps.uiState!, turn.actorId, target, patch);
  } catch (error) {
    if (!(error instanceof UiCanvasTooLargeError)) throw error;
    return sendJson(ctx.res, 413, {
      error: "payload_too_large",
      message: `html, css and js together must stay under ${UI_STATE_MAX_BYTES} bytes`,
    });
  }
  if (patch && !canvas)
    return sendJson(ctx.res, 404, { error: "no_canvas", message: "there is no canvas yet; pass html, css or js" });
  audit(ctx, {
    principalId: turn.actorId,
    action: patch ? "ui.canvas.write" : "ui.canvas.dismiss",
    resource: target === ALWAYS_ON_CANVAS ? "ui:always-on" : `session:${turn.sessionId}`,
    scopeLabel: scopeId("personal", turn.actorId),
    ...(canvas ? { detail: `rev ${canvas.rev}` } : {}),
  });
  signalBrowser(ctx, turn, { kind: "canvas" });
  return sendJson(ctx.res, 200, { canvas: canvasSummary(canvas) });
}

async function postCanvas(ctx: ApiCtx): Promise<void> {
  const turn = await liveWebTurn(ctx);
  if (!turn) return;
  const patch = parsePatch(ctx.body);
  if (typeof patch === "string") return sendJson(ctx.res, 400, { error: "bad_request", message: patch });
  return applyCanvas(ctx, turn, patch);
}

async function deleteCanvas(ctx: ApiCtx): Promise<void> {
  const turn = await liveWebTurn(ctx);
  if (!turn) return;
  return applyCanvas(ctx, turn, null);
}

async function observe(ctx: ApiCtx): Promise<void> {
  const { res, deps, body } = ctx;
  const turn = await liveWebTurn(ctx);
  if (!turn) return;
  const b = isObj(body) ? body : {};
  const selector = typeof b.selector === "string" && b.selector.trim() ? b.selector.trim() : undefined;
  if (selector && selector.length > MAX_SELECTOR_CHARS)
    return sendJson(res, 400, { error: "bad_request", message: "selector is too long" });
  const callId = randomUUID();
  const { outcome } = await relayToClient(
    { ...(deps.sessionStateBus ? { bus: deps.sessionStateBus } : {}), uiState: deps.uiState!, signals: deps.signals },
    {
      to: turn,
      pendingId: uiStateId(turn.actorId, uiObserveKey(callId)),
      pending: { runId: turn.runId },
      ui: {
        kind: "observe",
        callId,
        ...(selector ? { selector } : {}),
        ...(b.css === true ? { css: true } : {}),
        ...(b.screenshot === true ? { screenshot: true } : {}),
      },
      timeoutMs: OBSERVE_TIMEOUT_MS,
    },
  );
  audit(ctx, {
    principalId: turn.actorId,
    action: "ui.observe",
    resource: `session:${turn.sessionId}`,
    scopeLabel: scopeId("personal", turn.actorId),
    status: typeof outcome === "string" ? outcome : "ok",
  });
  if (typeof outcome === "string") {
    return sendJson(res, 504, {
      error: "ui_not_open",
      message: `No open web UI tab answered within ${OBSERVE_TIMEOUT_MS / 1000}s. The person may have closed QM; ask them to open it and retry.`,
    });
  }
  return sendJson(res, 200, { snapshot: outcome.structured ?? null });
}

async function observeResult(ctx: ApiCtx): Promise<void> {
  const { res, deps, body, params } = ctx;
  const b = isObj(body) ? body : {};
  const principalId = typeof b.principalId === "string" ? b.principalId : "";
  if (!principalId || !isObj(b.snapshot))
    return sendJson(res, 400, { error: "bad_request", message: "principalId and snapshot required" });
  const pending = await deps.uiState.take(uiStateId(principalId, uiObserveKey(params.callId!)));
  const runId = isObj(pending?.value) && typeof pending.value.runId === "string" ? pending.value.runId : null;
  const run = runId ? await deps.runs.get(runId) : null;
  if (!run || !samePerson(run.request.actor.id, principalId)) return sendJson(res, 404, { error: "not_found" });
  await deps.signals.send(run.id, {
    kind: "client_result",
    callId: params.callId!,
    result: { content: "web UI snapshot", structured: b.snapshot },
    dedupeKey: `ui-observe:${run.id}:${params.callId}`,
  });
  return sendJson(res, 200, { ok: true });
}

async function canvasEnabled(ctx: ApiCtx, principalId: string): Promise<boolean> {
  return (await ctx.deps.featureFlags.enabled("ui_canvas", scopeId("personal", principalId))) === true;
}

async function resolveCanvasTarget(
  ctx: ApiCtx,
  principalId: string,
  target: string,
): Promise<{ kind: "always-on" } | { kind: "session"; threadRef: string } | null> {
  if (!principalId) {
    sendJson(ctx.res, 400, { error: "bad_request", message: "principalId and a session id required" });
    return null;
  }
  if (!(await canvasEnabled(ctx, principalId))) {
    sendJson(ctx.res, 404, { error: "not_found" });
    return null;
  }
  if (target === ALWAYS_ON_CANVAS) return { kind: "always-on" };
  const session = await ctx.deps.sessions.get(target);
  if (
    session &&
    attestableAudience(principalId, session.scopeId) &&
    (await ctx.app.botReadable([principalId], [session])).length
  )
    return { kind: "session", threadRef: session.threadRef };
  sendJson(ctx.res, 404, { error: "not_found" });
  return null;
}

async function userCanvasOf(ctx: ApiCtx): Promise<UiCanvas | null> {
  const { res, deps, url, params } = ctx;
  const principalId = url.searchParams.get("principalId") ?? "";
  if (!(await resolveCanvasTarget(ctx, principalId, params.sessionId!))) return null;
  const canvas = await readUiCanvas(deps.uiState, principalId, params.sessionId!);
  if (!canvas) sendJson(res, 404, { error: "not_found" });
  return canvas;
}

async function userCanvasContent(ctx: ApiCtx): Promise<void> {
  const canvas = await userCanvasOf(ctx);
  if (canvas) sendJson(ctx.res, 200, { canvas });
}

async function userCanvasScript(ctx: ApiCtx): Promise<void> {
  const { req, res, url, params } = ctx;
  const site = req.headers["sec-fetch-site"];
  if (site !== undefined && site !== "same-origin")
    return sendJson(res, 403, { error: "forbidden", message: "cross-origin request refused" });
  if (req.headers["service-worker"] !== undefined || req.headers["sec-fetch-dest"] === "serviceworker")
    return sendJson(res, 403, { error: "forbidden", message: "service worker script request refused" });
  const canvas = await userCanvasOf(ctx);
  if (!canvas) return;
  if (String(canvas.rev) !== url.searchParams.get("rev")) return sendJson(res, 409, { error: "stale_revision" });
  res.writeHead(200, {
    "content-type": "application/javascript; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  });
  res.end(
    `((canvas) => {\n${canvas.js}\n})(window.qmUiCanvasTake?.(${JSON.stringify(params.sessionId!)}, ${Number(canvas.rev)}));\n`,
  );
}

async function userCanvas(ctx: ApiCtx): Promise<void> {
  const { res, deps, body, params } = ctx;
  const b = isObj(body) ? body : {};
  const principalId = typeof b.principalId === "string" ? b.principalId : "";
  const sessionId = params.sessionId!;
  const target = await resolveCanvasTarget(ctx, principalId, sessionId);
  if (!target) return;
  if (b.dismiss !== true && typeof b.pinned !== "boolean")
    return sendJson(res, 400, { error: "bad_request", message: "pass dismiss or pinned" });
  const patch = b.dismiss === true ? null : { pinned: b.pinned as boolean };
  const canvas = await writeUiCanvas(deps.uiState, principalId, sessionId, patch);
  if (patch && !canvas) return sendJson(res, 404, { error: "not_found" });
  if (target.kind === "session")
    signalBrowser(ctx, { actorId: principalId, sessionId, threadRef: target.threadRef }, { kind: "canvas" });
  return sendJson(res, 200, { canvas: canvasSummary(canvas) });
}

export const uiCanvasRoutes: ReadonlyArray<Route<ApiCtx>> = [
  { method: "GET", path: "/v1/ui/canvas", auth: "either", handle: getCanvas },
  { method: "POST", path: "/v1/ui/canvas", auth: "either", handle: postCanvas },
  { method: "DELETE", path: "/v1/ui/canvas", auth: "either", handle: deleteCanvas },
  { method: "POST", path: "/v1/ui/observe", auth: "either", handle: observe },
  {
    method: "POST",
    path: "/v1/ui/observe/:callId/result",
    browser: "self",
    actor: "body.principalId",
    auth: "source",
    maxBodyBytes: 2_000_000,
    handle: observeResult,
  },
  {
    method: "GET",
    path: "/v1/ui/canvases/:sessionId",
    browser: "self",
    actor: "query.principalId",
    auth: "source",
    handle: userCanvasContent,
  },
  {
    method: "GET",
    path: "/v1/ui/canvases/:sessionId/script.js",
    browser: "self",
    actor: "query.principalId",
    auth: "source",
    handle: userCanvasScript,
  },
  {
    method: "POST",
    path: "/v1/ui/canvases/:sessionId",
    browser: "self",
    actor: "body.principalId",
    auth: "source",
    handle: userCanvas,
  },
];
