import emojiData from "emoji-datasource/emoji.json" with { type: "json" };

function withoutVariationSelector(text: string): string {
  return text.replaceAll("\uFE0F", "");
}

function unifiedToChar(unified: string): string {
  return String.fromCodePoint(...unified.split("-").map((h) => parseInt(h, 16)));
}

const byOrder = [...emojiData].sort((a, b) => (a.sort_order ?? 0) - (b.sort_order ?? 0));

export const STANDARD_EMOJI: [name: string, char: string, category: string][] = byOrder
  .filter((e) => e.category !== "Component" && e.unified)
  .map((e) => [e.short_name, unifiedToChar(e.unified), e.category]);

function buildMap(): Record<string, string> {
  const map = new Map<string, string>();
  const add = (raw: string | null | undefined, name: string): void => {
    if (!raw) return;
    const key = withoutVariationSelector(unifiedToChar(raw));
    if (key && !map.has(key)) map.set(key, name);
  };
  for (const e of byOrder) {
    add(e.unified, e.short_name);
    add(e.non_qualified, e.short_name);
  }
  return Object.fromEntries(map);
}

export const EMOJI_NAME_BY_CHAR: Record<string, string> = buildMap();

export function emojiNameOf(char: string): string | undefined {
  return EMOJI_NAME_BY_CHAR[withoutVariationSelector(char)];
}

export const EMOJI_CHAR_BY_NAME: Record<string, string> = Object.fromEntries(
  emojiData.flatMap((e) => (e.unified ? e.short_names.map((name) => [name, unifiedToChar(e.unified)]) : [])),
);
