import { loopAdministration } from "./loop-administration.ts";
import { cronAdministration } from "./cron-administration.ts";
import type { ScopeId } from "../types.ts";
import { orgId as orgIdOf } from "../config.ts";
import { parseScopeId, scopeId, scopeOwnerFilter, slackAppOf, wornOn } from "../types.ts";
import { personIds, personKey, personKeys, samePersonInDirectory, samePersonMatcher } from "../directory/person.ts";
import type { DirectoryMember } from "../directory/directory-store.ts";
import type { Destination } from "../types.ts";
import type { SurfaceContextRequest, SurfaceContextResult } from "../reach/reach.ts";
import { reportFailureAs } from "../util/errors.ts";
import { declineUnreachableApproval } from "../core/approval-requester.ts";
import { tenantListeners } from "../tenants/cache.ts";
import { cronDetailUrl } from "../util/admin-links.ts";
import { randomUUID } from "node:crypto";
import { surfaceFiredSession } from "../sessions/session-syscalls.ts";
import { isSharedChatScope } from "../sessions/shared-chat.ts";
import {
  reachEnqueue,
  throughItsPoster,
  withSlackUnfurlOption,
  withReact,
  withDelete,
  withEdit,
  withThread,
  type ReachResolution,
} from "../reach/reach.ts";
import { signInMembers } from "../directory/sign-in-members.ts";
import { hasRevisionEvents, recordMessageRevisions } from "../slack/message-revisions.ts";
import { recordSlackPostInThreadSession } from "../delivery/slack-thread-echo.ts";
import { answerWebContextRequest } from "./web-context.ts";
import { availableRuntimeError, validateRuntimeChoice } from "./runtime-config.ts";
import { assertWatch, verifiedWatchSession } from "../cron/watch.ts";
import { delegatedChatRun, liveBrokerRun } from "../auto-pilot/broker-chat-run.ts";
import { checkPullWatches } from "../auto-pilot/pull-watch.ts";
import { assertCronRuntime } from "../cron/runtime.ts";
import type { Cron } from "../triggers/types.ts";
import { linkedChanges, notifyLinkedCronPause, withSharing } from "./app-cron-share.ts";
import { validateUserSchedule } from "../cron/schedule.ts";
import { editableIn, SLACK, threadTargetIn } from "../surfaces/registry.ts";
import { trialBeforeSave } from "../cron/script.ts";

import type { App, AppDeps, CronEditor, ReachNowResult } from "./app-types.ts";
import { CONTEXT_REQUEST_EXPIRY_MS } from "./app-types.ts";
import type { AppHelpers } from "./app-helpers.ts";
import type { AmbientHelpers } from "./app-ambient.ts";

export async function cronVisibility(deps: AppDeps, h: AppHelpers, principalId: string) {
  const viewerKeys = personKeys(await deps.directory.get(principalId).catch(() => null), principalId);
  const viewersOwn = (id: string): boolean => viewerKeys.has(personKey(id));
  const scopeNames = new Map<ScopeId, string | null>([[scopeId("org", orgIdOf()), null]]);
  if (deps.identity.isInternal(deps.identity.classify(principalId))) {
    const [channels, scopes] = await Promise.all([
      deps.directory.listChannelsFor(principalId),
      h.scopesForViewer(principalId),
    ]);
    for (const c of channels) scopeNames.set(scopeId("channel", c.channelId), c.name);
    for (const s of scopes) if (isSharedChatScope(s.scopeId)) scopeNames.set(s.scopeId, null);
  }
  const personas = await deps.personas?.list(principalId);
  if (personas?.status === "ok") for (const p of personas.value) scopeNames.set(scopeId("persona", p.id), p.name);
  const allowed = (ownerScopeId: ScopeId): boolean => {
    const { kind, ref } = parseScopeId(ownerScopeId);
    if (kind === "group" && deps.managedGroups.recognizes(ref)) return scopeNames.has(ownerScopeId);
    if (kind === "persona" && deps.personas) return scopeNames.has(ownerScopeId);
    return true;
  };
  return {
    viewersOwn,
    scopeNames,
    canSee: (c: Pick<Cron, "ownerScopeId" | "owner" | "destination">): boolean =>
      allowed(c.ownerScopeId) &&
      (viewersOwn(c.owner) ||
        scopeNames.has(c.ownerScopeId) ||
        (c.destination?.type === "principal" && viewersOwn(c.destination.target))),
  };
}

