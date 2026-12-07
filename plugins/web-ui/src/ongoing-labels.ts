import type { SessionBackgroundView } from "./core-bridge.ts";
import { formatCronDateTime } from "./cron-format.ts";
import { relTime } from "./ui.ts";

export function countLabel(count: number, one: string, many = `${one}s`): string {
  return `${count} ${count === 1 ? one : many}`;
}

function timeLeftLabel(expiresAt: number, now: number): string {
  const mins = Math.round((expiresAt - now) / 60_000);
  if (mins <= 0) return "ending";
  if (mins < 60) return `${mins}m left`;
  return `${Math.floor(mins / 60)}h ${mins % 60}m left`;
}

function runningFor(startedAt: number, now: number): string {
  const mins = Math.max(0, Math.floor((now - startedAt) / 60_000));
  if (mins < 1) return "just started";
  if (mins < 60) return `running ${mins}m`;
  return `running ${Math.floor(mins / 60)}h ${mins % 60}m`;
}

type CronView = SessionBackgroundView["crons"][number];
type WatchView = SessionBackgroundView["watches"][number];
type JobView = SessionBackgroundView["jobs"][number];

function nextRunLabel(at: number, now: number): string {
  const mins = Math.round((at - now) / 60_000);
  if (mins <= 0) return "due now";
  if (mins < 60) return `runs in ${mins}m`;
  return `runs ${formatCronDateTime(at, now)}`;
}

function lastRunHint(last: NonNullable<CronView["lastFire"]>): string {
  const ago = relTime(last.firedAt);
  if (last.status === "running") return "Running now";
  if (last.status === "silent") return `Last ran ${ago}, nothing to report`;
  if (last.status === "failed") return `Last run failed ${ago}`;
  if (last.status === "refused") return `Last run was refused ${ago}`;
  if (last.status === "pending_approval") return "Last run is waiting on an approval";
  if (last.status === "queued") return "Last run is queued";
  return `Last ran ${ago}`;
}

function cronFailed(c: CronView): boolean {
  return c.lastFire?.status === "failed" || c.lastFire?.status === "refused";
}

export function cronTitle(c: CronView): string {
  return c.title?.trim() || "Untitled cron";
}

export function cronState(
  c: CronView,
  now = Date.now(),
): { status: string; alert?: string; hint: string; running: boolean } {
  const running = c.lastFire?.status === "running";
  const next = c.nextFireAt ? nextRunLabel(c.nextFireAt, now) : "paused";
  const hints = [c.nextFireAt ? `Next run ${formatCronDateTime(c.nextFireAt, now)}` : "Paused"];
  if (c.lastFire) hints.push(lastRunHint(c.lastFire));
  return {
    status: running ? "running now" : next,
    ...(cronFailed(c) ? { alert: "last run failed" } : {}),
    hint: hints.join(" · "),
    running,
  };
}

export function sortedCrons(crons: readonly CronView[]): CronView[] {
  const rank = (c: CronView): number =>
    c.lastFire?.status === "running" ? 0 : (c.nextFireAt ?? Number.MAX_SAFE_INTEGER);
  return [...crons].sort((a, b) => rank(a) - rank(b));
}

export function cronGroup(
  crons: readonly CronView[],
  now = Date.now(),
): { detail?: string; status: string; alert?: string; running: boolean } {
  const failed = crons.filter(cronFailed).length;
  const alert = failed ? { alert: `${failed} failed` } : {};
  const running = crons.filter((c) => c.lastFire?.status === "running");
  if (running.length === 1) return { detail: cronTitle(running[0]!), status: "running now", ...alert, running: true };
  if (running.length) return { status: `${running.length} running now`, ...alert, running: true };
  const next = sortedCrons(crons)[0];
  if (!next?.nextFireAt) return { status: "paused", ...alert, running: false };
  return { detail: `next: ${cronTitle(next)}`, status: nextRunLabel(next.nextFireAt, now), ...alert, running: false };
}

export function watchTitle(w: Pick<WatchView, "pattern">): string {
  return w.pattern ? `Watching for “${w.pattern}”` : "Watching for new output";
}

export function watchStatus(w: Pick<WatchView, "expiresAt" | "lastFiredAt">, now = Date.now()): string {
  const left = timeLeftLabel(w.expiresAt, now);
  return w.lastFiredAt ? `last woke ${relTime(w.lastFiredAt)} · ${left}` : left;
}

export function watchHint(w: Pick<WatchView, "createdAt" | "command">): string {
  return `Started ${relTime(w.createdAt)} · ${w.command}`;
}

export function jobStatus(
  j: Pick<JobView, "startedAt" | "expiresAt">,
  exit: { state: "running" | "exited"; exitCode?: number } | undefined,
  now = Date.now(),
): string {
  if (exit?.state === "exited") return exit.exitCode === undefined ? "exited" : `exited (${exit.exitCode})`;
  return `${runningFor(j.startedAt, now)} · ${timeLeftLabel(j.expiresAt, now)}`;
}
