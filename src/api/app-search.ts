import { foldPrincipalId, personKey, rosterIds } from "../directory/person.ts";
import { knownUserId } from "../directory/person-refs.ts";
import { loadsScopeContext } from "../resolution/context-filter.ts";
import { conversationScope } from "../resolution/resolution-service.ts";
import { createCoreSearch, type BackendSearchHit, type CoreSearch, type SearchBackend } from "../search/core-search.ts";
import { createIntersectionBackend } from "../search/backends.ts";
import { matchesSearchTerms, searchSnippet, searchTerms } from "../sessions/entry-search.ts";
import type { SessionSearchRoom } from "../sessions/session-store.ts";
import { conversationWebUrl } from "../util/conversation-links.ts";
import { collectBytes } from "../util/bytes.ts";
import { errMessage, swallowAs } from "../util/errors.ts";
import type { App, AppDeps } from "./app-types.ts";
import type { AppHelpers } from "./app-helpers.ts";
import { ambientTenant } from "../tenants/context.ts";

type RoomAudienceResolver = () => Promise<Awaited<ReturnType<AppHelpers["roomAudience"]>>>;

function intersectIds(lists: readonly (readonly string[])[]): string[] {
  const [first, ...rest] = lists;
  if (!first?.length) return [];
  const sets = rest.map((list) => new Set(list));
  return [...new Set(first.filter((id) => sets.every((set) => set.has(id))))];
}