export function createMessagingMethods(
  deps: AppDeps,
  h: AppHelpers,
  ambient: AmbientHelpers,
  app: App,
): Pick<
  App,
  | "createCron"
  | "getCron"
  | "delegatedWatchOrigin"
  | "listCrons"
  | "scopedCrons"
  | "listCronsForViewer"
  | "updateCron"
  | "deleteCron"
  | "setCronEnabled"
  | "setCronFireNote"
  | "listCronFires"
  | "cronFiresByThreadRefs"
  | "latestCronFireForThread"
  | "setCronDestination"
  | "createWebhook"
  | "getWebhook"
  | "listWebhooks"
  | "listWebhookEvents"
  | "setWebhookEnabled"
  | "updateWebhook"
  | "pendingDeliveries"
  | "enqueueDelivery"
  | "enqueueDeliveries"
  | "ingestSurfaceEvents"
  | "holdSurfaceRoom"
  | "surfaceMirrored"
  | "chatSurfaces"
  | "searchSurface"
  | "readSurfaceMessages"
  | "activeSurfaceThreads"
  | "listSurfaceContainers"
  | "getChannelPolicy"
  | "setChannelPolicy"
  | "judgeAmbientContainer"
  | "createContextRequest"
  | "onContextRequestCreated"
  | "getContextRequest"
  | "deleteContextRequest"
  | "pendingContextRequests"
  | "fulfillContextRequest"
  | "ackDelivery"
  | "failDelivery"
  | "ackDeliveryByKey"
  | "setRunDeliveryState"
  | "upsertDirectory"
  | "upsertChannels"
  | "upsertGroups"
  | "registerGroupRoster"
  | "setDirectoryWorkspace"
  | "directoryMeta"
  | "channelMember"
  | "channelMemberships"
  | "channelRosters"
  | "resolveRecipient"
  | "resolveChannel"
  | "directoryMembers"
  | "directoryChannels"
  | "directoryChannelsFor"
  | "directoryMember"
  | "directoryMembersFor"
  | "loopAdministration"
  | "cronAdministration"
  | "samePerson"
  | "personMatcher"
  | "cronAdminUrl"
  | "channelName"
  | "ambientJudge"
  | "summarizeCronEdit"
  | "recordPrincipalDelivery"
  | "reachNow"
  | "resolveReachTarget"
