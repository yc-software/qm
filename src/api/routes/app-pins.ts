import { appView } from "../app.ts";
import { sendJson } from "../http.ts";
import { webUiOrigins } from "../../deploy/seeded-apps.ts";
import {
  APP_PIN_LIMIT,
  AppPinError,
  createAppPins,
  type AppPinAccess,
  type AppPinView,
} from "../../deploy/app-pins.ts";
import { inboxPreviewEnabled } from "./loops.ts";
import { withInternalAudience, type ApiCtx, type Route } from "./route.ts";

const PIN_ERROR_STATUS = { not_found: 404, archived: 409, pin_limit: 409 } as const;

function personOf(ctx: ApiCtx): string | undefined {
  return ctx.capability?.actorId ?? ctx.actor?.p;
}

function accessFor(ctx: ApiCtx, person: string): AppPinAccess {
  const viewer = ctx.capability ?? { actorId: person };
  return {
    app: (id) => ctx.app.getApp(id),
    permission: (app) => ctx.app.appGitPermissionFor(app.id, viewer),
    canManage: (app) => ctx.app.canManageApp(app.id, viewer, ctx.capability?.scopeId),
    seeded: (seed) => ctx.deps.deploy.seededApp(person, seed),
    allowEmbedding: (app, ancestors) => ctx.app.setAppEmbedAncestors(app.id, ancestors),
  };
}

async function pinsFor(ctx: ApiCtx, person: string) {
  return createAppPins({
    store: ctx.deps.appPins,
    lock: ctx.deps.advisoryLock,
    origins: webUiOrigins(ctx.deps.publicWebUrl),
    defaultSeeds: (await inboxPreviewEnabled(ctx.deps, person)) ? ["todos", "calendar"] : [],
  });
}

function pinJson(ctx: ApiCtx, { app, permission, ...pin }: AppPinView) {
  if (!app || !permission) return pin;
  const webUrl = ctx.app.appUrl(app) ?? `/d/${encodeURIComponent(app.name ?? app.id)}/`;
  return { ...pin, app: { ...appView(app), permission, webUrl } };
}

function pinsRoute(
  handle: (ctx: ApiCtx, person: string, pins: Awaited<ReturnType<typeof pinsFor>>) => Promise<AppPinView[]>,
): Route<ApiCtx>["handle"] {
  return async (ctx) => {
    const person = personOf(ctx);
    if (!person) return sendJson(ctx.res, 401, { error: "unauthorized" });
    const pins = await pinsFor(ctx, person);
    try {
      const list = await handle(ctx, person, pins);
      return sendJson(ctx.res, 200, { limit: APP_PIN_LIMIT, pins: list.map((pin) => pinJson(ctx, pin)) });
    } catch (e) {
      if (!(e instanceof AppPinError)) throw e;
      const current = await pins.list(person, accessFor(ctx, person));
      return sendJson(ctx.res, PIN_ERROR_STATUS[e.code], {
        error: e.code,
        message: e.message,
        limit: APP_PIN_LIMIT,
        pins: current.map((pin) => pinJson(ctx, pin)),
      });
    }
  };
}

export const appPinRoutes: ReadonlyArray<Route<ApiCtx>> = withInternalAudience([
  {
    method: "GET",
    path: "/v1/app-pins",
    browser: true,
    actor: "person",
    auth: "either",
    handle: pinsRoute((ctx, person, pins) => pins.list(person, accessFor(ctx, person), !ctx.actor?.imp)),
  },
  {
    method: "PUT",
    path: "/v1/app-pins",
    browser: true,
    actor: "person",
    auth: "either",
    handle: async (ctx) => {
      const order = (ctx.body as { order?: unknown } | null)?.order;
      if (!Array.isArray(order) || !order.every((id) => typeof id === "string"))
        return sendJson(ctx.res, 400, { error: "invalid_order", message: "order must be a list of pin ids" });
      return pinsRoute((ctx, person, pins) => pins.reorder(person, order, accessFor(ctx, person)))(ctx);
    },
  },
  {
    method: "PUT",
    path: "/v1/app-pins/:id",
    browser: true,
    actor: "person",
    auth: "either",
    handle: pinsRoute((ctx, person, pins) => pins.pin(person, ctx.params.id!, accessFor(ctx, person))),
  },
  {
    method: "DELETE",
    path: "/v1/app-pins/:id",
    browser: true,
    actor: "person",
    auth: "either",
    handle: pinsRoute((ctx, person, pins) => pins.unpin(person, ctx.params.id!, accessFor(ctx, person))),
  },
]);
