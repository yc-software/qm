import type { App } from "../../api/app-types.ts";
import { canonicalPerson } from "../../directory/person.ts";
import { inTenant } from "../../tenants/claim.ts";
import type { Destination, TurnResult } from "../../types.ts";
import { constantTimeEqual } from "../../util/crypto.ts";
import { errMessage } from "../../util/errors.ts";
import { IMESSAGE, imessageRef, senderPrincipal, type MessagingProvider, type WebhookRequest } from "./provider.ts";

type Outcome = { status: number; body: Record<string, unknown> };

export function createIMessageInbound(deps: {
  provider: MessagingProvider;
  webhookSecret: string;
  tenant: () => string | undefined;
  app: Pick<App, "turn">;
  unansweredReply: (result: TurnResult, destination: Destination, idempotencyKey: string) => Promise<void>;
}) {
  return async function handle(req: WebhookRequest & { rawBody: string }): Promise<Outcome> {
    if (!constantTimeEqual(deps.provider.presentedSecret(req) ?? "", deps.webhookSecret)) {
      console.log(`[${IMESSAGE}] refusing a webhook: its secret does not match IMESSAGE_WEBHOOK_SECRET`);
      return { status: 401, body: { error: "unauthorized" } };
    }
    let body: unknown;
    try {
      body = JSON.parse(req.rawBody);
    } catch (e) {
      return { status: 400, body: { error: "invalid_json", detail: errMessage(e) } };
    }
    const message = deps.provider.inbound(body);
    if (typeof message === "string") {
      console.log(`[${IMESSAGE}] ignoring a webhook: ${message}`);
      return { status: 200, body: { ok: true, ignored: message } };
    }
    const tenant = deps.tenant();
    if (!tenant) return { status: 404, body: { error: "no_workspace" } };
    return inTenant(tenant, async () => {
      const principal = senderPrincipal(message.sender);
      if (canonicalPerson(principal) === principal) {
        console.log(`[${IMESSAGE}] ignoring message ${message.id}: ${principal} is not linked to a person`);
        return { status: 200, body: { ok: true, ignored: "unlinked_sender" } };
      }
      const target = imessageRef(message);
      const actor = { externalId: principal };
      const result = await deps.app.turn({
        surface: IMESSAGE,
        actor,
        surfaceOrigin: {
          author: { surface: IMESSAGE, account: message.line, id: principal },
          workspace: message.line,
          audience: "internal",
        },
        conversation: { kind: "dm", threadRef: target, audience: [actor] },
        deliveryTarget: target,
        text: message.text,
        origin: { kind: "human", messageTs: message.id },
        async: true,
        redeliveryKey: `${IMESSAGE}:${message.id}`,
      });
      if (!result.runId)
        await deps.unansweredReply(result, { type: IMESSAGE, target }, `notice:${IMESSAGE}:${message.id}`);
      return { status: 200, body: { ok: true } };
    });
  };
}
