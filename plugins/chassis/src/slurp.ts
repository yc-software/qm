export const SLURP_START_PROMPT = "Set up everything for me.";

export const SLURP_GROUPS = [
  "agents",
  "skills",
  "repos",
  "shell",
  "env",
  "files",
  "apps",
  "memories",
  "share",
] as const;

export interface SlurpItem {
  id: string;
  group: (typeof SLURP_GROUPS)[number];
  label: string;
  detail?: string;
  off?: boolean;
}

function line(item: SlurpItem): string {
  return `- ${item.label} [${item.id}]`;
}

export function slurpConfirmMessage(items: readonly SlurpItem[], keptIds: Iterable<string>): string {
  const kept = new Set(keptIds);
  const chosen = items.filter((item) => kept.has(item.id));
  if (!chosen.length) return "Keep none of these.";
  return `Keep these, and toss the rest:\n${chosen.map(line).join("\n")}`;
}

export function slurpConfirmedIds(text: string, items: readonly SlurpItem[]): string[] | null {
  const lines = new Set(text.trim().split("\n"));
  const chosen = items.filter((item) => lines.has(line(item))).map((item) => item.id);
  return slurpConfirmMessage(items, chosen) === text.trim() ? chosen : null;
}
