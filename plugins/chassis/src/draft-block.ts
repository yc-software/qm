export interface DraftInfo {
  to: string;
  sent: boolean;
}

export function draftInfo(info: string | undefined): DraftInfo | null {
  const match = /^draft( sent)?(?: to ([^\s`][^`]*))?$/i.exec((info ?? "").trim());
  return match ? { sent: Boolean(match[1]), to: match[2] ?? "" } : null;
}

export function parseDraftBlock(block: string): (DraftInfo & { text: string }) | null {
  const match = /^(`{3,}|~{3,})([^\n]*)\n(?:([\s\S]*)\n)?\1$/.exec(block);
  const info = match && draftInfo(match[2]);
  if (!match || !info) return null;
  const text = match[3] ?? "";
  const closing = new RegExp(`^ {0,3}${match[1]![0]}{${match[1]!.length},}[ \\t]*$`, "m");
  return closing.test(text) ? null : { ...info, text };
}

export function renderDraftBlock(info: DraftInfo, text: string): string {
  const longest = Math.max(0, ...(text.match(/`+/g) ?? []).map((run) => run.length));
  const fence = "`".repeat(Math.max(3, longest + 1));
  return `${fence}draft${info.sent ? " sent" : ""}${info.to ? ` to ${info.to}` : ""}\n${text}\n${fence}`;
}
