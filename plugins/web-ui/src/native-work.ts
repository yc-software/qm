import type { SessionBackgroundView } from "./core-bridge.ts";
import { GOAL_RESUME_PROMPT } from "./goal-strip.ts";
import { backgroundLabel, cronRowMeta, cronRowTitle, jobRowMeta, watchRowText } from "./session-list.ts";
import { swarmStatuses, swarmSummary, type SwarmView } from "./swarm-strip.ts";
import { grantReach, grantsSummary, newestGrantsFirst, type ApprovalGrant } from "./approval-grants.ts";
import type { TitledSession } from "./session-title.ts";

function background(view: SessionBackgroundView) {
  return {
    label: backgroundLabel(view.jobs.length, view.watches.length, view.crons.length)?.label ?? null,
    jobs: view.jobs.map((job) => ({
      processId: job.processId,
      command: job.command,
      purpose: job.purpose,
      meta: jobRowMeta(job),
    })),
    watches: view.watches.map((watch) => ({ id: watch.id, ...watchRowText(watch) })),
    crons: view.crons.map((cron) => ({ id: cron.id, title: cronRowTitle(cron), meta: cronRowMeta(cron) })),
  };
}

function swarm(view: SwarmView) {
  const status = swarmStatuses(view);
  return { summary: swarmSummary(view, status), statuses: Object.fromEntries(status) };
}

function grants(listing: { grants: ApprovalGrant[]; sessions: TitledSession[] } | null) {
  const chats = new Map((listing?.sessions ?? []).map((session) => [session.id, session]));
  const sorted = listing && newestGrantsFirst(listing.grants);
  return {
    summary: grantsSummary(sorted),
    grants: (sorted ?? []).map((grant) => {
      const { before, title, after } = grantReach(grant, chats);
      return { id: grant.id, covers: grant.covers, lasts: `${before}${title ?? ""}${after}` };
    }),
  };
}

export const workLabels = {
  resumePrompt: () => GOAL_RESUME_PROMPT,
  background: (json: string) => JSON.stringify(background(JSON.parse(json) as SessionBackgroundView)),
  swarm: (json: string) => JSON.stringify(swarm(JSON.parse(json) as SwarmView)),
  grants: (json: string) => JSON.stringify(grants(JSON.parse(json) as Parameters<typeof grants>[0])),
};