function conversationBackend(
  app: App,
  helpers: AppHelpers,
  publicWebUrl: string | undefined,
  roomAudience?: RoomAudienceResolver,
): SearchBackend {
  const searchWithRoom = (room?: SessionSearchRoom) =>
    createIntersectionBackend({
      name: "conversations",
      key: (hit) => hit.id,
      searchForPrincipal: async (principal, { query, limit, offset, botActor, principals }) =>
        (
          await app.searchSessions({ actorId: principal.id, botActor }, query, {
            limit,
            offset,
            room,
            shared: principals.length > 1 || room !== undefined,
          })
        ).map((hit) => {
          const url = conversationWebUrl(publicWebUrl, hit.sessionId);
          return {
            id: `${hit.sessionId}:${hit.seq}`,
            type: "conversation" as const,
            ...(hit.title ? { title: hit.title } : {}),
            snippet: hit.snippet,
            ...(url ? { url } : {}),
            createdAt: hit.createdAt,
            ...(hit.score !== undefined ? { score: hit.score } : {}),
            metadata: {
              sessionId: hit.sessionId,
              seq: hit.seq,
              scopeId: hit.scopeId,
              entryType: hit.entryType,
              ...(hit.surface ? { surface: hit.surface } : {}),
              ...(hit.channelName ? { channelName: hit.channelName } : {}),
              ...(hit.author ? { author: hit.author } : {}),
              ...(hit.chatMatches ? { chatMatches: hit.chatMatches } : {}),
            },
          };
        }),
    });
  return {
    name: "conversations",
    async search(request) {
      let room: SessionSearchRoom | undefined;
      if (request.capability) {
        const audience = await helpers.sessionAudienceFor(request.capability, roomAudience);
        if (!audience) return [];
        room = audience.room;
      }
      return searchWithRoom(room).search(request);
    },
  };
}
function searchableFile(mimetype: string, name: string): boolean {
  return (
    mimetype.startsWith("text/") ||
    /(?:json|xml|yaml|csv|markdown)/i.test(mimetype) ||
    /\.(?:txt|md|markdown|json|jsonl|csv|tsv|xml|ya?ml)$/i.test(name)
  );
}
function fileBackend(deps: AppDeps, app: App, helpers: AppHelpers, roomAudience?: RoomAudienceResolver): SearchBackend {
  return {
    name: "files",
    async search(request) {
      const tenant = ambientTenant();
      const libraries = await Promise.all(
        request.principals.map(async (p) => {
          const scopes = await helpers.currentResourceScopesForViewer(p.id, request.ownScopeBotWork === true);
          const [owned, handles] = await Promise.all([
            deps.files.listOwnedByScopes(scopes, { limit: 200 }),
            deps.acl.handlesFor(tenant, scopes),
          ]);
          const shared = await deps.files.resolveByIds(
            handles.map((h) => ({ ownerScopeId: h.ownerScopeId, id: h.fileId })),
          );
          return [
            ...owned.files,
            ...shared.filter((f) => !scopes.includes(f.ownerScopeId)).sort((a, b) => b.updatedAt - a.updatedAt),
          ];
        }),
      );
      const [first, ...rest] = libraries;
      if (!first) return [];
      const common = rest.map((files) => new Set(files.map((file) => file.id)));
      const files = first.filter((file) => common.every((ids) => ids.has(file.id)));
      const terms = searchTerms(request.query);
      const hits: BackendSearchHit[] = [];
      const viewer = request.capability?.actorId ?? request.principals[0]!.id;
      const open = app.fileOpenerForViewer(
        tenant,
        viewer,
        request.ownScopeBotWork === true,
        request.capability,
        files.map((f) => f.id),
        roomAudience
          ? async () => {
              const resolved = await roomAudience();
              return { internalRoom: resolved.internalRoom, audienceSets: await resolved.audienceSets() };
            }
          : undefined,
      );
      for (const file of files) {
        let text = file.name;
        if (searchableFile(file.mimetype, file.name)) {
          const opened = await open(file.id);
          if (!opened) continue;
          const collected = await collectBytes(opened.stream, { maxBytes: 512 * 1024 }).catch(
            swallowAs("app search: read file contents", null),
          );
          if (collected) text += `\n${collected.data.toString("utf8")}`;
          if (!matchesSearchTerms(text, terms)) continue;
        } else {
          if (!matchesSearchTerms(text, terms)) continue;
          if (request.capability && !(await open.canView(file.id))) continue;
        }
        hits.push({
          id: file.id,
          type: "file",
          title: file.name,
          snippet: searchSnippet(text, terms),
          createdAt: file.createdAt,
          metadata: { ownerScopeId: file.ownerScopeId, sizeBytes: file.sizeBytes, direction: file.direction },
        });
        if (hits.length >= request.limit) break;
      }
      return hits;
    },
  };
}
function slackBackend(deps: AppDeps, app: App, roomAudience?: RoomAudienceResolver): SearchBackend {
  return {
    name: "slack",
    async search(request) {
      const audience = roomAudience ? await roomAudience() : undefined;
      if (audience && !audience.internalRoom) return [];
      const publicRoom = audience?.publicRoom === true;
      const ownScopeBotWork = request.ownScopeBotWork === true;
      const [channelLists, groupLists] = await Promise.all([
        Promise.all(
          (publicRoom && request.principals.length ? [request.principals[0]!] : request.principals).map((p) =>
            app
              .directoryChannelsFor(p.id)
              .then((list) =>
                list
                  .filter((c) => c.isExternal !== true && (!publicRoom || c.isPrivate === false))
                  .map((c) => c.channelId),
              ),
          ),
        ),
        publicRoom
          ? Promise.resolve<string[][]>([])
          : Promise.all(request.principals.map((p) => deps.directory.listGroupsFor(p.id))),
      ]);
      const channels = intersectIds(channelLists);
      const groups = publicRoom ? [] : intersectIds(groupLists);
      const allowDm =
        !publicRoom &&
        request.principals.every((p) =>
          loadsScopeContext(p.id, conversationScope({ kind: "dm", threadRef: "" }, p.id), ownScopeBotWork),
        );
      const dmMemberRosters = allowDm
        ? request.principals.map((p) => {
            const userId = knownUserId(p.id);
            return [...new Set([...rosterIds(p.id), ...(userId ? [userId] : [])].map(foldPrincipalId).filter(Boolean))];
          })
        : undefined;
      if (!channels.length && !groups.length && !dmMemberRosters?.length) return [];
      const messages = await app.searchSurface(request.query, {
        limit: request.limit,
        visibility: { channels, groups, ...(dmMemberRosters ? { dmMemberRosters } : {}) },
      });
      return messages.map((message) => ({
        id: `${message.container}:${message.ts}`,
        type: "message" as const,
        snippet: message.text,
        createdAt: message.createdAt,
        metadata: {
          container: message.container,
          ts: message.ts,
          ...(message.sub ? { threadTs: message.sub } : {}),
          ...(message.authorId ? { authorId: message.authorId } : {}),
          ...(message.authorName ? { authorName: message.authorName } : {}),
        },
      }));
    },
  };
}
export function createSearchMethods(
  deps: AppDeps,
  app: App,
  helpers: AppHelpers,
): Pick<App, "search" | "searchConversations"> {
  const options = {
    onBackendError: (backend: string, error: unknown) =>
      console.error("%s", `[search] backend ${backend} failed:`, errMessage(error)),
  };
  const runSearch =
    (allBackends: boolean): CoreSearch["search"] =>
    async (input) => {
      let cachedAudience: Promise<Awaited<ReturnType<AppHelpers["roomAudience"]>>> | undefined;
      const roomAudience: RoomAudienceResolver | undefined = input.capability
        ? () => (cachedAudience ??= helpers.roomAudience(input.capability!))
        : undefined;
      const resolved = roomAudience ? await roomAudience() : undefined;
      if (resolved && !resolved.internalRoom) return { hits: [], failedBackends: [] };
      let principals = input.principals;
      if (input.principals.length && resolved) {
        const seen = new Set(input.principals.map((p) => personKey(p.id)));
        const extra = resolved.members.filter((m) => !seen.has(personKey(m.id)));
        if (extra.length) principals = [...input.principals, ...extra];
      }
      const conversations = conversationBackend(app, helpers, deps.publicWebUrl, roomAudience);
      const backends = allBackends
        ? [
            conversations,
            ...(deps.surfaceCache ? [slackBackend(deps, app, roomAudience)] : []),
            fileBackend(deps, app, helpers, roomAudience),
          ]
        : [conversations];
      return createCoreSearch(backends, options).search({ ...input, principals });
    };
  return { search: runSearch(true), searchConversations: runSearch(false) };
}
