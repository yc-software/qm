import type { App } from "../api/app-types.ts";
import type { SlackCoreClient } from "../api/slack-core-client.ts";
import type { IdentityService } from "../identity/identity-service.ts";
import { principalDestination } from "../reach/reach.ts";
import { scopeId, type ActorAssertion, type Destination } from "../types.ts";
import type { Directory } from "./directory.ts";
import { parseBlockAction, parseInteractionBody } from "./payloads.ts";
import { updateSlackMessage } from "./messaging.ts";
import { errMessage, swallowAs } from "../util/errors.ts";
import { isUuid } from "../../plugins/chassis/src/uuid.ts";
import type { Tenant } from "../tenants/context.ts";

export const REQUEST_BOT_ACCESS = "request_bot_access";
const ACTIONS = ["deploy_access_approve", "deploy_access_decline"] as const;
type Request = NonNullable<Destination["deploymentAccess"]>;

export function parseDeployAccess(value: string): Request {
  if (value.length > 2000) throw new Error("Invalid access request.");
  const r = JSON.parse(value) as Request;
  if (
    !r ||
    Object.keys(r).length !== 2 ||
    typeof r.deploymentId !== "string" ||
    !isUuid(r.deploymentId) ||
    typeof r.requesterId !== "string" ||
    !/^[^\s\p{Cc}<>|:]{1,320}$/u.test(r.requesterId)
  )
    throw new Error("Invalid access request.");
  return r;
}

export function deployAccessMessage(
  request: Request,
  text: string,
): { text: string; blocks: Array<Record<string, unknown>> } {
  const value = JSON.stringify(request);
  parseDeployAccess(value);
  return {
    text,
    blocks: [
      { type: "section", text: { type: "plain_text", text: text.slice(0, 3000) } },
      {
        type: "actions",
        elements: ACTIONS.map((action_id, i) => ({
          type: "button",
          action_id,
          value,
          text: { type: "plain_text", text: i === 0 ? "Approve" : "Decline" },
          style: i === 0 ? "primary" : "danger",
        })),
      },
    ],
  };
}

export async function decideAppAccess(
  tenant: Tenant,
  app: App,
  identity: IdentityService,
  value: string,
  assertion: ActorAssertion,
  approve: boolean,
): Promise<string> {
  const { deploymentId: publishedAppId, requesterId } = parseDeployAccess(value);
  await identity.refresh(true);
  const actor = identity.resolve(assertion);
  if (!identity.isInternal(actor)) throw new Error("Only someone who manages the app can decide this request.");
  const home = await app.getArtifactHome(tenant, "deploy", publishedAppId);
  if (!home || !(await app.canManageApp(publishedAppId, { actorId: actor.id })))
    throw new Error("Only someone who manages the app can decide this request.");
  const d = await app.getApp(publishedAppId);
  if (!d) throw new Error("That app no longer exists.");
  const label = d.displayName ?? d.name ?? d.id;
  if (approve) {
    const grantee = scopeId("personal", requesterId);
    const existing = (await app.appGrantees(publishedAppId)).find(
      (g) => g.scope === grantee && g.permission === "write",
    );
    await app.grant(tenant, {
      ownerScopeId: home.ownerScopeId,
      ref: home.grantRef,
      granteeScopeId: grantee,
      permission: existing?.permission ?? "read",
      grantedBy: actor.id,
    });
    return `Approved. ${requesterId} can now open "${label}".`;
  }
  await app.enqueueDelivery({
    destination: principalDestination(requesterId, actor.id),
    text: `${actor.id} declined your request for access to "${label}".`,
    idempotencyKey: `deploy-declined:${publishedAppId}:${requesterId.toLowerCase()}:${Math.floor(Date.now() / 86_400_000)}`,
  });
  return `Declined. ${requesterId} was told.`;
}

export function registerDeployAccessActions(
  app: { action(pattern: RegExp, handler: (args: any) => Promise<void>): void },
  deps: { core: SlackCoreClient; directory: Directory; personaId?: string },
): void {
  app.action(/^(?:deploy_access_|request_bot_access$)/, async ({ ack, body, action, client }) => {
    await ack();
    const parsed = parseBlockAction(action, [...ACTIONS, REQUEST_BOT_ACCESS]);
    const { clickerId, channel, messageTs } = parseInteractionBody(body);
    if (!parsed || !clickerId || !channel || !messageTs) return;
    try {
      const request = parsed.actionId === REQUEST_BOT_ACCESS;
      const bot = deps.personaId;
      if (request && (!bot || !channel.startsWith("D") || parsed.value !== `${bot}:${clickerId}`)) return;
      const actor = await deps.directory.classifyActor(client, clickerId);
      const text =
        request && bot
          ? ((await deps.core.personaAccess(bot, actor, "request")) ?? "I can’t request access to this bot anymore.")
          : await deps.core.decideAppAccess(parsed.value, actor, parsed.actionId === ACTIONS[0]);
      await updateSlackMessage(client, channel, messageTs, text, [
        { type: "section", text: { type: "plain_text", text } },
      ]);
    } catch (error) {
      console.error("[slack] access action failed:", errMessage(error));
      await client.chat
        .postEphemeral({
          channel,
          user: clickerId,
          text:
            parsed.actionId === REQUEST_BOT_ACCESS
              ? "I couldn’t confirm that request. Try the button again."
              : `Couldn't complete that: ${errMessage(error)} You can try the button again.`,
        })
        .catch(swallowAs("slack: app access decision failure", undefined));
    }
  });
}
