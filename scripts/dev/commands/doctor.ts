import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { listSlots, readSlotFlag, slotFlagged, slotPorts } from "../lib/pool.ts";
import { heartbeatFresh, leaseStale, listLeases, myLease, supervisorAlive } from "../lib/lease.ts";
import { callerEnvSnapshot, gitHead, repoRoot } from "../lib/envctx.ts";
import { portHolders } from "../lib/proc.ts";
import { resolveSocketPath, supervisorReachable, supervisorRequest } from "../lib/client.ts";
import { EXIT, CHILD_ORDER } from "../lib/types.ts";
import { errMessage } from "../lib/util.ts";
import type { CanaryReply, LeaseInfo, StatusReport } from "../lib/types.ts";

interface Check {
  id: string;
  ok: boolean;
  severity: "critical" | "warn" | "info";
  detail: string;
  remedy?: string;
  autoFixable?: boolean;
}

export function eventDeliveryCheck(canary: CanaryReply): Check {
  const unconfigured = !canary.ok && canary.code === "unconfigured";
  let remedy: string | undefined;
  if (!canary.ok) {
    remedy = unconfigured
      ? "set CANARY_CHANNEL in the slot env (a channel the bot is in), then dev down && dev up"
      : "events are not arriving: dev up --rotate (stolen/stale app), or check the slack log";
  }
  return {
    id: "event-delivery",
    ok: canary.ok,
    severity: unconfigured ? "warn" : "critical",
    detail: canary.ok ? `canary round trip ${canary.rttMs}ms` : `canary failed: ${canary.reason}`,
    remedy,
  };
}

function currentWorktree(): string {
  try {
    return repoRoot();
  } catch {
    return "";
  }
}

function slotConfigChecks(slots: string[], checks: Check[]): Map<string, ReturnType<typeof slotPorts>> {
  const validSlots = new Map<string, ReturnType<typeof slotPorts>>();
  for (const slot of slots) {
    try {
      validSlots.set(slot, slotPorts(slot));
    } catch (error) {
      checks.push({
        id: `slot-config:${slot}`,
        ok: false,
        severity: "warn",
        detail: errMessage(error),
        remedy: `rename or remove ${slot}.env so its slot number fits the configured port range`,
      });
    }
  }
  return validSlots;
}

function poolChecks(slots: string[], needsPool: boolean, store: string): Check[] {
  let poolDetail = "Slack off -- no pool slot needed";
  if (needsPool) {
    poolDetail = slots.length ? `${slots.length} pool slot(s) configured` : "no poolN.env files in the pool store";
  }
  const checks: Check[] = [
    {
      id: "pool",
      ok: !needsPool || slots.length > 0,
      severity: needsPool ? "critical" : "info",
      detail: poolDetail,
      remedy: needsPool && !slots.length ? "add poolN.env files (see the dev-instance skill runbook)" : undefined,
    },
  ];
  for (const slot of needsPool ? slots : []) {
    const flag = readSlotFlag(slot, store);
    if (flag && slotFlagged(slot, store)) {
      checks.push({
        id: `slot-flag:${slot}`,
        ok: false,
        severity: "warn",
        detail: `${slot} flagged ${flag.reason} (${flag.detail ?? ""})`,
        remedy:
          flag.reason === "canary-failed"
            ? "the Slack app is likely stale -- rebuild/reinstall it, then delete the flag file"
            : "another connection holds this app; find and kill it, or wait out the 30min flag",
      });
    }
  }
  return checks;
}

function childChecks(status: StatusReport, lock: string): Check[] {
  return (status.webEnabled === false ? ["core"] : CHILD_ORDER).map((name) => {
    const child = status.children[name];
    const healthy = child?.state === "healthy";
    return {
      id: `child:${name}`,
      ok: healthy,
      severity: "critical",
      detail: child
        ? `${name}: ${child.state} (pid ${child.pid ?? "-"}, restarts ${child.restarts})`
        : `${name}: missing`,
      remedy: healthy ? undefined : `dev restart ${name}  (log: ${join(lock, `${name}.log`)})`,
      autoFixable: !healthy,
    };
  });
}

