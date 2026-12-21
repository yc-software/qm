import { samePerson } from "../../directory/person.ts";
import type { PersonaAccessEntry } from "../../personas/persona-store.ts";
import { resolveBranding } from "../../resolution/branding.ts";
import { parseScopeId, type ScopeId } from "../../types.ts";
import { swallowAs } from "../../util/errors.ts";
import { actionApproved } from "../action-approval.ts";
import { sendJson } from "../http.ts";
import { viewerScopeLabels } from "./directory.ts";
import type { ApiCtx } from "./route.ts";
import { isObj, orgScope } from "./shared.ts";

export async function labelPersonaAccess<T extends { scopeId: string }>(
  ctx: ApiCtx,
  viewer: string,
  grants: readonly T[],
): Promise<Array<T & { label: string | undefined }>> {
  const { labels, names } = await viewerScopeLabels(
    ctx,
    viewer,
    grants.map((grant) => grant.scopeId),
  );
  return grants.map((grant) => {
    const { kind } = parseScopeId(grant.scopeId);
    if (kind === "channel") return { ...grant, label: labels[grant.scopeId] };
    if (kind === "team")
      return { ...grant, label: labels[grant.scopeId] !== grant.scopeId ? labels[grant.scopeId] : undefined };
    if (kind === "personal") return { ...grant, label: names[grant.scopeId] };
    return { ...grant, label: undefined };
  });
}

async function credentialExposure(ctx: ApiCtx, principalId: string, scopes: readonly string[]) {
  let hasOrg = false;
  const channelRefs: string[] = [];
  for (const scope of scopes) {
    const { kind, ref } = parseScopeId(scope);
    if (kind === "org") hasOrg = true;
    else if (kind === "channel" && ref) channelRefs.push(ref);
  }
  const labels = new Map<string, string>();
  const publicChannels: string[] = [];
  const externalChannels: string[] = [];
  const unknownChannels: string[] = [];
  if (channelRefs.length) {
    const visible = await ctx.app
      .directoryChannelsFor(principalId, channelRefs)
      .catch(swallowAs("credential guard: channels", []));
    const byId = new Map(visible.map((ch) => [ch.channelId, ch]));
    for (const ref of channelRefs) {
      const ch = byId.get(ref);
      if (!ch) {
        unknownChannels.push(ref);
        continue;
      }
      labels.set(ref, `#${ch.name || ref}`);
      if (ch.isExternal === true) externalChannels.push(ref);
      if (ch.isPrivate !== true) publicChannels.push(ref);
    }
  }
  return { labels, audience: { hasOrg, publicChannels, externalChannels, unknownChannels } };
}

async function credentialExposureWarning(
  ctx: ApiCtx,
  { labels, audience }: Awaited<ReturnType<typeof credentialExposure>>,
  botName: string,
  services: readonly string[],
  allOwn: boolean,
): Promise<string | null> {
  const { hasOrg, publicChannels, externalChannels, unknownChannels } = audience;
  if (!hasOrg && !publicChannels.length && !externalChannels.length && !unknownChannels.length) return null;
  const branding = await resolveBranding(ctx.deps.config, orgScope(ctx.deps), ctx.deps.brandingDefault);
  const org = branding.orgName?.trim() || "your organization";
  const fmt = new Intl.ListFormat("en", { type: "conjunction" });
  const channels = (refs: string[]) => fmt.format(refs.map((ref) => labels.get(ref) ?? `#${ref}`));
  const uniqueServices = [...new Set(services)];
  const ownerPrefix = allOwn ? "your" : "the attached";
  const credPhrase = `${ownerPrefix} ${fmt.format(uniqueServices)} ${uniqueServices.length === 1 ? "credential" : "credentials"}`;
  if (!hasOrg && !externalChannels.length && !unknownChannels.length)
    return `Anyone in ${org} can join ${channels(publicChannels)} and use ${credPhrase} through ${botName}.`;
  const audiences: string[] = [];
  if (hasOrg) audiences.push(`anyone in ${org}`);
  else if (publicChannels.length) audiences.push(`anyone in ${org} who joins ${channels(publicChannels)}`);
  if (externalChannels.length) audiences.push(`people outside ${org} in ${channels(externalChannels)}`);
  if (unknownChannels.length)
    audiences.push(
      `members of unverified ${unknownChannels.length === 1 ? "channel" : "channels"} ${channels(unknownChannels)}`,
    );
  const summary = fmt.format(audiences);
  return `${summary[0]!.toUpperCase()}${summary.slice(1)} can use ${credPhrase} through ${botName}.`;
}

export function exposureConfirmed(ctx: ApiCtx): boolean {
  return !ctx.capability && isObj(ctx.body) && ctx.body.confirmPublicCredentialAccess === true;
}

export async function approveCredentialExposure(
  ctx: ApiCtx,
  principalId: string,
  name: string,
  audience: PersonaAccessEntry[],
  credentials: { service: string; ownerId: string; grantId?: string }[],
  previous?: ReadonlyMap<ScopeId, unknown>,
): Promise<boolean> {
  if (!ctx.capability) {
    audience = audience.filter((entry) => !previous?.has(entry.scopeId));
    if (!audience.length) return true;
  }
  const services = credentials.map((c) => c.service);
  const exposure = await credentialExposure(
    ctx,
    principalId,
    audience.map((entry) => entry.scopeId),
  );
  const warning = () =>
    credentialExposureWarning(
      ctx,
      exposure,
      name,
      services,
      credentials.every((c) => samePerson(c.ownerId, principalId)),
    );
  if (!ctx.capability) {
    const message = await warning();
    if (message) sendJson(ctx.res, 409, { error: "confirm_credential_exposure", message });
    return !message;
  }
  const roles = audience.map(({ scopeId, role }) => ({ scopeId, role }));
  return actionApproved(ctx, {
    summary: async () => {
      const [labeled, message] = await Promise.all([labelPersonaAccess(ctx, principalId, roles), warning()]);
      const holders = labeled
        .map(({ scopeId, role, label }) => `${label ? `${label} ` : ""}${scopeId} (${role})`)
        .join(", ");
      const summary = `Allow ${holders} to use ${services.join(", ")} through ${name}?`;
      return message ? `${summary} ${message}` : summary;
    },
    approvalContext: {
      name,
      roles,
      exposure: exposure.audience,
      grants: credentials
        .map((c) => c.grantId)
        .filter(Boolean)
        .sort(),
    },
  });
}
