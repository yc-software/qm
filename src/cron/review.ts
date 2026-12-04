import { canonicalJson } from "../../cli/src/canonical-json.ts";
import { carriesPersonAuthority } from "../api/artifact-share.ts";
import { samePerson } from "../directory/person.ts";
import type { SessionOrigin } from "../sessions/session-store.ts";
import { currentTenant } from "../tenants/context.ts";
import type { Cron } from "../triggers/types.ts";
import { hashId } from "../util/crypto.ts";
import type { CronPatch } from "./cron-store.ts";

const REVIEW_FIELDS = [
  "id",
  "ownerScopeId",
  "owner",
  "createdBy",
  "createdAt",
  "botActor",
  "title",
  "action",
  "message",
  "loopId",
  "script",
  "runtime",
  "schedule",
  "destination",
  "sessionRef",
  "sharedOrigin",
  "sharedFrom",
  "forkedAt",
  "enabled",
  "archived",
] as const satisfies readonly (keyof Cron)[];

export interface CronReviewActor {
  actorId?: string;
  botActor?: boolean;
  personAuthority?: boolean;
  origin?: SessionOrigin;
  isActor?: (id: string) => boolean;
}

export class CronReviewError extends Error {
  readonly code: "review_required" | "review_changed" | "forbidden";
  constructor(code: CronReviewError["code"]) {
    super(
      {
        review_required:
          "Review the shared cron, then turn it on with only its reviewRevision as reviewedRevision. Save other edits first.",
        review_changed: "The cron changed. Review its current settings before trying again.",
        forbidden: "Only the recipient can enable their shared cron.",
      }[code],
    );
    this.code = code;
  }
}

export const CRON_REVIEW_HTTP_STATUS: Record<CronReviewError["code"], number> = {
  review_required: 428,
  review_changed: 412,
  forbidden: 403,
};

export function cronRevision(cron: Cron): string {
  const review = Object.fromEntries(REVIEW_FIELDS.map((key) => [key, cron[key]]));
  return hashId([canonicalJson({ tenant: currentTenant(), ...review })], 64);
}

export function needsCronReview(
  current: Pick<Cron, "sharedOrigin" | "archived" | "enabled">,
  patch: Partial<Pick<Cron, "enabled" | "archived">>,
): boolean {
  if (!current.sharedOrigin || patch.archived === true) return false;
  const restoring = Boolean(current.archived) && patch.archived === false && (patch.enabled ?? current.enabled);
  return patch.enabled === true || restoring;
}

function actorMatcher(actor: CronReviewActor | undefined): (id: string) => boolean {
  return actor?.isActor ?? ((id) => samePerson(id, actor?.actorId));
}

function canAcceptCron(
  cron: Pick<Cron, "sharedOrigin" | "createdBy" | "owner">,
  actor: CronReviewActor | undefined,
): boolean {
  const isActor = actorMatcher(actor);
  return (
    Boolean(cron.sharedOrigin) &&
    carriesPersonAuthority(actor) &&
    (actor?.origin === undefined || actor.origin === "conversation") &&
    isActor(cron.createdBy) &&
    isActor(cron.owner)
  );
}

function switchesOnly(patch: CronPatch): boolean {
  return Object.entries(patch).every(
    ([key, value]) => value === undefined || key === "enabled" || key === "archived" || key === "reviewedRevision",
  );
}

export function pausesCronOnly(patch: CronPatch): boolean {
  return (
    (patch.enabled === false || patch.archived === true) &&
    patch.enabled !== true &&
    patch.archived !== false &&
    switchesOnly(patch)
  );
}

export function reviewableCron<T extends Cron>(
  cron: T,
  actor?: CronReviewActor,
): T & { reviewRevision?: string; canAccept?: boolean } {
  if (!cron.sharedOrigin) return cron;
  return {
    ...cron,
    reviewRevision: cronRevision(cron),
    ...(actor ? { canAccept: canAcceptCron(cron, actor) } : {}),
  };
}

export function assertCronReview(current: Cron, patch: CronPatch, actor?: CronReviewActor): void {
  if (!needsCronReview(current, patch)) return;
  if (!canAcceptCron(current, actor)) throw new CronReviewError("forbidden");
  if (!patch.reviewedRevision || !switchesOnly(patch)) throw new CronReviewError("review_required");
  if (patch.reviewedRevision !== cronRevision(current)) throw new CronReviewError("review_changed");
}
