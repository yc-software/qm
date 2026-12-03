import { canonicalJson } from "../../cli/src/canonical-json.ts";
import { samePerson } from "../directory/person.ts";
import { currentTenant } from "../tenants/context.ts";
import type { Cron } from "../triggers/types.ts";
import { hashId } from "../util/crypto.ts";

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

export function cronRevision(cron: Cron): string {
  const review = Object.fromEntries(REVIEW_FIELDS.map((key) => [key, cron[key]]));
  return hashId([canonicalJson({ tenant: currentTenant(), ...review })], 64);
}

export function reviewableCron<T extends Cron>(cron: T): T & { reviewRevision?: string } {
  return cron.sharedFrom || cron.sharedOrigin ? { ...cron, reviewRevision: cronRevision(cron) } : cron;
}

export function assertCronReview(
  current: Cron,
  patch: Partial<Pick<Cron, "enabled" | "archived" | "owner">> & { reviewedRevision?: string },
  actorId?: string,
): void {
  if ((!current.sharedFrom && !current.sharedOrigin) || patch.archived === true) return;
  const restoring = current.archived && patch.archived === false && (patch.enabled ?? current.enabled);
  if (patch.enabled !== true && !restoring) return;
  if (!samePerson(current.createdBy, actorId) || !samePerson(patch.owner ?? current.owner, actorId))
    throw new CronReviewError("forbidden");
  if (!patch.reviewedRevision) throw new CronReviewError("review_required");
  if (patch.reviewedRevision !== cronRevision(current)) throw new CronReviewError("review_changed");
}