> {
  const { adminBase, resolveReachTargetFor } = h;
  const { judgeAmbientContainer, ambientSelf } = ambient;
  const contextRequests = deps.contextRequests;
  const contextRequestListeners = tenantListeners<[SurfaceContextRequest]>("context request");
  const contextRequestTokens = new Map<string, string>();
  const identityMembers = () =>
    signInMembers({
      identity: deps.identity,
      sessions: deps.sessions,
      ...(deps.users ? { users: deps.users } : {}),
      ...(deps.emailAuthMembers ? { emailAuthMembers: deps.emailAuthMembers } : {}),
    });
  const mergedDirectoryMembers = async () => {
    const [stored, viaEmail] = await Promise.all([deps.directory.list(), identityMembers()]);
    const seen = new Set(stored.map((member) => personKey(member.principalId)));
    return [...stored, ...viaEmail.filter((member) => !seen.has(personKey(member.principalId)))];
  };

  const directoryMembersFor = async (principalIds: readonly string[]): Promise<Map<string, DirectoryMember>> => {
    const found = new Map<string, DirectoryMember>();
    for (const [id, member] of await deps.directory.getMany(principalIds)) found.set(id, member);
    const missing = principalIds.filter((id) => !found.has(id));
    if (!missing.length) return found;
    await deps.identity.refresh();
    const aliasesOf = new Map(missing.map((id) => [id, personIds(id).filter((alias) => alias !== id)]));
    const viaAlias = await deps.directory.getMany([...aliasesOf.values()].flat());
    for (const [id, aliases] of aliasesOf) {
      const member = aliases.map((alias) => viaAlias.get(alias)).find(Boolean);
      if (member) found.set(id, member);
    }
    const unknown = missing.filter((id) => !found.has(id));
    if (!unknown.length) return found;
    if (deps.directory.getBySlackIds) {
      const viaSlack = await deps.directory.getBySlackIds(unknown);
      for (const id of unknown) {
        const member = viaSlack.get(id);
        if (member) found.set(id, member);
      }
    }
    const unresolved = unknown.filter((id) => !found.has(id));
    if (!unresolved.length) return found;
    const roster = new Map((await identityMembers()).map((member) => [personKey(member.principalId), member]));
    for (const id of unresolved) {
      const member = roster.get(personKey(id));
      if (member) found.set(id, member);
    }
    return found;
  };

  const validateRuntime = async (cron: Pick<Cron, "runtime" | "ownerScopeId" | "loopId" | "action" | "message">) => {
    assertCronRuntime(cron);
    if (!cron.runtime) return;
    const error =
      validateRuntimeChoice(cron.runtime) ??
      (await availableRuntimeError({ deps }, cron.ownerScopeId, cron.runtime, "cron"));
    if (error) throw new Error(error);
  };

  const auditCron = (action: string, cron: Pick<Cron, "id" | "ownerScopeId">, by: CronEditor) =>
    h.recordAudit({
      at: Date.now(),
      principalId: by.actorId,
      action,
      resource: cron.id,
      scopeLabel: cron.ownerScopeId,
      ...(by.runId || by.botActor
        ? { detail: JSON.stringify({ runId: by.runId, botActor: by.botActor || undefined }) }
        : {}),
    });

  return {
    async createCron(input, trial, watchCheck) {
      await validateRuntime(input);
      validateUserSchedule(input.schedule);
      if (watchCheck) await checkPullWatches(deps.crons, input, watchCheck);
      if (input.script) assertWatch(input);
      await trialBeforeSave(input.script, input.schedule, trial);
      const cron = await deps.crons.create(input);
      auditCron("cron_create", cron, { actorId: cron.createdBy, botActor: cron.botActor });
      return cron;
    },
    async delegatedWatchOrigin(claims) {
      const live = await liveBrokerRun(deps.runs, claims);
      if (!live) return null;
      if (!live.request.delegatingRunId && !live.request.sessionSenderId) return claims.threadRef;
      const parent = await delegatedChatRun(deps, live, claims.chatReplyRunId);
      if (parent === null) return claims.threadRef;
      if (!parent) return null;
      const session = await verifiedWatchSession(
        { sessionRef: parent.sessionId, ownerScopeId: claims.scopeId, owner: claims.actorId },
        deps.sessions,
      );
      return session ? parent.sessionId : null;
    },
    getCron(id) {
      return deps.crons.get(id);
    },
    listCronFires(id, opts) {
      return deps.crons.listFires(id, opts);
    },
    cronFiresByThreadRefs(threadRefs) {
      return deps.crons.firesByThreadRefs(threadRefs);
    },
    latestCronFireForThread(id, threadRef) {
      return deps.crons.latestFireForThread(id, threadRef);
    },
    listCrons(ids) {
      return deps.crons.list(ids);
    },
    async scopedCrons(scope, id) {
      const { owner, includes } = scopeOwnerFilter(scope);
      if (id === undefined) return owner === undefined ? deps.crons.list() : deps.crons.ownedBy(owner);
      const cron = await deps.crons.get(id);
      return cron && includes(cron.ownerScopeId) ? [cron] : [];
    },
    async listCronsForViewer(principalId) {
      const all = await deps.crons.list();
      const { viewersOwn, scopeNames, canSee } = await cronVisibility(deps, h, principalId);
      const sharing = withSharing(all);
      const owned = all.filter((c) => viewersOwn(c.owner) && canSee(c)).map(sharing);
      const visible = all
        .filter((c) => !viewersOwn(c.owner))
        .filter(canSee)
        .map((c) => {
          const name = scopeNames.get(c.ownerScopeId);
          return sharing(name ? { ...c, scopeName: name } : c);
        });
      return { owned, visible };
    },
    async updateCron(id, patch, by, trial) {
      const before = await deps.crons.get(id);
      if (!before) return null;
      if (patch.runtime !== undefined)
        await validateRuntime({
          ...before,
          ...patch,
          action: patch.action === undefined ? before.action : (patch.action ?? undefined),
          message: patch.message === undefined ? before.message : (patch.message ?? undefined),
        });
      if (patch.schedule) validateUserSchedule(patch.schedule);
      if (patch.script) assertWatch({ ...before, script: patch.script });
      await trialBeforeSave(patch.script, patch.schedule, trial);
      const linked = linkedChanges(before, patch);
      const edited = Object.keys(linked).length > 0;
      const forks = edited && before.sharedFrom !== undefined && before.forkedAt === undefined;
      const own = forks ? { ...patch, forkedAt: Date.now() } : patch;
      let updated: Cron | null;
      if (edited) {
        const [source, ...copies] = await deps.crons.updateLinked(id, own, linked);
        updated = source ?? null;
        if (copies.length) await notifyLinkedCronPause(deps, app, id, copies, by.actorId);
      } else {
        updated = await deps.crons.update(id, own);
      }
      auditCron("cron_update", before, by);
      return updated;
    },
    async deleteCron(id, by) {
      const before = await deps.crons.get(id);
      await deps.crons.delete(id);
      if (before) auditCron("cron_delete", before, by);
    },
    setCronEnabled(id, enabled) {
      return deps.crons.setEnabled(id, enabled);
    },
    async setCronFireNote(id, note, by) {
      const before = await deps.crons.get(id);
      if (!before) return "missing";
      const outcome = await deps.crons.setFireNote(id, note);
      if (outcome === "applied") auditCron("cron_note", before, by);
      return outcome;
    },
    async setCronDestination(id, destination, by) {
      const before = await deps.crons.get(id);
      if (!before) return null;
      await deps.crons.setDestination(id, destination);
      auditCron("cron_retarget", before, by);
      return deps.crons.get(id);
    },
    async createWebhook(input) {
      const webhook = await deps.webhooks.create(input);
      h.recordAudit({
        at: Date.now(),
        principalId: webhook.createdBy,
        action: "webhook_create",
        resource: webhook.id,
        scopeLabel: webhook.ownerScopeId,
      });
      return webhook;
    },
    getWebhook(id) {
      return deps.webhooks.get(id);
    },
    async listWebhookEvents(id, viewer) {
      const events = await deps.webhooks.listEvents(id);
      const threadRef = (deliveryId: string) => `webhook:${id}:${deliveryId}`;
      const threadRefs = events.map((event) => threadRef(event.deliveryId));
      const byThread = new Map((await deps.sessions.getMany({ ids: [], threadRefs })).map((s) => [s.threadRef, s]));
      const memberships = new Map<string, Promise<boolean | undefined>>();
      return Promise.all(
        events.map(async (event) => {
          const session = byThread.get(threadRef(event.deliveryId));
          const visible = session && (await h.sessionForViewer(session.id, viewer, false, memberships));
          return { ...event, ...(visible ? { sessionId: session.id } : {}) };
        }),
      );
    },
    listWebhooks() {
      return deps.webhooks.list();
    },
    setWebhookEnabled(id, enabled) {
      return deps.webhooks.setEnabled(id, enabled);
    },
    updateWebhook(id, patch) {
      return deps.webhooks.update(id, patch);
    },
    pendingDeliveries(type, claimMs) {
      return claimMs && claimMs > 0 ? deps.deliveries.claimPending(type, claimMs) : deps.deliveries.pending(type);
    },
    async enqueueDelivery(input) {
      await deps.deliveries.enqueue(input);
    },
    async enqueueDeliveries(inputs) {
      await deps.deliveries.enqueueMany(inputs);
    },
    surfaceMirrored(kind) {
      return deps.surfaces.get(kind)?.capabilities.mirrored === true;
    },
    chatSurfaces() {
      return deps.surfaces
        .list()
        .map(({ kind, label, mark, url }) => ({ kind, label, ...(mark ? { mark } : {}), ...(url ? { url } : {}) }));
    },
    async ingestSurfaceEvents(events, surface = "slack", self) {
      if (!deps.surfaceCache || !events.length) return { upserted: 0 };
      if (self && (self.name || self.mentionId))
        ambientSelf.set(`${orgIdOf()}:${surface}:${events[0]?.source?.account ?? ""}`, self);
      const out = await deps.surfaceCache.ingest(events);
      if (surface === "slack" && hasRevisionEvents(events)) {
        void recordMessageRevisions(deps.sessions, deps.runs, events).catch(
          reportFailureAs("revisions: surface revision record", undefined),
        );
      }
      for (const container of new Set(events.filter((e) => !e.self).map((e) => e.container))) {
        void judgeAmbientContainer(surface, container).catch(reportFailureAs("ambient: judge", undefined));
      }
      return out;
    },
    async holdSurfaceRoom(container, source, left) {
      await deps.surfaceCache?.ingest([], { rooms: [{ container, source, ...(left ? { left } : {}) }] });
    },
    async searchSurface(queryText, opts) {
      if (!deps.surfaceCache) return [];
      return deps.surfaceCache.search(queryText, opts);
    },
    async readSurfaceMessages(container, opts) {
      if (!deps.surfaceCache) return [];
      return deps.surfaceCache.readMessages(container, opts);
    },
    async activeSurfaceThreads(opts) {
      if (!deps.surfaceCache) return [];
      return deps.surfaceCache.activeThreads(opts);
    },
    async listSurfaceContainers(opts) {
      if (!deps.surfaceCache) return [];
      return deps.surfaceCache.listContainers(opts);
    },
    async getChannelPolicy(container) {
      if (!deps.channelPolicy) return null;
      return deps.channelPolicy.get(container);
    },
    async setChannelPolicy(container, orders, setBy, bots, sessionId, ambientEnabled) {
      if (!deps.channelPolicy) return null;
      return deps.channelPolicy.set(container, orders, { setBy, bots, sessionId, ambientEnabled });
    },
    judgeAmbientContainer(surface, container, opts) {
      return judgeAmbientContainer(surface, container, opts);
    },
    async createContextRequest(source, query) {
      const { viewerToken, ...storedQuery } = query;
      const request: SurfaceContextRequest = {
        id: randomUUID(),
        source,
        createdAt: Date.now(),
        status: "pending",
        query: storedQuery,
      };
      await contextRequests.put(request.id, request);
      if (viewerToken) contextRequestTokens.set(request.id, viewerToken);
      if (source === "web") {
        const outcome: { result?: SurfaceContextResult; error?: string } = await answerWebContextRequest(
          deps.sessions,
          query,
        ).catch(() => ({ error: "the web conversation couldn't be read" }));
        await contextRequests.merge(
          request.id,
          outcome.error !== undefined
            ? { status: "failed", error: outcome.error }
            : { status: "done", result: outcome.result ?? { messages: [] } },
        );
        return request;
      }
      contextRequestListeners.emit(viewerToken ? { ...request, query } : request);
      return request;
    },
    onContextRequestCreated(listener) {
      return contextRequestListeners.add(listener);
    },
    getContextRequest(id) {
      return contextRequests.get(id);
    },
    async deleteContextRequest(id) {
      contextRequestTokens.delete(id);
      return contextRequests.delete(id);
    },
    async pendingContextRequests(source) {
      const all = await contextRequests.all();
      const now = Date.now();
      const stale = all.filter((r) => r.status === "pending" && now - r.createdAt > CONTEXT_REQUEST_EXPIRY_MS);
      await Promise.all(stale.map((r) => (contextRequestTokens.delete(r.id), contextRequests.delete(r.id))));
      return all
        .filter((r) => r.source === source && r.status === "pending" && now - r.createdAt <= CONTEXT_REQUEST_EXPIRY_MS)
        .map((r) => {
          const token = contextRequestTokens.get(r.id);
          return token ? { ...r, query: { ...r.query, viewerToken: token } } : r;
        });
    },
    async fulfillContextRequest(id, outcome) {
      contextRequestTokens.delete(id);
      const merged = await contextRequests.merge(
        id,
        outcome.error !== undefined
          ? { status: "failed", error: outcome.error }
          : { status: "done", result: outcome.result ?? { messages: [] } },
      );
      return merged != null;
    },
    async ackDelivery(id, slackApiMs, messageTs) {
      await deps.deliveries.ack(id, Date.now(), slackApiMs, messageTs);
      if (messageTs)
        void recordSlackPostInThreadSession(deps, id, messageTs).catch(
          reportFailureAs("delivery: thread session echo", undefined),
        );
    },
    async failDelivery(id, reason) {
      const approvalId = (await deps.deliveries.get(id))?.destination.commandApprovalId;
      if (approvalId && deps.approvals) {
        const record = await deps.approvals.get(approvalId);
        for (const member of record?.cardBatch?.members ?? [approvalId]) {
          await declineUnreachableApproval({ approvals: deps.approvals, sessions: deps.sessions }, member, reason);
        }
      }
      return deps.deliveries.fail(id, reason, Date.now());
    },
    async ackDeliveryByKey(idempotencyKey) {
      await deps.deliveries.ackByKey(idempotencyKey, Date.now());
    },
    async setRunDeliveryState(runId, state) {
      const found = await deps.runs.setDeliveryState(runId, null, state);
      if (found && state.editRef) await deps.deliveries.setEditRefByKey(`run:${runId}`, state.editRef);
      return found;
    },

    async upsertDirectory(members, syncedAt) {
      const previous = await deps.directory.list();
      if (!(await deps.directory.replace(members, syncedAt))) return false;
      const internal = members.filter((m) => m.type === "internal");
      const split = deps.admin
        ? await deps.admin.users.applyDirectoryBots(members).catch(reportFailureAs("users: directory bots", 0))
        : 0;
      if (split) await deps.identity.refresh(true);
      const present = internal.map((m) => m.principalId);
      const presentSet = new Set(present);
      const removed = previous.map((m) => m.principalId).filter((id) => !presentSet.has(id));
      const outcome = await deps.identity.recordDirectorySync(removed, present);
      const orgScope = scopeId("org", orgIdOf());
      for (const id of outcome.deactivated) {
        h.recordAudit({
          at: Date.now(),
          principalId: id,
          action: "principal.deactivate",
          resource: "directory-sync",
          scopeLabel: orgScope,
        });
      }
      for (const id of outcome.reactivated) {
        h.recordAudit({
          at: Date.now(),
          principalId: id,
          action: "principal.reactivate",
          resource: "directory-sync",
          scopeLabel: orgScope,
        });
      }
      return true;
    },
    async upsertChannels(channels, channelMembers, syncedAt, channelRosterIds, revocations, partial) {
      const applied = await deps.directory.replaceChannels(
        channels,
        channelMembers,
        syncedAt,
        channelRosterIds,
        revocations,
        partial,
      );
      return applied;
    },
    async upsertGroups(groupMembers, syncedAt, groupIds, groupRosterIds, groupObservedIds) {
      return deps.directory.replaceGroups(groupMembers, syncedAt, groupIds, groupRosterIds, groupObservedIds);
    },
    registerGroupRoster(tenant, groupId, principalIds, observedAt) {
      return deps.directory.upsertGroup(tenant, groupId, principalIds, SLACK, observedAt);
    },
    async setDirectoryWorkspace(tenant, meta) {
      await deps.directory.setWorkspace(tenant, meta);
    },
    directoryMeta() {
      return deps.directory.meta();
    },
    channelMember(channelId, principalId) {
      return deps.directory.channelMember(channelId, principalId);
    },
    channelMemberships(channelIds, principalId) {
      return deps.directory.channelMemberships(channelIds, principalId);
    },
    channelRosters(tenant, channelIds) {
      return deps.directory.channelRosters
        ? deps.directory.channelRosters(tenant, channelIds)
        : Promise.resolve(new Map());
    },
    resolveRecipient(query) {
      return deps.directory.resolve(query);
    },
    resolveChannel(query) {
      return deps.directory.resolveChannel(query);
    },
    directoryMembers() {
      return mergedDirectoryMembers();
    },
    directoryChannels() {
      return deps.directory.listChannels();
    },
    directoryChannelsFor(principalId, channelIds) {
      return deps.directory.listChannelsFor(principalId, channelIds);
    },
    directoryMember: async (principalId) => (await directoryMembersFor([principalId])).get(principalId) ?? null,
    directoryMembersFor,
    loopAdministration: (actor, loops, scopeManagers) => loopAdministration(deps, actor, loops, scopeManagers),
    cronAdministration: (tenant, actor, crons) => cronAdministration(deps, tenant, actor, crons),
    samePerson(a, b) {
      return samePersonInDirectory(deps.directory, a, b);
    },
    personMatcher(actorId) {
      return samePersonMatcher(deps.directory, actorId);
    },
    cronAdminUrl(cron) {
      return adminBase ? cronDetailUrl(adminBase, cron.id) : undefined;
    },
    async channelName(channelId) {
      const chan = (await deps.directory.listChannels()).find((c) => c.channelId === channelId);
      return chan ? `#${chan.name.replace(/^#/, "")}` : undefined;
    },
    ...(deps.ambientJudge ? { ambientJudge: deps.ambientJudge } : {}),
    ...(deps.summarizeCronEdit ? { summarizeCronEdit: deps.summarizeCronEdit } : {}),
    async recordPrincipalDelivery(deliveryId, recipientThreadRef) {
      const delivery = await deps.deliveries.get(deliveryId);
      if (!delivery || delivery.destination.type !== "principal") return;
      const recipientId = delivery.destination.target;
      const recipientScope = scopeId("personal", recipientId);
      const session = await deps.sessions.getOrCreateByThread(
        recipientThreadRef,
        "dm",
        recipientScope,
        undefined,
        "slack",
      );
      await deps.deliveries.recordRecipientThread(delivery.id, recipientThreadRef, Date.now());
      await deps.sessions.addParticipant(session.id, recipientId);
    },

    async reachNow(input): Promise<ReachNowResult> {
      const hasNamedTarget =
        input.recipient !== undefined || input.channel !== undefined || input.participants !== undefined;
      let baseDestination: Destination;
      const extra: {
        recipient?: { principalId: string; displayName: string };
        channel?: { channelId: string; name: string };
        group?: { groupId: string };
      } = {};
      if ((input.delete || input.edit) && !hasNamedTarget) {
        const dest = input.currentDestination;
        if (!dest?.target)
          return {
            ok: false,
            status: 400,
            error: "no_conversation",
            message: `this conversation has no message surface to ${input.edit ? "edit in" : "delete from"} — name a channel or its participants`,
          };
        baseDestination = dest;
      } else {
        const r: ReachResolution = await resolveReachTargetFor(
          {
            ...(input.recipient !== undefined ? { recipient: input.recipient } : {}),
            ...(input.channel !== undefined ? { channel: input.channel } : {}),
            ...(input.participants !== undefined ? { participants: input.participants } : {}),
          },
          input.senderId,
          !input.react && !input.delete && !input.edit ? input.tenant : undefined,
        );
        if (!r.ok) return r;
        baseDestination = r.destination;
        if (r.recipient) extra.recipient = r.recipient;
        if (r.channel) extra.channel = r.channel;
        if (r.group) extra.group = r.group;
      }
      if (input.edit && !editableIn(deps.surfaces, baseDestination.type, input.turn ?? {})) {
        return {
          ok: false,
          status: 400,
          error: "bad_request",
          message:
            "edit rewrites a message in this chat conversation, or a Slack message in a named channel or group DM",
        };
      }
      if (input.threadTs) {
        if (
          baseDestination.type !== "slack" &&
          baseDestination.type !== "group" &&
          baseDestination.type !== "principal"
        ) {
          return {
            ok: false,
            status: 400,
            error: "bad_request",
            message: "threadTs requires a Slack channel, group DM, or person DM",
          };
        }
        baseDestination =
          baseDestination.type === "principal"
            ? withThread(baseDestination, input.threadTs)
            : { ...baseDestination, target: await threadTargetIn(deps.surfaces, baseDestination, input.threadTs) };
      }
      if (input.sessionId && extra.recipient)
        await surfaceFiredSession(deps.sessions, input.sessionId, extra.recipient.principalId);
      const sender = await deps.directory.get(input.senderId).catch(() => null);
      const sourceSession =
        input.sessionId && baseDestination.type === "slack" ? await deps.sessions.get(input.sessionId) : null;
      const idempotencyKey = `reach:${randomUUID()}`;
      const { persona } = input.currentDestination ?? {};
      if (persona) baseDestination = wornOn(baseDestination, persona, slackAppOf(input.currentDestination!));
      const delivery = await reachEnqueue({
        deliveries: deps.deliveries,
        destination: await throughItsPoster(
          deps.deliveries,
          input.tenant,
          withEdit(
            withDelete(withReact(withSlackUnfurlOption(baseDestination, input.unfurlLinks), input.react), input.delete),
            input.edit?.messageTs,
          ),
        ),
        text: input.text ?? "",
        idempotencyKey,
        ...(sourceSession
          ? {
              provenance: {
                trigger: "conversation",
                surface: input.turn?.surface ?? sourceSession.surface ?? "unknown",
                fireKey: idempotencyKey,
                sourceScopeId: sourceSession.scopeId,
                sourceThreadRef: sourceSession.threadRef,
                sourceSessionId: sourceSession.id,
              },
            }
          : {}),
        ...(input.attachments?.length ? { attachments: input.attachments } : {}),
        ...(!input.react && !input.delete && sender?.displayName ? { attributeAs: sender.displayName } : {}),
      });
      h.recordAudit({
        at: Date.now(),
        principalId: input.senderId,
        action: "reach_now",
        resource: delivery.id,
        scopeLabel: input.senderScope,
      });
      return { ok: true, delivery, ...extra };
    },

    resolveReachTarget: resolveReachTargetFor,
  };
}
