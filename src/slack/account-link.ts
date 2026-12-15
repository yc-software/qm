import { randomUUID } from "node:crypto";
import { LRUCache } from "lru-cache";
import { mintSignedPayload, verifySignedPayload } from "../auth/signed-token.ts";
import type { EnqueueDeliveryInput } from "../delivery/delivery-store.ts";
import { isTrustedSubject, personIds, personKey } from "../directory/person.ts";
import { principalDestination, withSlackUnfurlOption } from "../reach/reach.ts";
import type { Tenant } from "../tenants/context.ts";
import type { Principal } from "../types.ts";
import { isObj } from "../util/objects.ts";
import { trimTrailingSlashes } from "../util/text.ts";

const PURPOSE = "slack-account-connect";
const TICKET_TTL_MS = 24 * 60 * 60_000;
const RECHECK_MS = 60 * 60_000;

export interface AccountLinkTicket {
  member: string;
  jti: string;
  exp: number;
}

export interface SlackAccountLinks {
  offer(tenant: Tenant, actor: Principal): Promise<void>;
  renew(tenant: Tenant, ticket: AccountLinkTicket): Promise<void>;
  connected(ticket: AccountLinkTicket): Promise<void>;
  read(tenant: Tenant, token: string, keys: string[]): Promise<AccountLinkTicket | "invalid" | "other_workspace">;
}

export function hasTrustedSignIn(principalId: string): boolean {
  return personIds(principalId).some(isTrustedSubject);
}

export function createSlackAccountLinks(deps: {
  signingSecret: string;
  portalUrl: string;
  trustedIssuer: string;
  boundExternalOrg(tenant: Tenant, issuer: string): Promise<string | undefined>;
  brand(): Promise<string>;
  enqueue(input: Pick<EnqueueDeliveryInput, "destination" | "text" | "idempotencyKey">): Promise<unknown>;
}): SlackAccountLinks {
  const considered = new LRUCache<string, true>({ max: 5000, ttl: RECHECK_MS });
  const dm = (member: string) => withSlackUnfurlOption(principalDestination(member, member), false);

  async function send(tenant: Tenant, member: string, idempotencyKey: string): Promise<void> {
    const ticket = await mintSignedPayload(
      { purpose: PURPOSE, t: tenant.id, member, exp: Date.now() + TICKET_TTL_MS, jti: randomUUID() },
      deps.signingSecret,
    );
    const brand = await deps.brand();
    const url = `${trimTrailingSlashes(deps.portalUrl)}/connect/slack-account/${ticket}`;
    await deps.enqueue({
      destination: dm(member),
      text: `This Slack account isn't connected to a ${brand} web account yet. If you use ${brand} on the web, [connect your account](${url}) so your history, memory and connected apps follow you between Slack and the web. The link is only for you, works once, and expires in 24 hours.`,
      idempotencyKey,
    });
  }

  return {
    async offer(tenant, actor) {
      if (actor.type !== "internal" || hasTrustedSignIn(actor.id)) return;
      const person = personKey(actor.id);
      const key = `${tenant.id}:${person}`;
      if (considered.has(key)) return;
      considered.set(key, true);
      if (!(await deps.boundExternalOrg(tenant, deps.trustedIssuer))) return;
      await send(tenant, actor.id, `${PURPOSE}:${person}`);
    },
    renew: (tenant, ticket) => send(tenant, ticket.member, `${PURPOSE}:${ticket.jti}`),
    async connected(ticket) {
      const brand = await deps.brand();
      await deps.enqueue({
        destination: dm(ticket.member),
        text: `Connected. ${brand} now treats this Slack account and your web account as one person, with the same history, memory and connected apps. If you didn't do this, tell an administrator.`,
        idempotencyKey: `${PURPOSE}:done:${ticket.jti}`,
      });
    },
    async read(tenant, token, keys) {
      const claims = await verifySignedPayload(token, keys);
      if (
        !isObj(claims) ||
        claims.purpose !== PURPOSE ||
        typeof claims.member !== "string" ||
        typeof claims.jti !== "string" ||
        typeof claims.exp !== "number"
      )
        return "invalid";
      if (claims.t !== tenant.id) return "other_workspace";
      return { member: claims.member, jti: claims.jti, exp: claims.exp };
    },
  };
}
