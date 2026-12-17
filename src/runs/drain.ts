import type { InstanceRegistry } from "./instance-registry.ts";
import { createSweeper, type Sweeper } from "../util/sweeper.ts";
import { reportFailureAs } from "../util/errors.ts";
import { sleep } from "../util/async.ts";

export interface BackgroundServices {
  resume(): void;
  standDown(): Promise<void>;
  openIngress(): void;
  closeIngress(): Promise<void>;
  ingressListening(): boolean;
}

export interface DrainController {
  start(services: BackgroundServices): void;
  stop(): Promise<void>;
  canClaim(): boolean;
}

const DRAIN_SWEEP_MS = 10_000;
const WAITING_SWEEP_MS = 1_000;

export function createDrainController(opts: {
  registry: InstanceRegistry;
  sweepMs?: number;
  waitingSweepMs?: number;
  handoverMs?: number;
}): DrainController {
  const waitingSweepMs = opts.waitingSweepMs ?? WAITING_SWEEP_MS;
  let superseded = false;
  let waiting = false;
  let applied: boolean | undefined;
  let settled = true;
  let services: BackgroundServices | undefined;
  let transition: Promise<void> | null = null;
  let reporting = false;
  let ingressOpen = false;
  let ingressChange: Promise<void> = Promise.resolve();
  const setIngress = (open: boolean, current: BackgroundServices): Promise<void> => {
    if (open === ingressOpen) return ingressChange;
    ingressOpen = open;
    const change = ingressChange.then(() => (open ? current.openIngress() : current.closeIngress()));
    ingressChange = change.catch(() => {
      if (ingressOpen === open) ingressOpen = !open;
    });
    return change;
  };
  let beats: Promise<unknown> = Promise.resolve();
  const beat = (): ReturnType<InstanceRegistry["beat"]> => {
    const next = beats.then(() =>
      opts.registry.beat(reporting, ingressOpen && (services?.ingressListening() ?? false)),
    );
    beats = next.catch(() => {});
    return next;
  };
  const apply = async (target: boolean, current: BackgroundServices): Promise<void> => {
    if (superseded)
      console.error(
        "[drain] newer build is live — draining: no new run claims or cron fires; Slack stays connected until the newer build listens; finishing in-flight turns",
      );
    else if (target)
      console.error(
        "[drain] an older build still runs background work — listening on Slack, waiting for it to stand down before claiming runs or firing crons",
      );
    else if (applied !== undefined)
      console.error("[drain] no other build runs background work — resuming run claims and cron fires");
    try {
      if (target || !settled) {
        await current.standDown();
        reporting = false;
        await beat();
      }
      if (!target) {
        reporting = true;
        const claimed = await beat();
        if (claimed.superseded || claimed.olderRunning) {
          superseded = claimed.superseded;
          waiting = !claimed.superseded;
          reporting = false;
          await beat();
          settled = true;
          applied = true;
          return;
        }
        current.resume();
      }
      settled = true;
      applied = target;
    } catch (error) {
      settled = false;
      applied = undefined;
      throw error;
    }
  };
  let ticking = false;
  const sweep = async (): Promise<void> => {
    if (ticking) return;
    ticking = true;
    let heartbeat: Awaited<ReturnType<InstanceRegistry["beat"]>>;
    try {
      heartbeat = await beat();
    } finally {
      ticking = false;
    }
    superseded = heartbeat.superseded;
    waiting = !superseded && heartbeat.olderRunning && applied !== false;
    const handOver = superseded && heartbeat.newerListening;
    if (handOver && ingressOpen)
      console.error("[drain] a newer build is listening on Slack — closing this build's Slack connections");
    if (services)
      void setIngress(!handOver, services).catch(reportFailureAs("deploy-drain: switch Slack ingress", undefined));
    const target = superseded || waiting;
    if (transition || !services || target === applied) return;
    transition = apply(target, services).finally(() => {
      transition = null;
    });
    await transition;
  };
  const sweeper: Sweeper = createSweeper(sweep, opts.sweepMs ?? DRAIN_SWEEP_MS, {
    label: "deploy-drain",
    immediate: true,
  });
  const waitingSweeper: Sweeper = createSweeper(
    () => (waiting || (superseded && ingressOpen) ? sweep() : undefined),
    waitingSweepMs,
    { label: "deploy-drain-waiting" },
  );
  const awaitSuccessor = async (): Promise<void> => {
    const deadline = Date.now() + (opts.handoverMs ?? 0);
    while (Date.now() < deadline) {
      const heartbeat = await beat().catch(reportFailureAs("deploy-drain: heartbeat while handing over", undefined));
      if (heartbeat && (!heartbeat.superseded || heartbeat.newerListening)) return;
      await sleep(waitingSweepMs, { unref: true });
    }
    console.error(
      "[drain] no newer build reported listening on Slack within the shutdown drain window — closing this build's Slack connections anyway",
    );
  };
  return {
    start(next) {
      services = next;
      applied = undefined;
      sweeper.start();
      waitingSweeper.start();
    },
    async stop() {
      const current = services;
      services = undefined;
      await Promise.all([sweeper.stop(), waitingSweeper.stop()]);
      if (current && applied !== true)
        await current.standDown().catch(reportFailureAs("deploy-drain: stand down on stop", undefined));
      reporting = false;
      if (current && ingressOpen) await awaitSuccessor();
      await beats;
      await opts.registry.retire().catch(reportFailureAs("deploy-drain: retire heartbeat", undefined));
      if (current)
        await setIngress(false, current).catch(reportFailureAs("deploy-drain: close Slack ingress on stop", undefined));
    },
    canClaim: () => !superseded && !waiting,
  };
}
