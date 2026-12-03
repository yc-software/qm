import { canonicalJson } from "../../cli/src/canonical-json.ts";
import { carriesPersonAuthority } from "../api/artifact-share.ts";
import { samePerson } from "../directory/person.ts";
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
}

export class CronReviewError extends Error {
  readonly code: "review_required" | "review_changed" | "forbidden";
  constructor(code: CronReviewError["code"]) {
    super(
      {
        review_required: "Review the shared cron and include its reviewRevision as reviewedRevision to enable it.",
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

export function isSharedCronCopy(cron: Pick<Cron, "sharedOrigin" | "sharedFrom" | "forkedAt">): boolean {
  return Boolean(cron.sharedOrigin || cron.sharedFrom || cron.forkedAt !== undefined);
}

export function needsCronReview(
  current: Pick<Cron, "sharedOrigin" | "sharedFrom" | "forkedAt" | "archived" | "enabled">,
  patch: Partial<Pick<Cron, "enabled" | "archived">>,
): boolean {
  if (!isSharedCronCopy(current) || patch.archived === true) return false;
  const restoring = Boolean(current.archived) && patch.archived === false && (patch.enabled ?? current.enabled);
  return patch.enabled === true || restoring;
}

function canAcceptCron(
  cron: Pick<Cron, "sharedOrigin" | "sharedFrom" | "forkedAt" | "createdBy" | "owner">,
  actor: CronReviewActor | undefined,
): boolean {
  return (
    isSharedCronCopy(cron) &&
    carriesPersonAuthority(actor) &&
    samePerson(cron.createdBy, actor?.actorId) &&
    samePerson(cron.owner, actor?.actorId)
  );
}

export function pausesCronOnly(patch: CronPatch): boolean {
  return (
    (patch.enabled === false || patch.archived === true) &&
    patch.enabled !== true &&
    patch.archived !== false &&
    Object.entries(patch).every(([key, value]) => value === undefined || key === "enabled" || key === "archived")
  );
}

export function reviewableCron<T extends Cron>(
  cron: T,
  actor?: CronReviewActor,
): T & { reviewRevision?: string; canAccept?: boolean } {
  if (!isSharedCronCopy(cron)) return cron;
  return {
    ...cron,
    reviewRevision: cronRevision(cron),
    ...(actor ? { canAccept: canAcceptCron(cron, actor) } : {}),
  };
}

export function assertCronReview(
  current: Cron,
  patch: Partial<Pick<Cron, "enabled" | "archived" | "owner">> & { reviewedRevision?: string },
  actor?: CronReviewActor,
): void {
  if (!needsCronReview(current, patch)) return;
  if (!canAcceptCron(current, actor) || (patch.owner !== undefined && !samePerson(patch.owner, actor?.actorId)))
    throw new CronReviewError("forbidden");
  if (!patch.reviewedRevision) throw new CronReviewError("review_required");
  if (patch.reviewedRevision !== cronRevision(current)) throw new CronReviewError("review_changed");
}
