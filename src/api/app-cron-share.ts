import { randomUUID } from "node:crypto";
import type { App, AppDeps, CronCopy, VisibleCron } from "./app-types.ts";
import { cronRevision, reviewableCron, type CronReviewActor } from "../cron/review.ts";
import type { Cron, CronOrigin, CronSchedule } from "../triggers/types.ts";
import { isSharedScope, parseScopeId, scopeId, type Destination, type ScopeId, type Session } from "../types.ts";
import { principalDestination, withWebTranscriptText } from "../reach/reach.ts";
import { formatCronRuntime } from "../cron/runtime.ts";
import { restartedSchedule } from "../cron/schedule.ts";
import { samePerson } from "../directory/person.ts";
import { projectIdFromGroupRef } from "../projects/project-store.ts";
import { recordErrorInBinding } from "../admin/error-log.ts";
import { errMessage, reportFailure, reportFailureAs } from "../util/errors.ts";

function copyStatus(c: Cron): CronCopy["status"] {
  if (c.forkedAt) return "edited";
  return c.enabled ? "on" : "paused";
}

function asCopy(c: Cron): CronCopy {
  return {
    id: c.id,
    owner: c.owner,
    status: copyStatus(c),
    ...(c.destination ? { deliversTo: c.destination.type } : {}),
  };
}

function sharingOf(
  cron: VisibleCron,
  copies: readonly Cron[],
  sharedBy: string | undefined,
  actor?: CronReviewActor,
): VisibleCron {
  return {
    ...reviewableCron(cron, actor),
    ...(copies.length ? { copies: copies.map(asCopy) } : {}),
    ...(sharedBy ? { sharedBy } : {}),
  };
}

export function withSharing(all: readonly Cron[], actor?: CronReviewActor): (cron: VisibleCron) => VisibleCron {
  const owners = new Map(all.map((c) => [c.id, c.owner]));
  const copies = new Map<string, Cron[]>();
  for (const c of all) if (c.sharedFrom) copies.set(c.sharedFrom, [...(copies.get(c.sharedFrom) ?? []), c]);
  return (cron) => sharingOf(cron, copies.get(cron.id) ?? [], cron.sharedFrom && owners.get(cron.sharedFrom), actor);
}

async function sharingFor(crons: AppDeps["crons"], cron: VisibleCron, actor?: CronReviewActor): Promise<VisibleCron> {
  const source = cron.sharedFrom ? await crons.get(cron.sharedFrom) : null;
  return sharingOf(cron, await crons.copiesOf(cron.id), source?.owner, actor);
}

export function deliversToOwner(cron: Pick<Cron, "destination" | "ownerScopeId" | "owner">): boolean {
  const { kind, ref } = parseScopeId(cron.destination?.audienceScopeId ?? cron.ownerScopeId);
  if (parseScopeId(cron.ownerScopeId).kind === "persona") return kind === "personal" || kind === "persona";
  return kind === "personal" && samePerson(ref, cron.owner);
}

function scheduleText(s: CronSchedule): string {
  if (s.cron) return `\`${s.cron}\`${s.timezone ? ` (${s.timezone})` : ""}`;
  const cadence = s.everyMs ? `every ${s.everyMs / 60_000} min` : "once";
  if (s.firstFireAt === undefined) return cadence;
  const date = new Date(s.firstFireAt);
  const start = Number.isFinite(date.getTime()) ? date.toISOString() : String(s.firstFireAt);
  return `${cadence}, starting ${start}`;
}

function runtimeSuffix(runtime: Cron["runtime"]): string {
  const text = formatCronRuntime(runtime);
  return text ? ` on ${text}` : "";
}

function acceptance(copy: Cron): string {
  const identity = copy.sharedOrigin?.personaId;
  const persona = identity
    ? `It uses persona ${identity} when you have access. Its owner can change its instructions and resources later. `
    : "";
  return `${persona}Accept by turning cron ${copy.id} on (patch enabled: true, reviewedRevision: ${cronRevision(copy)}), or delete it.`;
}

