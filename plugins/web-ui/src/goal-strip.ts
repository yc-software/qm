export interface GoalStripState {
  objective: string;
  status: "active" | "paused" | "complete" | "cancelled";
  floor?: string;
  createdAt: number;
}

export const GOAL_RESUME_PROMPT = "Continue the goal.";

export function goalStripShown(goal: GoalStripState | null | undefined): goal is GoalStripState {
  return goal?.status === "active" || goal?.status === "paused";
}

export function goalStripTitle(goal: GoalStripState, streaming: boolean): string {
  if (goal.status === "paused") return "Goal paused";
  return streaming ? "Pursuing goal" : "Goal";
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
  const oneLine = objective
    .replace(/[\r\n\t]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return oneLine.length > max ? `${oneLine.slice(0, max - 1)}…` : oneLine;
}

export function goalWorkedLabel(workedMs: number, floor?: string | null): string {
  const worked = `${goalElapsedLabel(0, workedMs)} worked`;
  return floor ? `${worked} · ${floor} floor` : worked;
}
