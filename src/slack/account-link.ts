import { randomUUID } from "node:crypto";
import { LRUCache } from "lru-cache";
import type { SlackCoreClient } from "../api/slack-core-client.ts";
import { recordAuditInBinding, type AuditEvent, type AuditLog } from "../audit/audit-log.ts";
import type { ReplayDedupe } from "../auth/replay-dedupe.ts";
import { mintSignedPayload, verifySignedPayload } from "../auth/signed-token.ts";
import { orgScope } from "../config.ts";
import type { EnqueueDeliveryInput } from "../delivery/delivery-store.ts";
import type { DirectoryStore } from "../directory/directory-store.ts";
import { canonicalPerson, isTrustedSubject, personIds, personKey, samePerson } from "../directory/person.ts";
import type { IdentityService } from "../identity/identity-service.ts";
import { PrincipalLinkError, type PrincipalLinkService } from "../identity/principal-links.ts";
import { principalDestination, withSlackUnfurlOption } from "../reach/reach.ts";
import type { Tenant } from "../tenants/context.ts";
import { externalOrgId } from "../tenants/external-org.ts";
import type { ActorAssertion, Principal } from "../types.ts";
import { reportFailure, swallow, swallowAs } from "../util/errors.ts";
import { isObj } from "../util/objects.ts";
import { trimTrailingSlashes } from "../util/text.ts";
import type { Directory } from "./directory.ts";
import { updateSlackMessage } from "./messaging.ts";
import { parseBlockAction, parseInteractionBody } from "./payloads.ts";

const OFFER = "slack-account-connect";
const APPROVAL = "slack-account-approve";
const OFFER_TTL_MS = 24 * 60 * 60_000;
const APPROVAL_TTL_MS = 10 * 60_000;
const ACTIONS = ["account_link_connect", "account_link_decline"] as const;

export const SLACK_LINK_NEEDS_ADMIN =
  "These accounts need an administrator's help to connect. Your existing data has not been moved.";

export class AccountLinkRefusal extends Error {}

export interface LinkRefusal {
  status: number;
  error: string;
  message: string;
}

const ALREADY_LINKED: LinkRefusal = {
  status: 409,
  error: "already_linked",
  message: "This Slack identity is connected to another QM account. Ask your administrator for help.",
};

export interface AccountLinkTicket {
  member: string;
  jti: string;
  exp: number;
}

export interface SlackAccountLinks {
  offer(tenant: Tenant, actor: Principal): Promise<void>;
  renew(tenant: Tenant, ticket: AccountLinkTicket): Promise<void>;
  read(tenant: Tenant, token: string, keys: string[]): Promise<AccountLinkTicket | "invalid" | "other_workspace">;
  refusal(member: string, web: string): Promise<LinkRefusal | undefined>;
  ask(ticket: AccountLinkTicket, web: string): Promise<void>;
  decide(value: string, clicker: ActorAssertion, approve: boolean): Promise<string>;
}

export async function linkSlackMember(
  deps: { principalLinks: Pick<PrincipalLinkService, "link">; identity: Pick<IdentityService, "refresh"> },
  audit: (event: Omit<AuditEvent, "at">) => void,
  { member, web, evidence }: { member: string; web: string; evidence: string },
): Promise<LinkRefusal | undefined> {
  if (canonicalPerson(member) !== member) return ALREADY_LINKED;
  await deps.principalLinks.link({ principalId: member, canonicalId: web, evidence, linkedBy: web });
  await deps.identity.refresh(true);
  audit({ principalId: web, action: "principal_link.create", resource: `${member} -> ${web}`, scopeLabel: orgScope() });
  return undefined;
}

