import { html, nothing, type TemplateResult } from "lit";
import { snippet } from "../../chassis/src/text.ts";
import { formatMessageTime } from "./message-time.ts";

export interface GoalStripState {
  objective: string;
  status: "active" | "paused" | "complete" | "cancelled";
  floor?: string;
  tokensUsed?: number;
  capTokens?: number;
  pauseReason?: string;
  governor?: { verdict: "continue" | "complete" | "step_back" | "pause"; reasons: string };
  createdAt: number;
}

const VERDICT_LABEL = {
  continue: "Not done yet",
  step_back: "Try another approach",
  pause: "Needs you",
  complete: "Done",
} as const;

export const GOAL_RESUME_PROMPT = "Continue the goal.";

export function goalFloorLabel(floor: Record<string, unknown> | null): string | null {
  if (!floor || typeof floor !== "object") return null;
  const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : null);
  const parts: string[] = [];
  const ms = num(floor.minMs);
  if (ms !== null) parts.push(goalElapsedLabel(0, ms));
  const turns = num(floor.minTurns);
  if (turns !== null) parts.push(`${turns} turns`);
  const tokens = num(floor.minTokens);
  if (tokens !== null) parts.push(`${tokens.toLocaleString()} tokens`);
  const usd = num(floor.minUsd);
  if (usd !== null) parts.push(`$${usd}`);
  return parts.length ? parts.join(", ") : null;
}

export function goalElapsedLabel(startedAt: number, now: number): string {
  const s = Math.max(0, Math.round((now - startedAt) / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return s % 60 ? `${m}m ${s % 60}s` : `${m}m`;
  const h = Math.floor(m / 60);
  return m % 60 ? `${h}h ${m % 60}m` : `${h}h`;
}

export function goalObjectiveLabel(objective: string, max = 120): string {
  return snippet(objective, max);
}

export function goalWorkedLabel(workedMs: number, floor?: string | null): string {
  const worked = `${goalElapsedLabel(0, workedMs)} worked`;
  return floor ? `${worked} · ${floor} floor` : worked;
}

export function goalDetails(goal: GoalStripState, workedMs: number, id: string): TemplateResult {
  const { pauseReason, governor, tokensUsed, capTokens, floor } = goal;
  const row = (label: string, value: unknown) =>
    html`<dt>${label}</dt>
      <dd dir="auto">${value}</dd>`;
  return html`<div class="goal-details" id=${id}>
    <p class="goal-details-objective" dir="auto">${goal.objective}</p>
    <dl>
      ${pauseReason ? row("Waiting on", pauseReason) : nothing}
      ${row("Time worked", floor ? `${goalElapsedLabel(0, workedMs)} of at least ${floor}` : goalElapsedLabel(0, workedMs))}
      ${
        tokensUsed === undefined
          ? nothing
          : row(
              "Tokens used",
              capTokens
                ? `${tokensUsed.toLocaleString()} of ${capTokens.toLocaleString()}`
                : tokensUsed.toLocaleString(),
            )
      }
      ${row("Started", formatMessageTime(goal.createdAt))}
      ${
        governor
          ? row("Last check", html`<strong>${VERDICT_LABEL[governor.verdict]}</strong>${governor.reasons}`)
          : nothing
      }
    </dl>
  </div>`;
}
