import type { Job } from "pg-boss";
import { poolBoss } from "../cron/job-queue.ts";
import type { DeliveryStore } from "../delivery/delivery-store.ts";
import type { LeaderLease } from "../persistence/leader-lease.ts";
import { runDeliveryKey } from "../surfaces/turn-flow.ts";
import type { PgPool } from "../persistence/pg-pool.ts";
import { inTenant } from "../tenants/claim.ts";
import { type Tenant, withoutTenant } from "../tenants/context.ts";
import { SLACK_DELIVERY_TYPES, type Delivery } from "../types.ts";
import { errorAlreadyReported, reportFailure, reportFailureAs, swallowAs } from "../util/errors.ts";
import { slackRetryAfterMs } from "./delivery.ts";

export const SLACK_DELIVERY_CLAIM_MS = 15_000;
const SLACK_DELIVERY_WORKERS = 10;
const QUEUE = "slack-delivery";
const SWEEP = "slack-delivery-sweep";

export type RunDeliveryGuard = (runId: string, send: () => Promise<void>) => Promise<boolean>;

export function runDeliveryGuard(
  tenant: string,
  lease: LeaderLease,
  store: Pick<DeliveryStore, "listByKeys">,
): RunDeliveryGuard {
  return async (runId, send) => {
    const key = runDeliveryKey(runId);
    const sent = await lease.hold(`slack:delivery:${tenant}:${key}`, async (lost) => {
      const rows = await Promise.race([lost, store.listByKeys([key])]);
      if (!rows || rows[0]?.deliveredAt != null) return false;
      await send();
      return true;
    });
    return sent === true;
  };
}

export type DeliveryLane = (d: Delivery) => Promise<void>;
export type SlackDeliveryJobs = ReturnType<typeof createSlackDeliveryJobs>;

interface Conversation {
  tenantId: string;
  type: string;
  target: string;
}