export function createSlackAccountLinks(deps: {
  signingSecret: string;
  verificationKeys: string[];
  portalUrl: string;
  trustedIssuer: string;
  boundExternalOrg(tenant: Tenant, issuer: string): Promise<string | undefined>;
  brand(): Promise<string>;
  label(principalId: string): Promise<string>;
  enqueue(input: Pick<EnqueueDeliveryInput, "destination" | "text" | "idempotencyKey">): Promise<unknown>;
  identity: Pick<IdentityService, "refresh" | "classify" | "resolve">;
  directory: Pick<DirectoryStore, "getMany">;
  adminRank(principalId: string): Promise<number>;
  principalLinks: Pick<PrincipalLinkService, "link">;
  replayDedupe: ReplayDedupe;
  auditLog: Pick<AuditLog, "record" | "recordMany">;
}): SlackAccountLinks {
  const considered = new LRUCache<string, true>({ max: 5000 });
  const dm = (member: string) => withSlackUnfurlOption(principalDestination(member, member), false);

  async function send(tenant: Tenant, member: string, idempotencyKey: string): Promise<void> {
    const ticket = await mintSignedPayload(
      { purpose: OFFER, t: tenant.id, member, exp: Date.now() + OFFER_TTL_MS, jti: randomUUID() },
      deps.signingSecret,
    );
    const brand = await deps.brand();
    const url = `${trimTrailingSlashes(deps.portalUrl)}/connect/slack-account/${ticket}`;
    await deps.enqueue({
      destination: dm(member),
      text: `This Slack account isn't connected to a ${brand} web account yet. If you use ${brand} on the web, [connect your account](${url}) so your history, memory and connected apps follow you between Slack and the web. You'll confirm here in Slack before anything changes.`,
      idempotencyKey,
    });
  }

  async function refusal(member: string, web: string): Promise<LinkRefusal | undefined> {
    if (!personIds(web).some(isTrustedSubject))
      return {
        status: 403,
        error: "sign_in_required",
        message: "Sign in with your company account, then open the link again.",
      };
    await deps.identity.refresh(true);
    const active = (id: string) => deps.identity.classify(id).type === "internal";
    if (!active(member) || !active(web))
      return {
        status: 403,
        error: "inactive_account",
        message: "An account is inactive. Ask your administrator for help.",
      };
    if (canonicalPerson(member) !== member) return ALREADY_LINKED;
    const mine = [...(await deps.directory.getMany(personIds(web))).values()][0];
    if (mine)
      return {
        status: 409,
        error: "already_connected",
        message: `Your account is already connected to the Slack account ${mine.displayName}.`,
      };
    if ((await deps.adminRank(member)) > (await deps.adminRank(web)))
      return { status: 409, error: "needs_admin", message: SLACK_LINK_NEEDS_ADMIN };
    return undefined;
  }

  return {
    refusal,
    async offer(tenant, actor) {
      if (actor.type !== "internal" || personIds(actor.id).some(isTrustedSubject)) return;
      const person = personKey(actor.id);
      const key = `${tenant.id}:${person}`;
      if (considered.has(key)) return;
      considered.set(key, true);
      if (!(await deps.boundExternalOrg(tenant, deps.trustedIssuer))) return;
      await send(tenant, actor.id, `${OFFER}:${person}`);
    },
    renew: (tenant, ticket) => send(tenant, ticket.member, `${OFFER}:${ticket.jti}`),
    async read(tenant, token, keys) {
      const claims = await verifySignedPayload(token, keys);
      if (
        !isObj(claims) ||
        claims.purpose !== OFFER ||
        typeof claims.member !== "string" ||
        typeof claims.jti !== "string" ||
        typeof claims.exp !== "number"
      )
        return "invalid";
      if (claims.t !== tenant.id) return "other_workspace";
      return { member: claims.member, jti: claims.jti, exp: claims.exp };
    },
    async ask(ticket, web) {
      const accountLink = await mintSignedPayload(
        {
          purpose: APPROVAL,
          org: externalOrgId(),
          member: ticket.member,
          web,
          exp: Date.now() + APPROVAL_TTL_MS,
          jti: randomUUID(),
        },
        deps.signingSecret,
      );
      await deps.enqueue({
        destination: { ...dm(ticket.member), accountLink },
        text: `${await deps.label(web)} asked to connect this Slack account to their ${await deps.brand()} web account. Connect only if that was you.`,
        idempotencyKey: `${APPROVAL}:${ticket.jti}:${personKey(web)}:${Math.floor(Date.now() / APPROVAL_TTL_MS)}`,
      });
    },
    async decide(value, clicker, approve) {
      const claims = await verifySignedPayload(value, deps.verificationKeys);
      if (
        !isObj(claims) ||
        claims.purpose !== APPROVAL ||
        claims.org !== externalOrgId() ||
        typeof claims.member !== "string" ||
        typeof claims.web !== "string" ||
        typeof claims.jti !== "string" ||
        typeof claims.exp !== "number" ||
        claims.exp <= Date.now()
      )
        throw new AccountLinkRefusal("This request has expired. Open the link in the earlier message to ask again.");
      const { member, web } = claims;
      await deps.identity.refresh(true);
      const actor = deps.identity.resolve(clicker);
      if (actor.type !== "internal" || !samePerson(actor.id, member))
        throw new AccountLinkRefusal("Only the owner of this Slack account can answer this.");
      const refused = approve ? await refusal(member, web) : undefined;
      if (refused) throw new AccountLinkRefusal(refused.message);
      if (!(await deps.replayDedupe.claim(`${APPROVAL}:${claims.jti}`, claims.exp)))
        throw new AccountLinkRefusal("This request was already answered.");
      if (!approve) return "Not connected. Nothing was changed.";
      try {
        const linked = await linkSlackMember(
          deps,
          (event) => recordAuditInBinding(deps.auditLog, { at: Date.now(), ...event }),
          { member, web, evidence: `${member} approved in their Slack DM a request made while signed in as ${web}` },
        );
        if (linked) throw new AccountLinkRefusal(linked.message);
      } catch (error) {
        if (!(error instanceof PrincipalLinkError)) throw error;
        swallow("slack account link: refused", error);
        throw new AccountLinkRefusal(SLACK_LINK_NEEDS_ADMIN, { cause: error });
      }
      return `Connected. ${await deps.brand()} now treats this Slack account and your web account as one person, with the same history, memory and connected apps.`;
    },
  };
}