function recipientWebHome(
  copy: Pick<Cron, "destination" | "ownerScopeId">,
  room: Pick<Session, "type" | "scopeId"> | null | undefined,
  participants: readonly string[],
): Destination | null {
  if (copy.destination?.type !== "web" || copy.destination.audienceScopeId !== copy.ownerScopeId) return null;
  if (room?.type !== "dm" || room.scopeId !== copy.ownerScopeId) return null;
  const home = parseScopeId(room.scopeId);
  return home.kind === "personal" && participants.every((id) => samePerson(id, home.ref))
    ? withWebTranscriptText(copy.destination)
    : null;
}

export async function notifyLinkedCronPause(
  deps: Pick<AppDeps, "errors" | "sessions">,
  app: Pick<App, "directoryMember" | "enqueueDeliveries">,
  sourceId: string,
  copies: readonly Cron[],
  editorId: string,
): Promise<void> {
  const affected = copies.filter((c) => !c.forkedAt && c.sharedFrom === sourceId && !c.archived);
  if (!affected.length) return;
  const [member, rooms] = await Promise.all([
    app.directoryMember(editorId).catch(reportFailureAs("linked cron pause notice: editor lookup", null)),
    deps.sessions
      .sessionsByThreadRefs(affected.flatMap((c) => (c.destination?.type === "web" ? [c.destination.target] : [])))
      .catch(reportFailureAs("linked cron pause notice: destination lookup", [])),
  ]);
  const editor = member?.displayName ?? editorId;
  const dmRooms = rooms.filter((s) => s.type === "dm");
  const participants = dmRooms.length
    ? await deps.sessions
        .participantsBySessions(dmRooms.map((s) => s.id))
        .catch(reportFailureAs("linked cron pause notice: participants lookup", null))
    : new Map<string, string[]>();
  const webHomes = new Map(participants ? dmRooms.map((room) => [room.threadRef, room] as const) : []);
  const deliveries = affected.map((copy) => {
    const title = copy.title ?? "Shared cron";
    const what = copy.message ?? copy.action ?? "";
    const script = copy.script ? `\nScript: \`${copy.script.command}\`` : "";
    const body = what ? `\n> ${what}` : "";
    const text = `${editor} updated their shared cron "${title}", so your copy ${copy.id} is paused until you review it. It would run as you, ${scheduleText(copy.schedule)}${runtimeSuffix(copy.runtime)}, delivering to ${copy.destination?.target ?? "no destination"}.${body}${script}\n${acceptance(copy)}`;
    const room = copy.destination?.type === "web" ? webHomes.get(copy.destination.target) : undefined;
    const destination =
      recipientWebHome(copy, room, (room && participants?.get(room.id)) ?? []) ??
      principalDestination(copy.owner, editorId);
    return {
      destination,
      text,
      idempotencyKey: `cron-linked-update:${copy.id}:${randomUUID()}`,
    };
  });
  try {
    await app.enqueueDeliveries(deliveries);
  } catch (e) {
    reportFailure("linked cron pause notice", e);
    recordErrorInBinding(
      deps.errors,
      {
        category: "cron",
        code: "linked_pause_notice_failed",
        message: `failed to notify ${affected.length} linked cron copy owner(s) (${affected.map((c) => c.id).join(", ")}) after ${sourceId} changed: ${errMessage(e)}`,
        scopeLabel: affected[0]!.ownerScopeId,
      },
      e,
    );
  }
}