async function slackChecks(status: StatusReport, sock: string): Promise<Check[]> {
  const slack = status.children.core?.slack;
  const conns = slack?.numConnections ?? null;
  const socket: Check = {
    id: "slack-socket",
    ok: conns === 1,
    severity: "critical",
    detail:
      conns === null
        ? "num_connections unknown (introspection tap degraded)"
        : `num_connections=${conns} at last hello${slack?.helloHost ? ` (Slack server ${slack.helloHost})` : ""}`,
    remedy:
      conns !== null && conns > 1 ? "check for other instances; reconnect and verify with dev up --rotate" : undefined,
  };
  const canary = (await supervisorRequest(sock, "POST", "/canary", {}, 40_000)).body as CanaryReply;
  return [socket, eventDeliveryCheck(canary)];
}

function gitDriftCheck(status: StatusReport, worktree: string): Check {
  const gitNow = gitHead(worktree);
  const current = status.gitSha === gitNow;
  return {
    id: "git-drift",
    ok: current || status.watch,
    severity: "info",
    detail: current
      ? `running HEAD (${gitNow})`
      : `booted at ${status.gitSha}, HEAD is ${gitNow}${status.watch ? " (watch mode reloads code live)" : ""}`,
    remedy: current || status.watch ? undefined : "dev up  (reloads with current code)",
  };
}

async function envDriftCheck(status: StatusReport, sock: string): Promise<Check> {
  let reload;
  try {
    reload = await supervisorRequest(
      sock,
      "POST",
      "/reload",
      { callerEnv: callerEnvSnapshot(), force: false, dryRun: true },
      60_000,
    );
  } catch (error) {
    return { id: "env-drift", ok: false, severity: "warn", detail: `dry-run reload failed: ${errMessage(error)}` };
  }
  if (reload.body?.ok !== true) {
    return {
      id: "env-drift",
      ok: false,
      severity: "warn",
      detail: `dry-run reload failed: ${reload.body?.reason ?? `status ${reload.status}`}`,
    };
  }
  const drifted = reload.body.noop === false;
  return {
    id: "env-drift",
    ok: !drifted,
    severity: "warn",
    detail: drifted
      ? "environment changed since boot -- children run stale env"
      : `env matches boot (${status.envSha})`,
    remedy: drifted ? "dev up  (rolling reload with fresh env)" : undefined,
  };
}

async function supervisorChecks(mine: LeaseInfo, worktree: string): Promise<Check[]> {
  const sock = resolveSocketPath(mine.lockDir);
  const reachable = await supervisorReachable(sock);
  const checks: Check[] = [
    {
      id: "supervisor",
      ok: reachable,
      severity: "critical",
      detail: reachable ? `supervisor live on ${mine.slot}` : `lease held for ${mine.slot} but no supervisor answering`,
      remedy: reachable ? undefined : "dev down && dev up",
      autoFixable: !reachable,
    },
  ];
  if (!reachable) return checks;
  const status = (await supervisorRequest(sock, "GET", "/status", undefined, 8000)).body as StatusReport;
  checks.push(...childChecks(status, mine.lockDir));
  if (status.slackEnabled !== false) checks.push(...(await slackChecks(status, sock)));
  checks.push(gitDriftCheck(status, worktree), await envDriftCheck(status, sock));
  return checks;
}

function leaseHealthChecks(store: string): Check[] {
  const checks: Check[] = [];
  for (const lease of listLeases(store)) {
    if (leaseStale(lease)) {
      checks.push({
        id: `stale-lease:${lease.slot}`,
        ok: false,
        severity: "warn",
        detail: `${lease.slot} lease is stale (worktree ${lease.state?.worktree ?? "?"})`,
        remedy: "any 'dev up' reaps it automatically",
        autoFixable: true,
      });
    } else if (lease.heartbeat && !heartbeatFresh(lease) && supervisorAlive(lease)) {
      checks.push({
        id: `wedged:${lease.slot}`,
        ok: false,
        severity: "warn",
        detail: `${lease.slot} supervisor alive but heartbeat stale -- possibly wedged`,
        remedy: `kill ${lease.heartbeat.pid} and re-run dev up`,
      });
    }
  }
  return checks;
}