export function accountLinkMessage(
  value: string,
  text: string,
): { text: string; blocks: Array<Record<string, unknown>> } {
  return {
    text,
    blocks: [
      { type: "section", text: { type: "plain_text", text } },
      {
        type: "actions",
        elements: ACTIONS.map((action_id, i) => ({
          type: "button",
          action_id,
          value,
          text: { type: "plain_text", text: i === 0 ? "Connect" : "This wasn't me" },
          ...(i === 0 ? { style: "primary" } : {}),
        })),
      },
    ],
  };
}

export function registerAccountLinkActions(
  app: { action(id: string, handler: (args: any) => Promise<void>): void },
  deps: { core: SlackCoreClient; directory: Directory },
): void {
  for (const id of ACTIONS)
    app.action(id, async ({ ack, body, action, client }) => {
      await ack();
      const parsed = parseBlockAction(action, ACTIONS);
      const { clickerId, channel, messageTs } = parseInteractionBody(body);
      if (!parsed || !clickerId || !channel || !messageTs || !deps.core.decideAccountLink) return;
      try {
        const actor = await deps.directory.classifyActor(client, clickerId);
        const text = await deps.core.decideAccountLink(parsed.value, actor, parsed.actionId === ACTIONS[0]);
        await updateSlackMessage(client, channel, messageTs, text, [
          { type: "section", text: { type: "plain_text", text } },
        ]);
      } catch (error) {
        const refused = error instanceof AccountLinkRefusal;
        if (!refused) reportFailure("slack: account link decision", error);
        await client.chat
          .postEphemeral({
            channel,
            user: clickerId,
            text: refused ? error.message : "Couldn't connect these accounts. Try again in a moment.",
          })
          .catch(swallowAs("slack: account link decision notice", undefined));
      }
    });
}
