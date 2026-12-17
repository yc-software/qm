import { randomUUID } from "node:crypto";
import { LRUCache } from "lru-cache";
import type { AdminGrant } from "../admin/admin-grant-store.ts";
import { linkRaisesAdmin } from "../admin/admin-service.ts";
import type { SlackCoreClient } from "../api/slack-core-client.ts";
import { recordAuditInBinding, type AuditEvent, type AuditLog } from "../audit/audit-log.ts";
import { mintSignedPayload, verifySignedPayload } from "../auth/signed-token.ts";
import { orgScope } from "../config.ts";
import type { EnqueueDeliveryInput } from "../delivery/delivery-store.ts";
import type { DirectoryStore } from "../directory/directory-store.ts";
import { canonicalPerson, isTrustedSubject, personIds, personKey, samePerson } from "../directory/person.ts";
import type { IdempotencyStore } from "../idempotency/idempotency-store.ts";
import type { IdentityService } from "../identity/identity-service.ts";
import { PrincipalLinkError, type PrincipalLinkService } from "../identity/principal-links.ts";
import { isSessionTurn } from "../core/turn-origin.ts";
import { principalDestination, withSlackUnfurlOption } from "../reach/reach.ts";
import { turnSurface, type CoreTurnBody } from "../surfaces/turn-flow.ts";
import { externalOrgId } from "../tenants/external-org.ts";
import type { ActorAssertion, Delivery } from "../types.ts";
import { reportFailure, reportFailureAs, swallow } from "../util/errors.ts";
import { isObj } from "../util/objects.ts";
import { trimTrailingSlashes } from "../util/text.ts";
import { parseDeliveryTarget } from "./delivery.ts";
import { parseBlockAction, parseInteractionBody } from "./payloads.ts";
import type { TurnCore } from "../surfaces/turn-flow.ts";
import type { Directory } from "./directory.ts";

const OFFER = "slack-account-connect";
const DAY_MS = 24 * 60 * 60_000;
const ACTIONS = ["account_link_open", "account_link_dismiss"] as const;

class AccountLinkRefusal extends Error {}

export interface LinkRefusal {
  status: number;
  error: string;
  message: string;
}

export const SLACK_LINK_NEEDS_ADMIN: LinkRefusal = {
  status: 409,
  error: "needs_admin",
  message: "These accounts need an administrator's help to connect. Your existing data has not been moved.",
};

interface LinkDeps {
  identity: Pick<IdentityService, "refresh" | "classify" | "isInternal">;
  principalLinks: Pick<PrincipalLinkService, "link">;
}

function ineligible(identity: LinkDeps["identity"], member: string, web: string): LinkRefusal | undefined {
  if (![member, web].every((id) => identity.isInternal(identity.classify(id))))
    return {
      status: 403,
      error: "inactive_account",
      message: "An account is inactive. Ask your administrator for help.",
    };
  if (canonicalPerson(member) !== member)
    return {
      status: 409,
      error: "already_linked",
      message: "This Slack identity is connected to another QM account. Ask your administrator for help.",
    };
  return undefined;
}

export async function linkSlackMember(
  deps: LinkDeps,
  audit: (event: Omit<AuditEvent, "at">) => void,
  { member, web, evidence }: { member: string; web: string; evidence: string },
): Promise<LinkRefusal | undefined> {
  const refusal = ineligible(deps.identity, member, web);
  if (refusal) return refusal;
  await deps.principalLinks.link({ principalId: member, canonicalId: web, evidence, linkedBy: web });
  await deps.identity.refresh(true);
  audit({ principalId: web, action: "principal_link.create", resource: `${member} -> ${web}`, scopeLabel: orgScope() });
  return undefined;
}

export interface AccountLinkOffer {
  text: string;
  button: string;
  ticket: string;
  url: string;
}

export interface AccountLinkTicket {
  member: string;
  jti: string;
}

export interface SlackAccountLinks {
  offer(turn: CoreTurnBody): Promise<AccountLinkOffer | undefined>;
  answer(ticket: string, clicker: ActorAssertion, open: boolean): Promise<void>;
  read(token: string): Promise<AccountLinkTicket | "invalid" | "other_workspace" | "expired">;
  refusal(member: string, web: string): Promise<LinkRefusal | undefined>;
  connect(ticket: AccountLinkTicket, web: string): Promise<LinkRefusal | undefined>;
  undo(member: string, web: string): Promise<boolean>;
}

