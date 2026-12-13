import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { leasesDir, listSlots, poolStore, portSlotCount, slotPorts } from "./pool.ts";
import { pidAlive, portAvailable } from "./proc.ts";
import { fileMtimeEpoch, formatAge, nowEpoch } from "./util.ts";
import { CHILD_ORDER } from "./types.ts";
import type { LeaseInfo, LeaseState } from "./types.ts";

export const HEARTBEAT_INTERVAL_MS = 15_000;
const HEARTBEAT_STALE_SEC = 90;

export function lockDir(slot: string, store = poolStore()): string {
  return join(leasesDir(store), `${slot}.lock`);
}

export function claimSlotLock(slot: string, store = poolStore()): boolean {
  try {
    mkdirSync(lockDir(slot, store));
    return true;
  } catch {
    return false;
  }
}

export async function claimSlotPorts(slot: string, store = poolStore()): Promise<boolean> {
  const ports = slotPorts(slot);
  if (!claimSlotLock(slot, store)) return false;
  let available = false;
  try {
    available = (await Promise.all(Object.values(ports).map(portAvailable))).every(Boolean);
    return available;
  } finally {
    if (!available) releaseSlotLock(slot, store);
  }
}

export async function claimPortSlot(exclude: Set<string>, store = poolStore()): Promise<string | null> {
  const configured = new Set(listSlots(store));
  const capacity = portSlotCount();
  for (const useConfigured of [false, true]) {
    for (let num = 1; num <= capacity; num++) {
      const slot = `pool${num}`;
      if (configured.has(slot) !== useConfigured || exclude.has(slot)) continue;
      if (await claimSlotPorts(slot, store)) return slot;
    }
  }
  return null;
}

export function releaseSlotLock(slot: string, store = poolStore()): void {
  rmSync(lockDir(slot, store), { recursive: true, force: true });
}

export function readPidFile(lock: string, name: string): number | null {
  try {
    const pid = Number(readFileSync(join(lock, name), "utf8").trim());
    return Number.isFinite(pid) && pid > 0 ? pid : null;
  } catch {
    return null;
  }
}

export function writePidFile(lock: string, name: string, pid: number): void {
  writeFileSync(join(lock, name), `${pid}\n`);
}

export function writeHeartbeat(lock: string, phase: string): void {
  const tmp = join(lock, "heartbeat.json.tmp");
  writeFileSync(tmp, JSON.stringify({ pid: process.pid, at: nowEpoch(), phase }));
  renameSync(tmp, join(lock, "heartbeat.json"));
}

function readHeartbeat(lock: string): { pid: number; at: number; phase: string } | null {
  try {
    return JSON.parse(readFileSync(join(lock, "heartbeat.json"), "utf8"));
  } catch {
    return null;
  }
}

export function readState(lock: string): Partial<LeaseState> | null {
  try {
    return JSON.parse(readFileSync(join(lock, "state.json"), "utf8"));
  } catch {
    return null;
  }
}

export function leaseOrgId(lease: LeaseInfo): string {
  try {
    const spec = JSON.parse(readFileSync(join(lease.lockDir, "boot-spec.json"), "utf8")) as {
      callerEnv?: { DEV_INSTANCE_ORG_ID?: unknown };
    };
    const orgId = spec.callerEnv?.DEV_INSTANCE_ORG_ID;
    return typeof orgId === "string" && orgId ? orgId : "acme";
  } catch {
    return "acme";
  }
}

export function writeState(lock: string, state: Partial<LeaseState>): void {
  const tmp = join(lock, "state.json.tmp");
  writeFileSync(tmp, JSON.stringify(state, null, 2));
  renameSync(tmp, join(lock, "state.json"));
}

export function listLeases(store = poolStore()): LeaseInfo[] {
  let entries: string[];
  try {
    entries = readdirSync(leasesDir(store)).filter((e) => e.endsWith(".lock"));
  } catch {
    return [];
  }
  return entries.map((e) => {
    const lock = join(leasesDir(store), e);
    return {
      slot: e.replace(/\.lock$/, ""),
      lockDir: lock,
      heartbeat: readHeartbeat(lock),
      state: readState(lock),
    };
  });
}

export function myLease(worktree: string, store = poolStore()): LeaseInfo | null {
  return listLeases(store).find((l) => l.state?.worktree === worktree) ?? null;
}

function anyChildAlive(lock: string): boolean {
  return CHILD_ORDER.some((name) => pidAlive(readPidFile(lock, `${name}.pid`)));
}

export function supervisorAlive(lease: LeaseInfo): boolean {
  const pid = lease.heartbeat?.pid ?? lease.state?.ownerPid ?? 0;
  return pidAlive(pid);
}

export function heartbeatFresh(lease: LeaseInfo, nowSec = nowEpoch()): boolean {
  return lease.heartbeat !== null && nowSec - lease.heartbeat.at <= HEARTBEAT_STALE_SEC;
}

export function leaseStale(lease: LeaseInfo): boolean {
  const wt = lease.state?.worktree;
  if (!wt) {
    return nowEpoch() - fileMtimeEpoch(lease.lockDir) > 60;
  }
  if (!existsSync(wt)) return true;
  return !heartbeatFresh(lease) && !supervisorAlive(lease) && !anyChildAlive(lease.lockDir);
}

export function bootingUnderLiveOwner(lease: LeaseInfo): boolean {
  return lease.state?.phase === "booting" && supervisorAlive(lease);
}

export function leaseAgeSec(lease: LeaseInfo, nowSec = nowEpoch()): number | null {
  return typeof lease.state?.startedAt === "number" ? nowSec - lease.state.startedAt : null;
}

export function takenSummary(store = poolStore()): string {
  const parts = listLeases(store).map((l) => {
    const age = leaseAgeSec(l);
    return `${l.slot}(${l.state?.branch || "?"}, age=${age === null ? "?" : formatAge(age)})`;
  });
  return parts.length ? parts.join(", ") : "none";
}
