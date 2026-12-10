import type { DurableMap } from "./persistence/durable-map.ts";
import type { PoolClient } from "./persistence/pg-pool.ts";
import type { Tenant } from "./tenants/context.ts";
import { orgId as configOrgId } from "./config.ts";
import { parseScopeId, scopeId, type ScopeId } from "./types.ts";

export const FEATURES = {
  inbox_loops: { label: "Inbox Loops", personalOnly: true },
  meeting_recorder: {
    label: "Meeting recorder",
    personalOnly: true,
    hint: "Lets the selected people's QM desktop app record their meetings into a private conversation, where QM briefs them, checks claims and writes the meeting up. Their Mac transcribes the microphone and computer audio itself and sends only text, unless they choose OpenAI transcription in the app, which sends the audio to OpenAI, needs the instance's OpenAI key, and keeps none of it. The desktop app ignores meetings while this is off.",
  },
  external_app_sharing: { label: "External app sharing (public links, outside emails)" },
  loop_triage: { label: "Loop triage (prioritize and consolidate)", personalOnly: true },
  auto_pilot: {
    label: "Auto-pilot",
    personalOnly: true,
    hint: "Shows the selected people's agent the auto-pilot skill and holds their code on the agent's computers until it is reviewed: a git push or an app publish from one is refused until a review of that exact content is recorded. With a steer decision rule saved, it also adds the guardrails that fit their current work to their agent's tool results. Applies on their next turn. Temporary, for rollout: by 2026-12-16 the flag is deleted and the hold applies to everyone.",
  },
  team_scopes: { label: "Team scopes", orgOnly: true },
  ui_canvas: {
    label: "UI canvas and UI state (agent code runs in the page)",
    personalOnly: true,
    hint: "Lets the agent read the selected people's whole web UI and place live HTML/CSS/JS panels in their conversations. Canvas code runs unsandboxed in their page with their full session: it can do anything they can, including answering approvals. Personal scopes only. Turning it off stops canvases from loading on the next page load.",
  },
  web_notifications: {
    label: "Desktop notifications (experimental)",
    personalOnly: true,
    hint: "Offers the selected people desktop app notifications in web conversations they aren't viewing: mentions, approvals, and replies after long work. iPhone app notifications don't need this flag. Turning it off stops their desktop notifications at the next one; the prompt and setting disappear on their next page load.",
  },
  web_voice: {
    label: "Dictation and Talk to QM on web and desktop (experimental)",
    personalOnly: true,
    hint: "Shows the selected people dictation and Talk to QM in the web UI and the desktop app. Their microphone audio goes to OpenAI with the instance's OpenAI key, and neither appears without that key. The iPhone app offers both without this flag. Turning it off hides them on their next page load. Temporary, for rollout: by 2027-01-15 the flag is deleted and both appear for everyone on an instance with an OpenAI key.",
  },
} as const satisfies Record<string, { label: string; personalOnly?: boolean; orgOnly?: boolean; hint?: string }>;
export type FeatureName = keyof typeof FEATURES;
export const FEATURE_NAMES = Object.keys(FEATURES) as FeatureName[];

export function teamFlagTarget(featureName: FeatureName): "members" | "scope" | undefined {
  if (featureName === "external_app_sharing") return "scope";
  if (featureName === "inbox_loops" || featureName === "loop_triage" || featureName === "auto_pilot") return "members";
}

export async function removeTeamFlagTargets(
  db: PoolClient,
  tenant: Tenant,
  teamId: string,
  actorId: string,
  at: number,
): Promise<void> {
  await db.query(
    `INSERT INTO durable_map_versions (tenant_id, tbl, v) VALUES ($1, 'feature_flags', 1)
     ON CONFLICT (tenant_id, tbl) DO UPDATE SET v = durable_map_versions.v + 1`,
    [tenant.id],
  );
  await db.query(
    `UPDATE feature_flags SET json = json || jsonb_build_object(
       'enabledScopes', (json->'enabledScopes') - $2::text, 'updatedAt', $3::bigint, 'updatedBy', $4::text)
     WHERE tenant_id = $1 AND (json->'enabledScopes') ? $2::text`,
    [tenant.id, scopeId("team", teamId), at, actorId],
  );
}

export interface FeatureFlagRecord {
  featureName: FeatureName;
  enabledScopes: ScopeId[];
  updatedAt: number;
  updatedBy: string;
}

