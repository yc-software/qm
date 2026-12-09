import type { ScopeId } from "../types.ts";

export interface PersistedSoul {
  scopeId: ScopeId;
  content: string;
  version: number;
  updatedAt?: number;
  updatedBy?: string;
  replacesShared?: true;
  history?: PersistedSoulRevision[];
  mutationId?: string;
}

export interface PersistedSoulRevision {
  scopeId: ScopeId;
  content: string;
  version: number;
  updatedAt: number;
  updatedBy?: string;
  sessionId?: string;
  replacesShared?: true;
}

export interface OrgSoulParts {
  shared: string;
  own: string | null;
  replacesShared: boolean;
}

export const DEFAULT_SHARED_ORG_SOUL =
  "You are a helpful internal assistant for this organization. Be concise, accurate, and respect data boundaries: never reveal information to people who are not party to the current conversation.";

export function effectiveOrgSoul(parts: OrgSoulParts): string {
  if (parts.replacesShared) return parts.own ?? "";
  return [parts.shared, parts.own].flatMap((text) => (text?.trim() ? [text.trimEnd()] : [])).join("\n\n");
}

export function soulRevision(
  id: ScopeId,
  content: string,
  version: number,
  updatedBy: string | undefined,
  sessionId: string | undefined,
  replacesShared: boolean | undefined,
): PersistedSoulRevision {
  return {
    scopeId: id,
    content,
    version,
    updatedAt: Date.now(),
    ...(updatedBy ? { updatedBy } : {}),
    ...(sessionId ? { sessionId } : {}),
    ...(replacesShared ? { replacesShared: true } : {}),
  };
}

export function mergeSoulHistory(
  embedded: readonly PersistedSoulRevision[] | undefined,
  legacy: readonly PersistedSoulRevision[],
): PersistedSoulRevision[] {
  const byVersion = new Map<number, PersistedSoulRevision>();
  for (const revision of legacy) byVersion.set(revision.version, revision);
  for (const revision of embedded ?? []) byVersion.set(revision.version, revision);
  return [...byVersion.values()].sort((a, b) => b.version - a.version);
}

export function historyIncludingCurrent(
  current: PersistedSoul,
  legacy: readonly PersistedSoulRevision[],
): PersistedSoulRevision[] {
  const history = mergeSoulHistory(current.history, legacy);
  if (!history.some((revision) => revision.version === current.version)) {
    history.push({
      scopeId: current.scopeId,
      content: current.content,
      version: current.version,
      updatedAt: current.updatedAt ?? 0,
      ...(current.updatedBy ? { updatedBy: current.updatedBy } : {}),
      ...(current.replacesShared ? { replacesShared: true } : {}),
    });
    history.sort((a, b) => b.version - a.version);
  }
  return history;
}
