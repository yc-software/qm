import { WorkAdmissionClosed } from "../util/admitted-work.ts";
import { createResourceSearchMethods } from "./app-resource-search.ts";
import type { App, AppDeps } from "./app-types.ts";
import { createAppHelpers } from "./app-helpers.ts";
import { createAmbientHelpers } from "./app-ambient.ts";
import { createTurnMethods } from "./app-turn.ts";
import { createSessionMethods } from "./app-sessions.ts";
import { createMessagingMethods } from "./app-messaging.ts";
import { createAppMethods } from "./app-published-apps.ts";
import { createSkillMethods } from "./app-skills.ts";
import { createSearchMethods } from "./app-search.ts";
import { createCronShareMethods } from "./app-cron-share.ts";
import { createBotRoomMethods } from "./app-bot-rooms.ts";
import { createBotConnectionMethods } from "./app-bot-connections.ts";

export type { App, AppDeps, ContextSummary, ProjectView, VisibleCron } from "./app-types.ts";
export { appView, STALE_LEASE_GRACE_MS } from "./app-types.ts";
export type { DeployInput, RedeployInput } from "../deploy/deploy-service.ts";

export function createApp(deps: AppDeps): App {
  const app = {} as App;
  const helpers = createAppHelpers(deps, app);
  const ambient = createAmbientHelpers(deps, app, helpers);
  const methods = {
    swarms: deps.swarms,
    tenantFor: (...args: Parameters<App["tenantFor"]>) => deps.sessions.tenantLookup.tenantFor(...args),
    personas: deps.personas,
    personaHandover: deps.personaHandover,
    ...createTurnMethods(deps, helpers, ambient),
    ...createSessionMethods(deps, helpers),
    ...createMessagingMethods(deps, helpers, ambient, app),
    ...createAppMethods(deps, helpers),
    ...createSkillMethods(deps, helpers),
  };
  const turn = methods.turn;
  methods.turn = async (req, replay) => {
    if (!deps.admittedWork || req.async) return turn(req, replay);
    try {
      return await deps.admittedWork.run(() => turn(req, replay));
    } catch (error) {
      if (error instanceof WorkAdmissionClosed) return { status: "refused", reason: error.message };
      throw error;
    }
  };
  Object.assign(app, methods);
  return Object.assign(
    app,
    createSearchMethods(deps, app, helpers),
    createResourceSearchMethods(deps, app, helpers),
    createCronShareMethods(deps, app),
    createBotRoomMethods(deps, app, helpers),
    createBotConnectionMethods(deps, app, helpers),
  );
}
