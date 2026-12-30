import type { CapabilityClaims } from "../auth/capability-token.ts";
import { selfReadAudience } from "../auth/self-read-audience.ts";
import { botLimited, type RunStore } from "../runs/run-store.ts";
import { personSpokeTurn } from "../core/turn-origin.ts";
import type { DeployGitAccess } from "../deploy/access-token.ts";
import { canonicalJson } from "../../cli/src/canonical-json.ts";
import { appTransferPolicy, type DeployAccessErrorCode } from "../deploy/deploy-service.ts";
import type { App } from "./app.ts";
import type { SignOffStep } from "../tools/sign-off.ts";
import type { AppInvitation } from "../deploy/email-access.ts";
import { validEmail } from "../identity/external-members.ts";
import { swallowAs } from "../util/errors.ts";
import { orgId as configOrgId } from "../config.ts";
import {
  canonicalScopeId,
  isSharedScope,
  parseScopeId,
  scopeId,
  scopeLabel,
  type Permission,
  type ScopeId,
  type ScopeKind,
} from "../types.ts";
import type { ResourceKind } from "../acl/resource-ref.ts";
import type { DirectoryMember, RecipientResolution } from "../directory/directory-store.ts";

export const SHARED_SKILL_REFUSAL =
  "a skill in a shared scope can only be changed on a turn that carries a person's authority";

export function isMultiMemberSkillScope(scope: ScopeId): boolean {
  return isSharedScope(scope) || parseScopeId(scope).kind === "team";
}

const AUTHOR_PUBLISHED_SKILL_KINDS: Record<ScopeKind, boolean> = {
  personal: true,
  channel: true,
  group: true,
  persona: true,
  org: false,
  team: false,
};

export function authorPublishesSkill(scope: ScopeId): boolean {
  const { kind } = parseScopeId(scope);
  return kind !== null && AUTHOR_PUBLISHED_SKILL_KINDS[kind];
}

export interface SkillEditor {
  personAuthority?: boolean;
  botActor?: boolean;
}

export function sharedSkillRefused(homeScope: ScopeId, editor: SkillEditor | undefined): boolean {
  return isMultiMemberSkillScope(homeScope) && !carriesPersonAuthority(editor);
}

export function carriesPersonAuthority(c: { personAuthority?: boolean; botActor?: boolean } | undefined): boolean {
  return c?.botActor !== true && c?.personAuthority === true;
}

export function publisherAuthority(claims: CapabilityClaims | undefined): boolean {
  return (
    !!claims &&
    carriesPersonAuthority(claims) &&
    !claims.ephemeral &&
    !claims.deployment &&
    selfReadAudience(claims, claims.actorId).inOwnPrivate
  );
}

export async function activePublisherRun(
  runs: RunStore,
  binding: NonNullable<DeployGitAccess["publisherRun"]>,
  actor: string | undefined,
): Promise<boolean> {
  const run = await runs.get(binding.id);
  return (
    !!run &&
    run.status === "running" &&
    !!run.leaseToken &&
    (run.leaseExpiresAt ?? 0) > Date.now() &&
    run.attempts === binding.attempt &&
    run.request.actor.id === actor &&
    !botLimited(run) &&
    personSpokeTurn(run.request, run.request.conversation.kind)
  );
}

export const ARTIFACT_TYPES = ["file", "skill", "deploy", "cron", "meeting"] as const;
export type ArtifactType = (typeof ARTIFACT_TYPES)[number] & ResourceKind;

export const ARTIFACT_NOUN: Record<ArtifactType, string> = {
  file: "file",
  skill: "skill",
  deploy: "app",
  cron: "cron",
  meeting: "meeting",
};

export function isArtifactType(s: string): s is ArtifactType {
  return (ARTIFACT_TYPES as readonly string[]).includes(s);
}

export type ResolvedShareTarget =
  | { kind: "ok"; scope: ScopeId; label: string }
  | { kind: "none" }
  | { kind: "ambiguous"; candidates: Array<{ principalId: string; displayName: string }> }
  | { kind: "invalid"; message: string };

export async function resolveShareTarget(
  app: {
    resolveRecipient(recipient: string): Promise<RecipientResolution>;
    directoryMember(principalId: string): Promise<DirectoryMember | null>;
  },
  input: { scope?: string; recipient?: string; email?: string },
  hints: { invalidScope: (scope: string) => string; targetRequired: string; allowEmail?: boolean },
): Promise<ResolvedShareTarget> {
  if (input.email !== undefined) {
    if (!hints.allowEmail) return { kind: "invalid", message: "email grants are only supported for app sharing" };
    if (input.scope !== undefined || input.recipient !== undefined)
      return { kind: "invalid", message: "pass only one of email, scope, or recipient" };
    const email = input.email.trim().toLowerCase();
    if (!validEmail(email)) return { kind: "invalid", message: "a valid email address is required" };
    return { kind: "ok", scope: scopeId("personal", email), label: email };
  }
  const scope = (input.scope ?? "").trim();
  const recipient = (input.recipient ?? "").trim();
  if (scope && recipient) return { kind: "invalid", message: "pass either scope or recipient, not both" };
  if (scope) {
    if (scope === "org") return { kind: "ok", scope: scopeId("org", configOrgId()), label: "everyone in the org" };
    const { kind, ref } = parseScopeId(scope);
    if (kind === null) return { kind: "invalid", message: hints.invalidScope(scope) };
    const person =
      kind === "personal" ? await app.directoryMember(ref).catch(swallowAs(`share target name ${scope}`, null)) : null;
    return { kind: "ok", scope: canonicalScopeId(scope), label: person?.displayName ?? scopeLabel(scope) };
  }
  if (recipient) {
    const r = await app.resolveRecipient(recipient);
    if (r.kind === "none") return { kind: "none" };
    if (r.kind === "ambiguous")
      return {
        kind: "ambiguous",
        candidates: r.candidates.map((c) => ({ principalId: c.principalId, displayName: c.displayName })),
      };
    return { kind: "ok", scope: scopeId("personal", r.member.principalId), label: r.member.displayName };
  }
  return { kind: "invalid", message: hints.targetRequired };
}

