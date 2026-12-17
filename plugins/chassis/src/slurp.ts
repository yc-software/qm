export const SLURP_START_PROMPT = "Set up everything for me.";

export const SLURP_GROUPS = ["agents", "repos", "shell", "env", "files", "apps"] as const;

export type SlurpGroup = (typeof SLURP_GROUPS)[number];

export interface SlurpItem {
  id: string;
  group: SlurpGroup;
  label: string;
  detail?: string;
}

function line(item: SlurpItem): string {
  return `- ${item.label}${item.detail ? ` (${item.detail})` : ""} [${item.id}]`;
}

export function slurpConfirmMessage(items: readonly SlurpItem[], checkedIds: Iterable<string>): string {
  const checked = new Set(checkedIds);
  const chosen = items.filter((item) => checked.has(item.id));
  const skipped = items.filter((item) => !checked.has(item.id));
  return [
    chosen.length ? `Set these up:\n${chosen.map(line).join("\n")}` : "Set none of these up.",
    ...(skipped.length ? [`Leave these alone:\n${skipped.map(line).join("\n")}`] : []),
  ].join("\n\n");
}

export function slurpConfirmedIds(text: string, items: readonly SlurpItem[]): string[] | null {
  const head = text.trim().split("\n\n")[0]!;
  const chosen = items.filter((item) => head.includes(line(item))).map((item) => item.id);
  return slurpConfirmMessage(items, chosen) === text.trim() ? chosen : null;
}
