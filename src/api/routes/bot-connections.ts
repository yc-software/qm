import type { ServerResponse } from "node:http";
import type { BotAskTarget } from "../app-bot-connections.ts";
import { mintSignedPayload, verifySignedPayload } from "../../auth/signed-token.ts";
import {
  CONFIRM_PAGE,
  CONFIRM_UNAVAILABLE_HTML,
  confirmOutcomeHtml,
  confirmSheetHtml,
} from "../../bot-connections/confirm-sheet.ts";
import { bindingOf, EXPIRED } from "../../bot-connections/confirmations.ts";
import type { Session } from "../../types.ts";
import { sendJson } from "../http.ts";
import { tenantOf, withActor, type ApiCtx, type Route } from "./route.ts";
import { dropPage } from "./secret-drop.ts";
import { isObj, principalOf } from "./shared.ts";

const SHEET_CSP =
  "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'";
const SEAL_USE = "bot-confirmation";

function sendSheet(res: ServerResponse, status: number, title: string, content: string): void {
  res.writeHead(status, {
    "content-type": "text/html; charset=utf-8",
    "content-security-policy": SHEET_CSP,
    "cross-origin-opener-policy": "same-origin",
    "x-content-type-options": "nosniff",
    "cache-control": "no-store",
  });
  res.end(dropPage(title, content, CONFIRM_PAGE));
}

async function confirmSheet(ctx: ApiCtx): Promise<void> {
  const person = ctx.actor?.p;
  const secret = ctx.deps.capabilitySecret ?? ctx.deps.signingSecret;
  const sheet = person && secret ? await ctx.app.botConfirmSheet(tenantOf(ctx), person, ctx.params.id!) : null;
  if (!sheet) return sendSheet(ctx.res, 404, "Nothing to confirm", CONFIRM_UNAVAILABLE_HTML);
  if (sheet.action === "moved") {
    ctx.res.writeHead(303, { location: sheet.to, "cache-control": "no-store" });
    return void ctx.res.end();
  }
  const seal = await mintSignedPayload({ ...sheet.binding, use: SEAL_USE }, secret!);
  sendSheet(ctx.res, 200, "Confirm", confirmSheetHtml({ ...sheet, seal }));
}

async function commitConfirmation(ctx: ApiCtx): Promise<void> {
  const person = ctx.actor?.p;
  const secret = ctx.deps.capabilitySecret ?? ctx.deps.signingSecret;
  if (!person || !secret) return sendSheet(ctx.res, 404, "Nothing to confirm", CONFIRM_UNAVAILABLE_HTML);
  const form = new URLSearchParams(isObj(ctx.body) && typeof ctx.body.form === "string" ? ctx.body.form : "");
  const sealed = await verifySignedPayload(form.get("seal") ?? "", secret);
  const binding = isObj(sealed) && sealed.use === SEAL_USE ? bindingOf(sealed) : null;
  const outcome = binding
    ? await ctx.app.commitBotConfirmation(tenantOf(ctx), person, ctx.params.id!, form, binding)
    : EXPIRED;
  sendSheet(ctx.res, outcome.status === "done" ? 200 : 409, "Confirm", confirmOutcomeHtml(outcome));
}

export async function withBotDecisions<S extends Pick<Session, "id" | "botRootId">>(
  ctx: ApiCtx,
  principalId: string,
  sessions: readonly S[],
): Promise<readonly S[]> {
  const owed = await ctx.app.botRoomsNeedingOwner(tenantOf(ctx), principalId, sessions);
  return owed.size
    ? sessions.map((session) => (owed.has(session.id) ? { ...session, needsYou: true } : session))
    : sessions;
}

async function listConnections(ctx: ApiCtx): Promise<void> {
  const principalId = principalOf(ctx, "query");
  if (!principalId) return;
  const connectionId = ctx.url.searchParams.get("connection");
  const [at, id] = (ctx.url.searchParams.get("before") ?? "").split(":");
  const before = { at: Number(at || Number.NaN), id: id ?? "" };
  const view = await ctx.app.botConnections(
    tenantOf(ctx),
    principalId,
    ctx.params.id!,
    connectionId && Number.isFinite(before.at) ? { connectionId, before } : undefined,
  );
  if (!view) return sendJson(ctx.res, 404, { error: "not_found" });
  sendJson(ctx.res, 200, view);
}

function targetOf(raw: unknown): BotAskTarget | null {
  if (!isObj(raw)) return null;
  if (typeof raw.connectionId === "string") return { connectionId: raw.connectionId };
  if (typeof raw.roomId === "string") return { roomId: raw.roomId };
  return typeof raw.code === "string" && raw.code.trim() ? { code: raw.code } : null;
}

async function ask(ctx: ApiCtx): Promise<void> {
  const principalId = principalOf(ctx, "body");
  if (!principalId) return;
  const body = ctx.body as Record<string, unknown>;
  const to = targetOf(body.to);
  const question = typeof body.question === "string" ? body.question.trim() : "";
  if (!to || !question)
    return sendJson(ctx.res, 400, { error: "bad_request", message: "name the Bot to ask and write a question" });
  const asked = await ctx.app.askConnectedBot(tenantOf(ctx), principalId, ctx.params.id!, to, question);
  if (asked.ok) return sendJson(ctx.res, 200, { exchangeId: asked.exchangeId, review: asked.review });
  sendJson(ctx.res, asked.reason === "owner_only" ? 403 : 404, { error: asked.reason, message: asked.message });
}

async function mintCode(ctx: ApiCtx): Promise<void> {
  const principalId = principalOf(ctx, "body");
  if (!principalId) return;
  const minted = await ctx.app.mintBotConnectCode(tenantOf(ctx), principalId, ctx.params.id!);
  if (!minted) return sendJson(ctx.res, 404, { error: "not_found" });
  sendJson(ctx.res, 200, minted);
}

async function endConnection(ctx: ApiCtx): Promise<void> {
  const principalId = principalOf(ctx, "body");
  if (!principalId) return;
  const ended = await ctx.app.endBotConnection(tenantOf(ctx), principalId, ctx.params.id!);
  sendJson(ctx.res, ended ? 200 : 404, ended ? { ok: true } : { error: "not_found" });
}

async function withdraw(ctx: ApiCtx): Promise<void> {
  const principalId = principalOf(ctx, "body");
  if (!principalId) return;
  const withdrawn = await ctx.app.withdrawBotAsk(tenantOf(ctx), principalId, ctx.params.id!);
  sendJson(ctx.res, withdrawn ? 200 : 404, withdrawn ? { ok: true } : { error: "not_found" });
}

export const botConnectionRoutes: ReadonlyArray<Route<ApiCtx>> = [
  { method: "GET", path: "/v1/bot-confirmations/:id", actor: "person", auth: "source", handle: confirmSheet },
  { method: "POST", path: "/v1/bot-confirmations/:id", actor: "person", auth: "source", handle: commitConfirmation },
  ...withActor("query.principalId", [
    { method: "GET", path: "/v1/sessions/:id/bot-connections", browser: true, auth: "source", handle: listConnections },
  ]),
  ...withActor("body.principalId", [
    { method: "POST", path: "/v1/sessions/:id/bot-connections", browser: "self", auth: "source", handle: ask },
    { method: "POST", path: "/v1/sessions/:id/bot-connect-codes", browser: "self", auth: "source", handle: mintCode },
    { method: "POST", path: "/v1/bot-connections/:id/end", browser: "self", auth: "source", handle: endConnection },
    { method: "POST", path: "/v1/bot-exchanges/:id/withdraw", browser: "self", auth: "source", handle: withdraw },
  ]),
];