export function createSlackDeliveryJobs(
  pg: PgPool,
  store: Pick<DeliveryStore, "claimHead" | "defer" | "pendingHeads" | "onEnqueue">,
  claimMs = SLACK_DELIVERY_CLAIM_MS,
) {
  const lanes = new Map<string, Set<DeliveryLane>>();
  let running: Promise<() => Promise<void>> | undefined;

  const drain = async (tenant: Tenant, c: Conversation): Promise<number | undefined> => {
    const [lane] = lanes.get(c.tenantId) ?? [];
    if (!lane) return Date.now() + claimMs;
    for (;;) {
      const head = await store.claimHead(tenant, c.type, c.target, claimMs);
      if (!head) return undefined;
      if (head.heldUntil) return head.heldUntil;
      try {
        await lane(head.delivery);
      } catch (e) {
        const retryMs = slackRetryAfterMs(e);
        if (retryMs === undefined) {
          reportFailure(
            "slack delivery: not delivered; retrying once its claim lapses",
            e,
            `delivery=${head.delivery.id}`,
          );
          throw e;
        }
        const until = Date.now() + retryMs;
        await store.defer(tenant, head.delivery.id, until);
        return until;
      }
    }
  };

  const start = async (): Promise<() => Promise<void>> => {
    let next = 0;
    const boss = poolBoss(
      () => ({
        ...pg,
        listen: (channel, onNotification, onReconnect) =>
          pg.listen(channel, (payload) => (payload === QUEUE ? wake() : onNotification(payload)), onReconnect),
      }),
      {
        migrate: false,
        useListenNotify: true,
        superviseIntervalSeconds: 10,
        monitorIntervalSeconds: 10,
      },
    );
    boss.on("error", (e) => reportFailure("slack delivery jobs", e));
    boss.on("warning", (w) =>
      reportFailure("slack delivery jobs: warning", new Error(w.message), JSON.stringify(w.data)),
    );
    const send = (c: Conversation, startAfter?: number): Promise<string | null> => {
      const key = `${c.tenantId}:${c.type}:${c.target}`;
      return boss.send(QUEUE, c, {
        singletonKey: key,
        group: { id: key },
        ...(startAfter ? { startAfter: new Date(startAfter) } : {}),
      });
    };
    const wake = (busyOnly = false): void => {
      const active = boss.getWipData().filter((w) => w.name === QUEUE && w.state === "active");
      if (!busyOnly && active.length) {
        for (let i = 0; i < active.length; i++) {
          const idx = (next + i) % active.length;
          if (active[idx]!.count === 0) {
            next = (idx + 1) % active.length;
            boss.notifyWorker(active[idx]!.id);
            return;
          }
        }
      }
      for (const w of busyOnly ? active.filter((w) => w.count > 0) : active) boss.notifyWorker(w.id);
    };
    const deliver = async ([job]: Job<Conversation>[]): Promise<void> => {
      const c = job!.data;
      try {
        const until = await inTenant(c.tenantId, (tenant) => drain(tenant, c));
        if (until) {
          await send(c, until);
          setTimeout(() => wake(), Math.max(0, until - Date.now()) + 1_000).unref();
        }
        wake(true);
      } catch (e) {
        if (!errorAlreadyReported(e))
          reportFailure("slack delivery job failed", e, `${c.tenantId} ${c.type} ${c.target}`);
        throw e;
      }
    };
    const sweep = async (): Promise<void> => {
      const heads = await store.pendingHeads(SLACK_DELIVERY_TYPES);
      if (!heads.length) return;
      await Promise.all(heads.map((c) => send(c)));
    };
    let unsubscribe = (): void => {};
    try {
      await boss.start();
      await boss.createQueue(QUEUE, {
        policy: "short",
        retryDelay: Math.ceil(claimMs / 1000),
        heartbeatSeconds: 10,
        notify: true,
      });
      if (!(await boss.getQueue(QUEUE))?.notify) await boss.updateQueue(QUEUE, { notify: true });
      await boss.createQueue(SWEEP, { policy: "short" });
      await boss.schedule(SWEEP, "* * * * *");
      await boss.work<Conversation>(
        QUEUE,
        {
          pollingIntervalSeconds: 10,
          notifyPollingIntervalSeconds: 10,
          groupConcurrency: 1,
          localConcurrency: SLACK_DELIVERY_WORKERS,
        },
        deliver,
      );
      unsubscribe = store.onEnqueue((type, target, tenantId) => {
        if (SLACK_DELIVERY_TYPES.includes(type))
          void send({ tenantId, type, target }).catch((e: unknown) =>
            reportFailure("slack delivery: not queued; the next sweep queues it", e, `${tenantId} ${type} ${target}`),
          );
      });
      const sweeper = await boss.work(SWEEP, { pollingIntervalSeconds: 30 }, () =>
        sweep().catch(reportFailureAs("slack delivery sweep", undefined)),
      );
      await boss.send(SWEEP, null);
      boss.notifyWorker(sweeper);
    } catch (e) {
      unsubscribe();
      await boss.stop({ graceful: false }).catch(swallowAs("slack delivery jobs: stop after failed start", undefined));
      throw e;
    }
    return async () => {
      unsubscribe();
      await boss.stop({ timeout: claimMs });
    };
  };

  const ensureRunning = (): void => {
    if (running || !lanes.size) return;
    const started = withoutTenant(start);
    running = started;
    started.catch((e: unknown) => {
      reportFailure("slack delivery jobs: start failed", e);
      running = undefined;
      setTimeout(ensureRunning, claimMs).unref();
    });
  };

  return {
    serve(tenantId: string, lane: DeliveryLane): () => void {
      lanes.set(tenantId, (lanes.get(tenantId) ?? new Set()).add(lane));
      ensureRunning();
      return () => {
        lanes.get(tenantId)?.delete(lane);
        if (!lanes.get(tenantId)?.size) lanes.delete(tenantId);
        if (lanes.size || !running) return;
        const stopping = running;
        running = undefined;
        void stopping.then((stop) => stop()).catch(swallowAs("slack delivery jobs: stop", undefined));
      };
    },
  };
}
