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
import { reportFailure, swallow } from "../util/errors.ts";
import { isObj } from "../util/objects.ts";
import { trimTrailingSlashes } from "../util/text.ts";
import { decisionCardMessage, registerDecisionCard, type DecisionCard } from "./decision-card.ts";
import type { Directory } from "./directory.ts";

const OFFER = "slack-account-connect";
const APPROVAL = "slack-account-approve";
const APPROVAL_TTL_MS = 10 * 60_000;
const CARD: DecisionCard = {
  actions: ["account_link_connect", "account_link_decline"],
  labels: ["Connect", "This wasn't me"],
};

export class AccountLinkRefusal extends Error {}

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

export interface SlackAccountLinks {
  offer(turn: CoreTurnBody): Promise<void>;
  read(token: string): Promise<{ member: string } | "invalid" | "other_workspace">;
  refusal(member: string, web: string): Promise<LinkRefusal | undefined>;
  ask(member: string, web: string): Promise<boolean>;
  decide(value: string, clicker: ActorAssertion, approve: boolean): Promise<string>;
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
    directory: Pick<DirectoryStore, "getMany">;
    adminGrants(): Promise<readonly AdminGrant[]>;
    idempotency: IdempotencyStore;
    auditLog: Pick<AuditLog, "record" | "recordMany">;
  },
): SlackAccountLinks {
  const considered = new LRUCache<string, true>({ max: 5000 });
  const dm = (member: string) => withSlackUnfurlOption(principalDestination(member, member), false);
  const declined = (member: string, web: string) => `${APPROVAL}:declined:${personKey(member)}:${personKey(web)}`;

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
        message: `Your account is already connected to the Slack account ${mine.displayName}.`,
      };
    if (await deps.idempotency.committed(declined(member, web)))
      return {
        status: 409,
        error: "declined",
        message:
          "The owner of that Slack account answered that this request wasn't theirs. Ask your administrator if these accounts should be connected.",
      };
    return linkRaisesAdmin(await deps.adminGrants(), member, web) ? SLACK_LINK_NEEDS_ADMIN : undefined;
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
        return;
      const actor = deps.identity.resolve(turn.actor);
      if (
        !deps.identity.isInternal(actor) ||
        personIds(actor.id).some(isTrustedSubject) ||
        deps.identity.externalMember(actor.id)
      )
        return;
      const org = externalOrgId();
      const person = personKey(actor.id);
      if (considered.has(`${org}:${person}`)) return;
      if (await deps.boundExternalOrg(deps.trustedIssuer)) {
        const ticket = await mintSignedPayload({ purpose: OFFER, org, member: actor.id }, deps.signingSecret);
        const brand = await deps.brand();
        const url = `${trimTrailingSlashes(deps.portalUrl)}/connect/slack-account/${ticket}`;
        await deps.enqueue({
          destination: dm(actor.id),
          text: `Use ${brand} on the web with a different sign-in? [Connect your account](${url}) and your history, memory and connected apps will follow you between Slack and the web. You'll confirm here in Slack before anything changes.`,
          idempotencyKey: `${OFFER}:${person}`,
        });
      }
      considered.set(`${org}:${person}`, true);
    },
    async read(token) {
      const claims = await verifySignedPayload(token, deps.verificationKeys);
      if (!isObj(claims) || claims.purpose !== OFFER || typeof claims.member !== "string") return "invalid";
      return claims.org === externalOrgId() ? { member: claims.member } : "other_workspace";
    },
    async ask(member, web) {
      const accountLink = await mintSignedPayload(
        { purpose: APPROVAL, org: externalOrgId(), member, web, exp: Date.now() + APPROVAL_TTL_MS, jti: randomUUID() },
        deps.signingSecret,
      );
      const text = `${await deps.label(web)} asked to connect this Slack account to their ${await deps.brand()} web account. Connect only if that was you.`;
      const pair = `${APPROVAL}:${personKey(member)}:${personKey(web)}`;
      let idempotencyKey = `${pair}:${Math.floor(Date.now() / APPROVAL_TTL_MS)}`;
      for (;;) {
        const posted = await deps.enqueue({ destination: { ...dm(member), accountLink }, text, idempotencyKey });
        const waiting = posted.destination.accountLink;
        if (waiting === accountLink) return true;
        const earlier = waiting && (await verifySignedPayload(waiting, deps.verificationKeys));
        if (!isObj(earlier) || typeof earlier.jti !== "string") return false;
        if (!(await deps.idempotency.committed(`${APPROVAL}:${earlier.jti}`))) return false;
        idempotencyKey = `${pair}:${earlier.jti}`;
      }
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
        typeof claims.exp !== "number"
      )
        throw new AccountLinkRefusal("This request isn't valid.");
      const { member, web } = claims;
      await deps.identity.refresh(true);
      const actor = deps.identity.resolve(clicker);
      if (!deps.identity.isInternal(actor) || !samePerson(actor.id, member))
        throw new AccountLinkRefusal("Only the owner of this Slack account can answer this.");
      const expired = claims.exp <= Date.now();
      const answered = await deps.idempotency.once(`${APPROVAL}:${claims.jti}`, async () => {
        if (!approve) return void (await deps.idempotency.once(declined(member, web), async () => {}));
        if (expired) return;
        const refused =
          (await unavailable(member, web)) ??
          (await linkSlackMember(deps, (event) => recordAuditInBinding(deps.auditLog, { at: Date.now(), ...event }), {
            member,
            web,
            evidence: `${member} approved in their Slack DM a request made while signed in as ${web}`,
          }).catch((error: unknown) => {
            if (!(error instanceof PrincipalLinkError)) throw error;
            swallow("slack account link: refused", error);
            return SLACK_LINK_NEEDS_ADMIN;
          }));
        if (refused) throw new AccountLinkRefusal(refused.message);
      });
      if (!answered) throw new AccountLinkRefusal("This request was already answered.");
      if (!approve)
        return "Not connected. Nothing was changed, and further requests from that account will be refused.";
      if (expired)
        return "This request expired before it was answered, so nothing was changed. Open the link in the earlier message to ask again.";
      return `Connected. ${await deps.brand()} now treats this Slack account and your web account as one person, with the same history, memory and connected apps.`;
    },
  };
}

export function accountLinkMessage(value: string, text: string): ReturnType<typeof decisionCardMessage> {
  return decisionCardMessage(CARD, value, text);
}

export function registerAccountLinkActions(
  app: Parameters<typeof registerDecisionCard>[0],
  deps: { core: SlackCoreClient; directory: Directory },
): void {
  const decide = deps.core.decideAccountLink;
  if (!decide) return;
  registerDecisionCard(app, CARD, {
    directory: deps.directory,
    decide,
    failure(error) {
      if (error instanceof AccountLinkRefusal) return error.message;
      reportFailure("slack: account link decision", error);
      return "Couldn't connect these accounts. Try again in a moment.";
    },
  });
}