export function splitToScope(toScope: string): { scope: string } | { recipient: string } {
  const t = toScope.trim();
  return t === "org" || parseScopeId(t).kind !== null ? { scope: t } : { recipient: t };
}

export interface ArtifactHome {
  id: string;
  createdInScope?: ScopeId;
  ownerScopeId: ScopeId;
  createdBy: string;
  grantRef: string;
  name?: string;
}

export interface ShareArtifactRequest {
  type: ArtifactType;
  id: string;
  scope?: string;
  recipient?: string;
  email?: string;
  permission?: Permission | "none";
  move?: boolean;
  notify?: boolean;
}

export interface ShareAccess {
  scope: ScopeId;
  permission: Permission;
  status?: "pending" | "on" | "edited";
}

export interface ShareOffers {
  org: boolean;
  manage: boolean;
  email: boolean;
  public: boolean;
}

export function shareOffers(type: ArtifactType, home: ArtifactHome, canSetPublic = false): ShareOffers {
  return {
    org: type !== "skill",
    manage: type !== "meeting" && (type !== "cron" || !home.ownerScopeId.startsWith("personal:")),
    email: type === "deploy",
    public: type === "deploy" && canSetPublic,
  };
}

export type ShareAccessResult =
  | { ok: true; type: ArtifactType; id: string; owner: ScopeId; offers: ShareOffers; access: ShareAccess[] }
  | { ok: false; code: "not_found" | "forbidden"; message: string };

export type ShareArtifactResult =
  | {
      ok: true;
      verb: "share" | "unshare" | "move" | "promote";
      type: ArtifactType;
      id: string;
      target: { scope: ScopeId; label: string };
      permission: Permission;
      invitation?: AppInvitation;
      copy?: { id: string; enabled: boolean; existed: boolean; note?: string };
    }
  | {
      ok: false;
      code:
        | "bad_request"
        | "recipient_not_found"
        | "ambiguous_recipient"
        | "share_failed"
        | "approval_required"
        | DeployAccessErrorCode;
      message: string;
      candidates?: Array<{ id: string; label: string }>;
    };

export async function shareSignOff(
  app: Pick<App, "channelName">,
  req: ShareArtifactRequest,
  home: ArtifactHome,
  toScope: ScopeId,
  label: string,
  permission: Permission,
  orgSkillCede: boolean,
): Promise<SignOffStep> {
  const noun = ARTIFACT_NOUN[req.type];
  const artifact = {
    artifact: `${noun} ${home.name || home.id}`,
    from: scopeLabel(home.ownerScopeId),
    to: scopeLabel(toScope),
  };
  let decision: typeof artifact &
    (
      | { operation: "promote"; rights: "publish or replace org-owned copy" }
      | ({ operation: "move" } & ReturnType<typeof appTransferPolicy>["disclosure"])
      | { operation: "share"; rights: Permission; notify: boolean; invite?: string }
    );
  if (orgSkillCede) decision = { ...artifact, operation: "promote", rights: "publish or replace org-owned copy" };
  else if (req.move)
    decision = {
      ...artifact,
      operation: "move",
      ...appTransferPolicy(home, toScope).disclosure,
    };
  else
    decision = {
      ...artifact,
      operation: "share",
      rights: permission,
      notify: req.notify !== false,
      ...(req.email && permission === "read" ? { invite: req.email } : {}),
    };
  const summary = orgSkillCede
    ? `Promote ${decision.artifact} org-wide`
    : await shareSummary(app, req, home, toScope, label);
  const key = `share:${canonicalJson([req, home.id, home.ownerScopeId, toScope, decision])}`;
  return { summary, key, decision };
}

async function shareSummary(
  app: Pick<App, "channelName">,
  req: ShareArtifactRequest,
  home: ArtifactHome,
  toScope: ScopeId,
  label: string,
): Promise<string> {
  const subject = `${ARTIFACT_NOUN[req.type]} ${home.name ? JSON.stringify(home.name) : home.id}`;
  const { kind, ref } = parseScopeId(toScope);
  const audience =
    kind === "channel" || kind === "group"
      ? ((await app.channelName(ref).catch(swallowAs(`share card channel name ${toScope}`, undefined))) ?? label)
      : label;
  return `${req.move ? "Move" : "Share"} ${subject} ${req.move ? "to" : "with"} ${audience}`;
}
