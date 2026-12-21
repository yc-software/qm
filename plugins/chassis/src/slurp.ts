export const SLURP_START_PROMPT = "Set up everything for me.";

export const SLURP_GROUPS = ["agents", "skills", "repos", "shell", "env", "files", "apps"] as const;

export interface SlurpItem {
  id: string;
  group: (typeof SLURP_GROUPS)[number];
  label: string;
  detail?: string;
}

function line(item: SlurpItem): string {
  return `- ${item.label} [${item.id}]`;
}

export function slurpConfirmMessage(items: readonly SlurpItem[], checkedIds: Iterable<string>): string {
  const checked = new Set(checkedIds);
  const chosen = items.filter((item) => checked.has(item.id));
  if (!chosen.length) return "Set none of these up.";
  return `Set these up, and leave the rest alone:\n${chosen.map(line).join("\n")}`;
}

export function slurpConfirmedIds(text: string, items: readonly SlurpItem[]): string[] | null {
  const lines = new Set(text.trim().split("\n"));
  const chosen = items.filter((item) => lines.has(line(item))).map((item) => item.id);
  return slurpConfirmMessage(items, chosen) === text.trim() ? chosen : null;
}
