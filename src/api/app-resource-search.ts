import { skillVisibilityContext } from "./app-skills.ts";
import { visibleSkillRows } from "../skills/skill-store.ts";
import type { App, AppDeps } from "./app-types.ts";
import type { AppHelpers } from "./app-helpers.ts";
import { cronVisibility } from "./app-messaging.ts";
import { canAdministerWebhook } from "./control-service.ts";
import {
  resourceHit,
  type ResourceCandidate,
  type ResourceKind,
  type ResourceSearchHit,
} from "../search/resource-search.ts";
import { matchesSearchTerms, searchTerms } from "../sessions/entry-search.ts";
import { scopeId } from "../types.ts";

export function createResourceSearchMethods(
  deps: AppDeps,
  app: App,
  helpers: AppHelpers,
): Pick<App, "searchResources"> {
  const store = deps.resourceSearch;
  return {
    async searchResources(tenant, principalId, query) {
      if (query.trim().length < 2 || !searchTerms(query).length) return { hits: [], failed: [], limited: [] };
      let crons: ReturnType<typeof cronVisibility> | undefined;
      let person: ReturnType<App["personMatcher"]> | undefined;
      const visible = async (kind: ResourceKind, rows: ResourceCandidate[]): Promise<boolean[]> => {
        switch (kind) {
          case "apps":
            return (await helpers.appPermissions(tenant, rows, principalId)).map((permission) => permission !== null);
          case "skills": {
            if (!rows.length) return [];
            const { skills, homes } = await store.skillMetadata([...new Set(rows.map((r) => r.title))]);
            const { ordered, granted } = await skillVisibilityContext(deps, helpers, principalId, homes, false);
            const published = new Set(visibleSkillRows(skills, ordered, granted).map((r) => r.skill.id));
            const manageable = await helpers.manageableSkills(tenant, rows, principalId, false);
            return rows.map((r) => manageable.has(r.id) || (r.status === "published" && published.has(r.id)));
          }
          case "crons": {
            const visibility = await (crons ??= cronVisibility(deps, helpers, principalId));
            return rows.map((r) => visibility.canSee(r));
          }
          case "webhooks": {
            const matcher = await (person ??= app.personMatcher(principalId));
            return Promise.all(rows.map((r) => canAdministerWebhook(app, r, { actorId: principalId }, matcher)));
          }
        }
      };
      const kinds: ResourceKind[] = ["skills", "crons", "apps", "webhooks"];
      const limited: string[] = [];
      const search = async (kind: ResourceKind): Promise<ResourceSearchHit[]> => {
        const rows = await store.search(kind, query, 200);
        const allowed = await visible(kind, rows);
        const hits = rows.filter((_, i) => allowed[i]).slice(0, 8);
        if (hits.length === 8) limited.push(kind);
        return hits.map((row) => resourceHit(kind, row, query));
      };
      const contexts = async (): Promise<ResourceSearchHit[]> => {
        const channels = deps.identity.isInternal(deps.identity.classify(principalId))
          ? await deps.directory.listChannelsFor(principalId)
          : [];
        return [
          { id: scopeId("personal", principalId), title: "Personal", description: "Personal workspace" },
          ...channels.map((c) => ({
            id: scopeId("channel", c.channelId),
            title: c.name ?? c.channelId,
            description: "Channel",
          })),
        ]
          .filter((r) => matchesSearchTerms(`${r.title} ${r.description}`, searchTerms(query)))
          .slice(0, 8)
          .map((r) => resourceHit("contexts", r, query));
      };
      const results = await Promise.allSettled([...kinds.map(search), contexts()]);
      return {
        hits: results.flatMap((r) => (r.status === "fulfilled" ? r.value : [])),
        limited,
        failed: results.flatMap((r, i) => (r.status === "rejected" ? [[...kinds, "contexts"][i]!] : [])),
      };
    },
  };
}