export function createSlackAccountLinks(
  deps: LinkDeps & {
    signingSecret: string;
    verificationKeys: string[];
    portalUrl: string;
    trustedIssuer: string;
    boundExternalOrg(issuer: string): Promise<string | undefined>;
    brand(): Promise<string>;
    label(principalId: string): Promise<string>;
    enqueue(input: Pick<EnqueueDeliveryInput, "destination" | "text" | "idempotencyKey">): Promise<Delivery>;
    identity: Pick<IdentityService, "refresh" | "classify" | "isInternal" | "resolve" | "externalMember">;
    principalLinks: Pick<PrincipalLinkService, "link" | "unlink">;
    directory: Pick<DirectoryStore, "getMany">;
    adminGrants(): Promise<readonly AdminGrant[]>;
    idempotency: IdempotencyStore;
    auditLog: Pick<AuditLog, "record" | "recordMany">;
  },
): SlackAccountLinks {
  const offered = new LRUCache<string, true>({ max: 5000 });
  const dismissed = (member: string) => `${OFFER}:dismissed:${personKey(member)}`;
  const opened = (jti: string) => `${OFFER}:opened:${jti}`;
  const record = (event: Omit<AuditEvent, "at">) => recordAuditInBinding(deps.auditLog, { at: Date.now(), ...event });

  async function unavailable(member: string, web: string): Promise<LinkRefusal | undefined> {
    if (!personIds(web).some(isTrustedSubject))
      return {
        status: 403,
        error: "sign_in_required",
        message: "Sign in with your company account, then open the link again.",
      };
    const mine = [...(await deps.directory.getMany(personIds(web))).values()][0];
    if (mine)
      return {
        status: 409,
        error: "already_connected",
        message: `Your account already belongs to the workspace member ${mine.displayName}. Ask your administrator for help.`,
      };
    const grants = await deps.adminGrants();
    return linkRaisesAdmin(grants, member, web) || linkRaisesAdmin(grants, web, member)
      ? SLACK_LINK_NEEDS_ADMIN
      : undefined;
  }

  async function claims(token: string) {
    const c = await verifySignedPayload(token, deps.verificationKeys);
    if (
      !isObj(c) ||
      c.purpose !== OFFER ||
      typeof c.member !== "string" ||
      typeof c.jti !== "string" ||
      typeof c.exp !== "number"
    )
      return "invalid" as const;
    if (c.org !== externalOrgId()) return "other_workspace" as const;
    return c.exp <= Date.now() ? ("expired" as const) : { member: c.member, jti: c.jti };
  }

  return {
    async refusal(member, web) {
      await deps.identity.refresh();
      return ineligible(deps.identity, member, web) ?? unavailable(member, web);
    },
    async offer(turn) {
      if (
        turnSurface(turn) !== "slack" ||
        turn.origin?.kind !== "human" ||
        turn.surfaceOrigin?.audience === "external" ||
        isSessionTurn(turn) ||
        turn.approval ||
        turn.botActor
      )
        return undefined;
      const actor = deps.identity.resolve(turn.actor);
      if (
        !deps.identity.isInternal(actor) ||
        personIds(actor.id).some(isTrustedSubject) ||
        deps.identity.externalMember(actor.id)
      )
        return undefined;
      const org = externalOrgId();
      const slot = `${OFFER}:${org}:${personKey(actor.id)}:${Math.floor(Date.now() / DAY_MS)}`;
      if (offered.has(slot)) return undefined;
      offered.set(slot, true);
      if (!(await deps.boundExternalOrg(deps.trustedIssuer))) return undefined;
      if (await deps.idempotency.committed(dismissed(actor.id))) return undefined;
      if (!(await deps.idempotency.once(slot, async () => {}))) return undefined;
      const ticket = await mintSignedPayload(
        { purpose: OFFER, org, member: actor.id, jti: randomUUID(), exp: Date.now() + DAY_MS },
        deps.signingSecret,
      );
      const brand = await deps.brand();
      return {
        text: `Welcome to ${brand}! Sign in on the web to manage your connected apps, scheduled tasks and memory.`,
        button: `Sign in to ${brand}`,
        ticket,
        url: `${trimTrailingSlashes(deps.portalUrl)}/connect/slack-account/${ticket}`,
      };
    },
    async answer(token, clicker, open) {
      const ticket = await claims(token);
      if (typeof ticket === "string") return swallow("slack account link: click ignored", new Error(ticket));
      await deps.identity.refresh();
      if (!samePerson(deps.identity.resolve(clicker).id, ticket.member))
        return swallow("slack account link: click ignored", new Error("clicked by another member"));
      await deps.idempotency.once(open ? opened(ticket.jti) : dismissed(ticket.member), async () => {});
    },
    read: claims,
    async connect({ member, jti }, web) {
      await deps.identity.refresh();
      if (!(await deps.idempotency.committed(opened(jti))))
        return {
          status: 403,
          error: "not_opened",
          message: "Open this link with the Sign in button in Slack.",
        };
      let refused: LinkRefusal | undefined;
      const fresh = await deps.idempotency
        .once(`${OFFER}:used:${jti}`, async () => {
          refused = samePerson(member, web)
            ? undefined
            : (ineligible(deps.identity, member, web) ??
              (await unavailable(member, web)) ??
              (await linkSlackMember(deps, record, {
                member,
                web,
                evidence: `${member} opened a sign-in link from Slack and confirmed while signed in as ${web}`,
              }).catch((error: unknown) => {
                if (!(error instanceof PrincipalLinkError)) throw error;
                swallow("slack account link: refused", error);
                return SLACK_LINK_NEEDS_ADMIN;
              })));
          if (refused) throw new AccountLinkRefusal(refused.message);
          await deps.enqueue({
            destination: withSlackUnfurlOption(principalDestination(member, member), false),
            text: `Your Slack account is now connected to ${await deps.brand()} on the web as ${await deps.label(web)}. If that wasn't you, ask your administrator to disconnect it.`,
            idempotencyKey: `${OFFER}:connected:${jti}`,
          });
        })
        .catch((error: unknown) => {
          if (error instanceof AccountLinkRefusal) return false;
          throw error;
        });
      if (refused) return refused;
      if (!fresh && !samePerson(member, web))
        return {
          status: 409,
          error: "used",
          message: "This link was already used.",
        };
      return undefined;
    },
    async undo(member, web) {
      if (canonicalPerson(member) !== canonicalPerson(web) || member === canonicalPerson(member)) return false;
      await deps.principalLinks.unlink(member);
      await deps.identity.refresh(true);
      record({
        principalId: web,
        action: "principal_link.delete",
        resource: `${member} -> ${web}`,
        scopeLabel: orgScope(),
      });
      return true;
    },
  };
}

