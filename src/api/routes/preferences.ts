import { signalClient } from "../../surfaces/client-relay.ts";
import { storeUiState, uiStateId } from "../../surfaces/ui-state.ts";
import { scopeId } from "../../types.ts";
import { DEFAULT_LIVE_VOICE, LIVE_VOICES } from "../../voice/voice.ts";
import { carriesPersonAuthority } from "../artifact-share.ts";
import { sendJson } from "../http.ts";
import { INBOX_FILTERS } from "./inbox.ts";
import { VOICE_PREFERENCE_KEY } from "./voice.ts";
import { audit, isObj } from "./shared.ts";
import type { ApiCtx, Route } from "./route.ts";

const PREFERENCES = new Map<string, { default: unknown; choices: readonly unknown[] }>([
  ["always-steer", { default: false, choices: [false, true] }],
  ["pin-latest-prompt", { default: true, choices: [true, false] }],
  ["open-new-chat", { default: false, choices: [false, true] }],
  [VOICE_PREFERENCE_KEY, { default: DEFAULT_LIVE_VOICE, choices: LIVE_VOICES.map((voice) => voice.id) }],
  ["inbox-filter", { default: INBOX_FILTERS[0], choices: INBOX_FILTERS }],
]);

function personOf(ctx: ApiCtx): string | undefined {
  return ctx.capability?.actorId ?? ctx.actor?.p;
}

async function preferencesOf(ctx: ApiCtx, person: string) {
  const entries = [...PREFERENCES];
  const saved = await Promise.all(entries.map(([key]) => ctx.deps.uiState.get(uiStateId(person, key))));
  return Object.fromEntries(
    entries.map(([key, { default: fallback, choices }], i) => {
      const value = saved[i]?.value;
      return [key, { value: choices.includes(value) ? value : fallback, choices }];
    }),
  );
}

async function listPreferences(ctx: ApiCtx): Promise<void> {
  const person = personOf(ctx);
  if (!person) return sendJson(ctx.res, 401, { error: "unauthorized" });
  return sendJson(ctx.res, 200, { preferences: await preferencesOf(ctx, person) });
}

async function setPreference(ctx: ApiCtx): Promise<void> {
  const person = personOf(ctx);
  if (!person) return sendJson(ctx.res, 401, { error: "unauthorized" });
  if (ctx.capability && !carriesPersonAuthority(ctx.capability))
    return sendJson(ctx.res, 403, {
      error: "authority_required",
      message: "Only work acting with the person's own authority can change their preferences.",
    });
  const key = ctx.params.key ?? "";
  const preference = PREFERENCES.get(key);
  if (!preference)
    return sendJson(ctx.res, 404, {
      error: "unknown_preference",
      message: `Known preferences: ${[...PREFERENCES.keys()].join(", ")}.`,
    });
  const value = isObj(ctx.body) ? ctx.body.value : undefined;
  if (!preference.choices.includes(value))
    return sendJson(ctx.res, 400, {
      error: "invalid_value",
      message: `${key} takes one of ${JSON.stringify(preference.choices)}.`,
    });
  const id = uiStateId(person, key);
  const current = await ctx.deps.uiState.get(id);
  const stored = await storeUiState(ctx.deps.uiState, id, {
    value,
    updatedAt: Math.max(Date.now(), (current?.updatedAt ?? 0) + 1),
  });
  if (!stored.ok)
    return sendJson(ctx.res, 409, {
      error: "newer_change",
      message: "A newer change from the person's own app is saved; nothing was changed.",
      preferences: await preferencesOf(ctx, person),
    });
  audit(ctx, {
    principalId: person,
    action: "preference.update",
    resource: key,
    scopeLabel: scopeId("personal", person),
    detail: JSON.stringify(value),
  });
  const { threadRef, sessionId } = ctx.capability ?? {};
  if (threadRef && sessionId)
    signalClient(ctx.deps.sessionStateBus, { actorId: person, threadRef, sessionId }, { kind: "preferences" });
  return sendJson(ctx.res, 200, { preferences: await preferencesOf(ctx, person) });
}

export const preferenceRoutes: ReadonlyArray<Route<ApiCtx>> = [
  { method: "GET", path: "/v1/preferences", actor: "person", auth: "either", handle: listPreferences },
  { method: "PUT", path: "/v1/preferences/:key", actor: "person", auth: "either", handle: setPreference },
];
