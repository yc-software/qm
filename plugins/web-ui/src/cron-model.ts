import type { CronSchedule } from "./cron-format";

export interface CronRunView {
  fireKey: string;
  threadRef?: string;
  firedAt: number;
  scheduledAt?: number;
  status?: string;
  endedAt?: number;
  note?: string;
  reply?: string;
  sessionId?: string;
}

type CronRunBrief = Pick<CronRunView, "firedAt" | "endedAt" | "status">;

export interface CronView {
  id: string;
  ownerScopeId: string;
  owner: string;
  title?: string;
  action?: string;
  message?: string;
  schedule: CronSchedule;
  destination?: { type: string; target: string; audienceScopeId?: string } | null;
  enabled: boolean;
  archived?: boolean;
  createdAt: number;
  lastFiredAt?: number;
  nextFireAt?: number;
  lastFireNote?: { text: string; at: number; by?: string } | null;
  scopeName?: string;
  permission?: "read" | "manage";
  sharedFrom?: string;
  sharedBy?: string;
  forkedAt?: number;
  copies?: Array<{ id: string; owner: string; status: "on" | "paused" | "edited"; deliversTo?: string }>;
  recentRuns?: CronRunBrief[];
}

export type RunTone = "ok" | "bad" | "busy" | "wait";

export function runTone(status: string | undefined): RunTone {
  if (status === "failed" || status === "refused") return "bad";
  if (status === "running") return "busy";
  return status === "queued" || status === "pending_approval" ? "wait" : "ok";
}

const RUN_WORDS: Record<string, string> = {
  failed: "Failed",
  refused: "Refused",
  running: "Running",
  queued: "Queued",
  pending_approval: "Waiting for approval",
};

export function runWord(status: string | undefined): string {
  return RUN_WORDS[status ?? ""] ?? "";
}

export function cronText(c: Pick<CronView, "action" | "message">): string {
  return c.message ?? c.action ?? "";
}

function plainText(text: string): string {
  return text
    .trim()
    .replace(/[\p{Extended_Pictographic}\uFE0F]/gu, "")
    .replace(/[*_`~]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

export function clipWords(text: string, max = 64): string {
  const clean = plainText(text);
  if (clean.length <= max) return clean;
  const cut = clean.slice(0, max);
  const wordCut = cut.replace(/\s+\S*$/, "");
  return `${(wordCut.length >= max * 0.55 ? wordCut : cut).trim()}…`;
}

export function cronTitle(c: Pick<CronView, "title" | "action" | "message">): string {
  return c.title?.trim() || clipWords(cronText(c), 58) || "(untitled task)";
}

export function isPersonalScope(c: Pick<CronView, "ownerScopeId">): boolean {
  const kind = c.ownerScopeId.split(":", 1)[0];
  return kind !== "channel" && kind !== "org" && kind !== "group";
}

export function cronScopeLabel(c: CronView): string {
  const kind = c.ownerScopeId.split(":", 1)[0];
  if (kind === "channel") return c.scopeName ? `#${c.scopeName}` : "a Slack channel";
  if (kind === "org") return "org-wide";
  if (kind === "group") return "group";
  return c.owner;
}

export function scopeChipName(c: Pick<CronView, "ownerScopeId" | "scopeName">): string | null {
  return c.ownerScopeId.startsWith("org") ? "Org-wide" : (c.scopeName ?? null);
}

export function isShareInvite(c: CronView): boolean {
  return Boolean(c.sharedFrom) && !c.enabled && !c.forkedAt && !c.archived;
}

export function runDurationLabel(run: Pick<CronRunView, "firedAt" | "endedAt">, now = Date.now()): string {
  const seconds = Math.max(0, Math.round(((run.endedAt ?? now) - run.firedAt) / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 10) return seconds % 60 ? `${minutes}m ${seconds % 60}s` : `${minutes}m`;
  return minutes < 90 ? `${minutes}m` : `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}
