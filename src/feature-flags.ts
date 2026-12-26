import type { DurableMap } from "./persistence/durable-map.ts";
import type { PoolClient } from "./persistence/pg-pool.ts";
import type { Tenant } from "./tenants/context.ts";
import { orgId as configOrgId } from "./config.ts";
import { parseScopeId, scopeId, type ScopeId } from "./types.ts";

export const FEATURES = {
  "bot-first": {
    label: "Bot-first sidebar",
    personalOnly: true,
    hint: "Each bot opens a private main chat that can work directly or start separate sessions. Phone widths keep the sessions sidebar. Turning this off restores the ordinary sidebar on reload and ordinary chat behavior on the next turn. Trial: review by 2027-01-15 and remove the flag when the layout is settled.",
  },
  inbox_loops: { label: "Inbox Loops", personalOnly: true },
  watch_without_approval: {
    label: "Allow private watches without an approval card",
    personalOnly: true,
    hint: "Skip confirmation for private watches on existing feeds. Shared watches, feed registration and connection changes still require approval. This does not grant access to any account.",
  },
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
  bot_memory: {
    label: "Shared Bot memory and channel access (trial)",
    hint: "Target a Bot's persona scope. The Bot shares one set of memory pages across DMs and rooms it is shared with. When an owner adds the Bot to a channel, current members can use it and read its pages unless the Bot holds credentials. Others can ask its owner for access in a DM. What owners and editors tell the Bot in any of those conversations can appear in pages every member reads. Personal notebooks stay separate. Turning this off stops automatic sharing, access requests and background updates, and hides pages on the next turn. Explicit shares are unaffected.",
  },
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
    label: "Web and desktop voice and Mac Live Control (experimental)",
    personalOnly: true,
    hint: "Shows the selected people dictation and Talk to QM on web and desktop. Also enables Mac Live Control, including text-only requests. OpenAI receives microphone audio if enabled and, for Live Control, snapshots of the selected window and its pop-ups. All require an OpenAI credential. On iPhone, dictation and Talk to QM do not require this flag. Turning it off blocks new Live Control sessions and hides web voice controls on reload. Temporary rollout through 2027-01-15.",
  },
} as const satisfies Record<string, { label: string; personalOnly?: boolean; orgOnly?: boolean; hint?: string }>;
export type FeatureName = keyof typeof FEATURES;
export const FEATURE_NAMES = Object.keys(FEATURES) as FeatureName[];

export function teamFlagTarget(featureName: FeatureName): "members" | "scope" | undefined {
  if (featureName === "external_app_sharing") return "scope";
  if (featureName === "loop_triage" || featureName === "auto_pilot") return "members";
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
  enabledScopes(featureName: FeatureName, scopes: ScopeId[]): Promise<ReadonlySet<ScopeId>>;
  enabledFor(scope: ScopeId): Promise<ReadonlySet<FeatureName>>;
  setEnabled(featureName: FeatureName, scope: ScopeId, on: boolean, updatedBy: string): Promise<FeatureFlagRecord>;
}

export function createFeatureFlagStore(
  backing: DurableMap<FeatureFlagRecord>,
  opts: {
    now?: () => number;
    memberTeams?: (person: string, teamIds: readonly string[]) => Promise<ReadonlySet<string>>;
  } = {},
): FeatureFlagStore {
  const orgScope = scopeId("org", configOrgId());
  const now = opts.now ?? Date.now;
  const key = (featureName: FeatureName) => featureName;
  const list = async () => (await backing.all()).filter((row) => FEATURE_NAMES.includes(row.featureName));
  const enabledForRows = async (scope: ScopeId, rows: FeatureFlagRecord[]): Promise<ReadonlySet<FeatureName>> => {
    const { kind, ref } = parseScopeId(scope);
    const direct = new Set<FeatureName>();
    const inherited = new Map<FeatureName, string[]>();
    for (const row of rows) {
      if (row.enabledScopes.includes(orgScope) || row.enabledScopes.includes(scope)) direct.add(row.featureName);
      else if (kind === "personal" && opts.memberTeams && teamFlagTarget(row.featureName) === "members") {
        const teams = row.enabledScopes.filter((id) => id.startsWith("team:")).map((id) => parseScopeId(id).ref);
        if (teams.length) inherited.set(row.featureName, teams);
      }
    }
    if (inherited.size && opts.memberTeams) {
      const membership = await opts.memberTeams(ref, [...new Set([...inherited.values()].flat())]);
      for (const [name, teams] of inherited) if (teams.some((id) => membership.has(id))) direct.add(name);
    }
    return direct;
  };
  return {
    list,
    get: (featureName) => backing.get(key(featureName)),
    async enabled(featureName, scope) {
      const row = await backing.get(key(featureName));
      return !!row && (await enabledForRows(scope, [row])).has(featureName);
    },
    async enabledScopes(featureName, scopes) {
      const row = await backing.get(key(featureName));
      const enabled = new Set<ScopeId>();
      if (row)
        for (const scope of scopes) if ((await enabledForRows(scope, [row])).has(featureName)) enabled.add(scope);
      return enabled;
    },
    enabledFor: async (scope) => enabledForRows(scope, await list()),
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