export function withAccountLinkOffer(core: SlackCoreClient, client: () => any): TurnCore {
  return {
    submitTurn(body) {
      const author = body.surfaceOrigin?.author;
      if (core.offerAccountLink && body.deliveryTarget && author?.surface === "slack") {
        const { channel, threadTs } = parseDeliveryTarget(body.deliveryTarget);
        void core
          .offerAccountLink(body)
          .then((offer) =>
            offer
              ? client().chat.postEphemeral({
                  channel,
                  user: author.id,
                  ...(threadTs ? { thread_ts: threadTs } : {}),
                  text: offer.text,
                  blocks: [
                    { type: "section", text: { type: "plain_text", text: offer.text } },
                    {
                      type: "actions",
                      elements: [
                        {
                          type: "button",
                          action_id: ACTIONS[0],
                          value: offer.ticket,
                          url: offer.url,
                          style: "primary",
                          text: { type: "plain_text", text: offer.button },
                        },
                        {
                          type: "button",
                          action_id: ACTIONS[1],
                          value: offer.ticket,
                          text: { type: "plain_text", text: "Not now" },
                        },
                      ],
                    },
                  ],
                })
              : undefined,
          )
          .catch(reportFailureAs("slack: account link offer", undefined));
      }
      return core.submitTurn(body);
    },
    waitRun: (runId, hooks) => core.waitRun(runId, hooks),
    ackRunDelivery: (runId) => core.ackRunDelivery(runId),
  };
}

export function registerAccountLinkActions(
  app: { action(id: string, handler: (args: any) => Promise<void>): void },
  deps: { core: SlackCoreClient; directory: Directory },
): void {
  const answer = deps.core.answerAccountLinkOffer;
  if (!answer) return;
  for (const id of ACTIONS)
    app.action(id, async ({ ack, body, action, client, respond }) => {
      await ack();
      const parsed = parseBlockAction(action, ACTIONS);
      const { clickerId } = parseInteractionBody(body);
      if (!parsed || !clickerId) return;
      const open = parsed.actionId === ACTIONS[0];
      try {
        await answer(parsed.value, await deps.directory.classifyActor(client, clickerId), open);
        if (!open) await respond({ delete_original: true });
      } catch (error) {
        reportFailure("slack: account link offer answer", error);
      }
    });
}