function portSquatChecks(validSlots: Map<string, ReturnType<typeof slotPorts>>, store: string): Check[] {
  const checks: Check[] = [];
  const leased = new Set(listLeases(store).map((l) => l.slot));
  for (const [slot, ports] of validSlots) {
    if (leased.has(slot)) continue;
    for (const [name, port] of Object.entries(ports)) {
      if (name === "supervisor" || name === "prodProxy" || name === "slackHealth") continue;
      const holders = portHolders(port);
      if (holders.length) {
        checks.push({
          id: `port-squat:${port}`,
          ok: false,
          severity: "warn",
          detail: `free slot ${slot}'s ${name} port ${port} is held by pid(s) ${holders.join(",")}`,
          remedy: "leave unrelated listeners running; dev up skips occupied port blocks",
        });
      }
    }
  }
  return checks;
}

function dockerCheck(): Check {
  const docker = spawnSync("docker", ["info"], { stdio: "ignore" }).status === 0;
  return {
    id: "docker-daemon",
    ok: docker,
    severity: "warn",
    detail: docker ? "docker daemon reachable" : "docker daemon unreachable (local Postgres + local sandbox need it)",
    remedy: docker ? undefined : "start Docker Desktop / colima",
  };
}

async function autoFix(checks: Check[], mine: LeaseInfo | null): Promise<{ fixed: string[]; failed: string[] }> {
  const fixed: string[] = [];
  const failed: string[] = [];
  for (const check of checks.filter((c) => !c.ok && c.autoFixable && c.id.startsWith("child:"))) {
    if (!mine) continue;
    const name = check.id.split(":")[1];
    try {
      const res = await supervisorRequest(
        resolveSocketPath(mine.lockDir),
        "POST",
        "/restart",
        { children: [name] },
        180_000,
      );
      if (res.body?.ok) fixed.push(check.id);
      else failed.push(`${check.id} (${JSON.stringify(res.body?.results ?? res.body)})`);
    } catch (error) {
      failed.push(`${check.id} (${errMessage(error)})`);
    }
  }
  return { fixed, failed };
}

function report(checks: Check[], fix: { fixed: string[]; failed: string[] }, json: boolean): boolean {
  const failing = checks.filter((c) => !c.ok);
  const critical = failing.filter((c) => c.severity === "critical");
  let verdict = "healthy";
  if (critical.length) verdict = "broken";
  else if (failing.length) verdict = "degraded";
  if (json) {
    const ranked = [...critical, ...failing.filter((c) => c.severity !== "critical")].map((c) => c.id);
    console.log(JSON.stringify({ verdict, checks, ranked, ...fix }, null, 2));
    return critical.length > 0;
  }
  console.log(`verdict: ${verdict}`);
  for (const c of checks) {
    let mark = "!";
    if (c.ok) mark = "✓";
    else if (c.severity === "critical") mark = "✗";
    console.log(`  ${mark} ${c.id}: ${c.detail}`);
    if (!c.ok && c.remedy) console.log(`      remedy: ${c.remedy}`);
  }
  if (fix.fixed.length) console.log(`fixed: ${fix.fixed.join(", ")}`);
  if (fix.failed.length) console.log(`fix failed: ${fix.failed.join(", ")}`);
  return critical.length > 0;
}

export async function runDoctor(opts: { json: boolean; fix: boolean; store: string; slack: boolean }): Promise<number> {
  const worktree = currentWorktree();
  const mine = worktree ? myLease(worktree, opts.store) : null;
  const slots = listSlots(opts.store);
  const checks: Check[] = [];
  const validSlots = slotConfigChecks(slots, checks);
  checks.push(...poolChecks(slots, opts.slack && mine?.state?.slack !== false, opts.store));
  if (mine) checks.push(...(await supervisorChecks(mine, worktree)));
  else checks.push({ id: "lease", ok: true, severity: "info", detail: "no dev instance for this worktree" });
  checks.push(...leaseHealthChecks(opts.store));
  if (worktree) checks.push(...portSquatChecks(validSlots, opts.store));
  checks.push(dockerCheck());
  const fix = opts.fix ? await autoFix(checks, mine) : { fixed: [], failed: [] };
  return report(checks, fix, opts.json) ? EXIT.doctorCritical : EXIT.ok;
}