export function createCronShareMethods(
  deps: AppDeps,
  app: App,
): Pick<App, "shareCron" | "cronCopies" | "cronSharing" | "unshareCron" | "cronOrigin"> {
  const sessionPersona = async (threadRef: string | undefined) =>
    threadRef ? (await deps.sessions.getByThread(threadRef))?.personaId : undefined;

  async function originOf(source: Cron, runsIn: ScopeId): Promise<NonNullable<Cron["sharedOrigin"]>> {
    if (source.sharedOrigin) return source.sharedOrigin;
    const pinned =
      source.ownerScopeId !== runsIn && isSharedScope(source.ownerScopeId)
        ? (await deps.personas?.pinnedIn([source.ownerScopeId]))?.get(source.ownerScopeId)
        : undefined;
    const { kind, ref } = parseScopeId(source.ownerScopeId);
    const personaId = kind === "persona" ? ref : ((await sessionPersona(source.sessionRef)) ?? pinned);
    return { ownerScopeId: source.ownerScopeId, ...(personaId ? { personaId } : {}) };
  }

  async function lendPersona(
    personaId: string | undefined,
    homeScope: ScopeId,
    recipient: string,
    by: string,
    sharer: string,
  ): Promise<{ toRecipient?: string; toSharer: string } | undefined> {
    const personas = deps.personas;
    if (!personaId || !personas) return undefined;
    const worn = await personas.forTurn(personaId, by, homeScope);
    if (!worn || typeof worn !== "object") return undefined;
    const name = worn.persona.name;
    if (await personas.role(recipient, personaId))
      return { toRecipient: `It posts as the persona ${name}.`, toSharer: `Their copy posts as the persona ${name}.` };
    const detail = await personas.detail(by, personaId);
    if (detail.status === "ok" && detail.value.role === "owner") {
      const access = [
        ...detail.value.access.map((a) => ({
          scopeId: a.scopeId,
          role: a.role,
          ...(a.pinned ? { pinned: true } : {}),
        })),
        { scopeId: scopeId("personal", recipient), role: "read" },
      ];
      if ((await personas.setAccess(by, personaId, access)).status === "ok")
        return {
          toRecipient: `It posts as the persona ${name}, which ${sharer} gave you read access to.`,
          toSharer: `Their copy posts as the persona ${name}: they now have read access to it, listed on its page.`,
        };
    }
    return {
      toSharer: `Their copy runs without the persona ${name} until its owner gives them access on the persona's page; then it posts as ${name}.`,
    };
  }

  return {
    cronOrigin: async (cron) => {
      const { ownerScopeId, personaId } = await originOf(cron, cron.ownerScopeId);
      const scope = ownerScopeId ? parseScopeId(ownerScopeId) : undefined;
      const projectId = scope?.kind === "group" ? projectIdFromGroupRef(scope.ref) : null;
      const project = projectId ? await deps.projects?.get(projectId) : null;
      const origin: CronOrigin = {
        ...(personaId ? { personaId } : {}),
        ...(project ? { project: { id: project.id, name: project.name } } : {}),
      };
      if (cron.message === undefined || !personaId || (!cron.sharedOrigin && scope?.kind !== "persona")) return origin;
      const held = await app.personas?.forTurn(personaId, cron.owner, cron.ownerScopeId);
      if (typeof held === "string")
        recordErrorInBinding(deps.errors, {
          category: "cron",
          code: "persona_unavailable",
          message: `cron ${cron.id} posts without its persona: ${held}`,
          scopeLabel: cron.ownerScopeId,
        });
      if (!held || typeof held === "string") return origin;
      const { id, name, icon } = held.persona;
      return { ...origin, persona: { id, name, ...(icon ? { icon } : {}) } };
    },
    cronCopies: async (id) => (await deps.crons.copiesOf(id)).map(asCopy),
    cronSharing: async (cron, actor) => sharingFor(deps.crons, cron, actor && (await app.cronReviewer(actor, [cron]))),
    async unshareCron(id, recipient) {
      const copy = await deps.crons.copyFor(id, recipient);
      if (copy) await deps.crons.update(copy.id, { sharedFrom: null });
    },
    async shareCron(id, recipient, by, authorized) {
      const source = authorized ?? (await deps.crons.get(id));
      if (!source) throw new Error(`no cron ${id}`);
      const root = source.sharedFrom && !source.forkedAt ? await deps.crons.get(source.sharedFrom) : null;
      if (source.script || root?.script)
        throw new Error("a cron with a script can't be shared with a person: its script runs with the owner's access");
      const linkedTo = root?.id ?? id;
      const title = source.title ?? "Shared cron";
      const ensureShareInvite = async (
        copy: Cron,
        originScopeId: ScopeId,
      ): Promise<{ toSharer: string } | undefined> => {
        if (copy.enabled || copy.forkedAt !== undefined || copy.archived) return undefined;
        const idempotencyKey = `cron-shared:${copy.id}`;
        if ((await deps.deliveries.existingKeys([idempotencyKey])).has(idempotencyKey)) return undefined;
        const sharer = (await app.directoryMember(by))?.displayName ?? by;
        const persona = await lendPersona(copy.sharedOrigin?.personaId, originScopeId, recipient, by, sharer);
        const what = copy.message ?? copy.action ?? "";
        const linked = `${persona?.toRecipient ? `${persona.toRecipient} ` : ""}It stays linked to ${sharer}'s cron until it is edited here; their edits update and pause it until you turn it back on.`;
        const text = `${sharer} wants to share their cron "${copy.title ?? title}" with you. It would run as you, ${scheduleText(copy.schedule)}${runtimeSuffix(copy.runtime)}, posting here.\n> ${what}\nIt is in your crons, paused. ${linked} ${acceptance(copy)}`;
        const room = copy.destination?.type === "web" ? await deps.sessions.getByThread(copy.destination.target) : null;
        const inviteDestination =
          recipientWebHome(copy, room, room ? await deps.sessions.participantsOf(room.id) : []) ??
          principalDestination(recipient, by);
        await app.enqueueDelivery({ destination: inviteDestination, text, idempotencyKey });
        return persona;
      };
      const existing = await deps.crons.copyFor(linkedTo, recipient);
      if (existing) {
        const persona = await ensureShareInvite(existing, existing.sharedOrigin?.ownerScopeId ?? source.ownerScopeId);
        return { copy: reviewableCron(existing), existed: true, ...(persona ? { note: persona.toSharer } : {}) };
      }
      const ownerScopeId = scopeId("personal", recipient);
      const onChat = (await app.directoryMember(recipient)) !== null;
      const home = onChat ? null : await app.spawnSession(recipient, { scopeId: ownerScopeId, title });
      const destination: Destination = home
        ? { type: "web", target: home.session.threadRef, audienceScopeId: ownerScopeId }
        : principalDestination(recipient, recipient);
      const sharedOrigin = await originOf(source, ownerScopeId);
      const dropUnusedHome = async () => {
        if (home)
          await app
            .discardSession(home.session.id, recipient)
            .catch(reportFailureAs("shared cron: unused session cleanup", false));
      };
      const { cron: copy, created } = await app
        .createSharedCron(
          {
            ownerScopeId,
            owner: recipient,
            createdBy: recipient,
            destination,
            schedule: restartedSchedule(source.schedule, Date.now()),
            enabled: false,
            sharedFrom: linkedTo,
            sharedOrigin,
            title,
            ...(source.action !== undefined ? { action: source.action } : {}),
            ...(source.message !== undefined ? { message: source.message } : {}),
            ...(source.runtime ? { runtime: source.runtime } : {}),
            ...(home ? { sessionRef: home.session.threadRef } : {}),
          },
          source,
        )
        .catch(async (e: unknown) => {
          await dropUnusedHome();
          throw e;
        });
      if (!created) await dropUnusedHome();
      const persona = await ensureShareInvite(copy, sharedOrigin.ownerScopeId ?? source.ownerScopeId);
      return { copy: reviewableCron(copy), existed: !created, ...(persona ? { note: persona.toSharer } : {}) };
    },
  };
}
