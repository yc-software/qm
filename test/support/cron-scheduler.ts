import { createScheduler, type SchedulerDeps } from "../../src/cron/scheduler.ts";
import { installCronQueue, fireJobStartsAt, type CronFireJob, type CronJobQueue } from "../../src/cron/job-queue.ts";
import { createPgPool } from "../../src/persistence/pg-pool.ts";
import { grantAppRole } from "../../src/persistence/app-role-grants.ts";
import { APP_ROLE, ownerUrl } from "./test-tenant.ts";
import { testConfig } from "./test-config.ts";

export async function installTestCronQueue(databaseUrl: string) {
  const url = ownerUrl(databaseUrl).toString();
  await installCronQueue(url);
  const owner = createPgPool(url);
  await grantAppRole((text, params) => owner.q(text, params), APP_ROLE, "pgboss").finally(() => owner.close());
}

export async function schedulerConfig(overrides: Parameters<typeof testConfig>[0]) {
  const config = testConfig(overrides);
  await installTestCronQueue(config.databaseUrl!);
  return config;
}

export function testScheduler(deps: Omit<SchedulerDeps, "jobQueue">) {
  let clock: number | undefined;
  let handlers: Parameters<CronJobQueue["start"]>[0];
  const jobs: CronFireJob[] = [];
  let maintained = Promise.withResolvers<void>();
  const scheduler = createScheduler({
    ...deps,
    now: () => clock ?? deps.now?.() ?? Date.now(),
    jobQueue: {
      async start(next) {
        handlers = next;
      },
      async enqueueFire(job) {
        if (clock !== undefined && fireJobStartsAt(job) <= clock) jobs.push(job);
      },
      healthy: () => true,
      async stop() {},
    },
    async sweepAsks(now) {
      await deps.sweepAsks?.(now);
      maintained.resolve();
    },
  });
  return {
    ...scheduler,
    async fireDue(at: number) {
      clock = at;
      maintained = Promise.withResolvers<void>();
      await scheduler.start();
      try {
        await maintained.promise;
        for (const job of jobs.splice(0)) await handlers.onFire(job);
      } finally {
        await scheduler.stopClaims();
        clock = undefined;
      }
    },
  };
}
