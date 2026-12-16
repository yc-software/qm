export type SideChatVariant = "notes" | "marks" | "lookup";

export const SIDE_CHAT_VARIANTS: readonly { id: SideChatVariant; label: string }[] = [
  { id: "notes", label: "Notes" },
  { id: "marks", label: "Marks" },
  { id: "lookup", label: "Lookup" },
];

const KEY = "qm.sideChatVariant";

function known(value: string | null | undefined): SideChatVariant | undefined {
  return SIDE_CHAT_VARIANTS.find(({ id }) => id === value)?.id;
}

export function sideChatVariant(): SideChatVariant {
  return (
    known(document.documentElement.dataset.sideChat) ??
    known(typeof localStorage === "undefined" ? null : localStorage.getItem(KEY)) ??
    "notes"
  );
}

export function applySideChatVariant(next?: SideChatVariant): void {
  const variant = next ?? sideChatVariant();
  if (next && typeof localStorage !== "undefined") localStorage.setItem(KEY, next);
  if (document.documentElement.dataset.sideChat !== variant) document.documentElement.dataset.sideChat = variant;
}