export interface FeatureFlagStore {
  list(): Promise<FeatureFlagRecord[]>;
  get(featureName: FeatureName): Promise<FeatureFlagRecord | null>;
  enabled(featureName: FeatureName, scope: ScopeId): Promise<boolean>;
  enabledScopes(featureName: FeatureName, scopes: readonly ScopeId[]): Promise<ReadonlySet<ScopeId>>;
  enabledFor(scope: ScopeId): Promise<ReadonlySet<FeatureName>>;
  setEnabled(featureName: FeatureName, scope: ScopeId, on: boolean, updatedBy: string): Promise<FeatureFlagRecord>;
}

export function createFeatureFlagStore(
  backing: DurableMap<FeatureFlagRecord>,
  opts: {
    now?: () => number;
    memberTeams?: (
      people: readonly string[],
      teamIds: readonly string[],
    ) => Promise<ReadonlyMap<string, ReadonlySet<string>>>;
  } = {},
): FeatureFlagStore {
  const orgScope = scopeId("org", configOrgId());
  const now = opts.now ?? Date.now;
  const key = (featureName: FeatureName) => featureName;
  const list = async () => (await backing.all()).filter((row) => FEATURE_NAMES.includes(row.featureName));
  async function evaluate(scopes: readonly ScopeId[], rows: readonly FeatureFlagRecord[]) {
    const enabled = new Map([...new Set(scopes)].map((scope) => [scope, new Set<FeatureName>()]));
    const checks: { scope: ScopeId; person: string; feature: FeatureName; teams: string[] }[] = [];
    const candidateTeams = new Set<string>();
    for (const row of rows) {
      const targets = new Set(row.enabledScopes);
      if (targets.has(orgScope)) {
        for (const features of enabled.values()) features.add(row.featureName);
        continue;
      }
      const teams =
        opts.memberTeams && teamFlagTarget(row.featureName) === "members"
          ? row.enabledScopes.filter((id) => id.startsWith("team:")).map((id) => parseScopeId(id).ref)
          : [];
      const previous = checks.length;
      for (const [scope, features] of enabled) {
        if (targets.has(scope)) features.add(row.featureName);
        else if (teams.length) {
          const { kind, ref } = parseScopeId(scope);
          if (kind === "personal") checks.push({ scope, person: ref, feature: row.featureName, teams });
        }
      }
      if (checks.length > previous) for (const team of teams) candidateTeams.add(team);
    }
    if (checks.length && opts.memberTeams) {
      const memberships = await opts.memberTeams([...new Set(checks.map(({ person }) => person))], [...candidateTeams]);
      for (const { scope, person, feature, teams } of checks)
        if (teams.some((id) => memberships.get(person)?.has(id))) enabled.get(scope)!.add(feature);
    }
    return enabled;
  }
  async function enabledScopes(featureName: FeatureName, scopes: readonly ScopeId[]) {
    if (!scopes.length) return new Set<ScopeId>();
    const row = await backing.get(key(featureName));
    if (!row) return new Set<ScopeId>();
    return new Set(
      [...(await evaluate(scopes, [row]))].filter(([, features]) => features.has(featureName)).map(([scope]) => scope),
    );
  }
  return {
    list,
    get: (featureName) => backing.get(key(featureName)),
    enabled: async (featureName, scope) => (await enabledScopes(featureName, [scope])).has(scope),
    enabledScopes,
    enabledFor: async (scope) => (await evaluate([scope], await list())).get(scope)!,
    async setEnabled(featureName, scope, on, updatedBy) {
      if (!updatedBy.trim()) throw new Error("feature flag updater must not be empty");
      const current = await backing.get(key(featureName));
      const scopes = new Set(current?.enabledScopes ?? []);
      if (on) scopes.add(scope);
      else scopes.delete(scope);
      const record = {
        featureName,
        enabledScopes: [...scopes].sort(),
        updatedAt: now(),
        updatedBy,
      };
      await backing.put(key(featureName), record);
      return record;
    },
  };
}

export async function enabledPeople(
  flags: Pick<FeatureFlagStore, "get">,
  featureName: FeatureName,
): Promise<readonly string[] | "everyone"> {
  const scopes = (await flags.get(featureName))?.enabledScopes ?? [];
  if (scopes.includes(scopeId("org", configOrgId()))) return "everyone";
  return scopes.flatMap((scope) => {
    const parsed = parseScopeId(scope);
    return parsed.kind === "personal" ? [parsed.ref] : [];
  });
}

export const EXTERNAL_APP_SHARING_OFF =
  "sharing apps outside the organization is turned off; an org admin can enable the external_app_sharing flag";

export function externalAppSharingAllowed(
  flags: FeatureFlagStore | undefined,
  ownerScopeId: ScopeId,
): Promise<boolean> {
  return flags ? flags.enabled("external_app_sharing", ownerScopeId) : Promise.resolve(false);
}
