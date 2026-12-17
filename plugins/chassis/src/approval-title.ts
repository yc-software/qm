export function plainWords(name: string): string {
  return name.replaceAll("_", " ").replaceAll("-", " ").trim();
}

export function toolWords(tool: string): string {
  const words = plainWords(tool);
  return words.charAt(0).toUpperCase() + words.slice(1);
}

export function approvalHeading(
  a: { purpose?: string; summary?: string; call?: { tool: string } },
  call: { tool: string } | null,
): string {
  const summary = a.summary?.trim();
  if (a.purpose?.trim()) return a.purpose.trim();
  if (summary && summary !== a.call?.tool) return a.call ? toolWords(summary) : summary;
  if (call) return toolWords(call.tool);
  return summary || "Run a command";
}
