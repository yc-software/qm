export type Icon =
  | { kind: "emoji"; value: string; bg?: string }
  | { kind: "custom"; name: string; bg?: string }
  | { kind: "image"; url: string; bg?: string };

const ONE_EMOJI = /^\p{RGI_Emoji}$/v;
const ICON_BGS = new Set(["coral", "amber", "gold", "sage", "teal", "sky", "indigo", "violet", "rose", "slate"]);

function validIconBg(icon: Record<string, unknown>): boolean {
  if (!("bg" in icon) || icon.bg === undefined) return true;
  return typeof icon.bg === "string" && ICON_BGS.has(icon.bg);
}

function validIconKeys(icon: Record<string, unknown>, key: string): boolean {
  return Object.keys(icon).every((k) => k === "kind" || k === key || k === "bg") && validIconBg(icon);
}

export const ICON_HINT =
  'icon must be {kind:"emoji",value:<one emoji>}, {kind:"custom",name:<workspace custom emoji>}, {kind:"image",url:<https image URL>}, or null';

function imageUrl(value: string): boolean {
  try {
    return new URL(value).protocol === "https:";
  } catch {
    return false;
  }
}

export function validIcon(value: unknown): value is Icon | null {
  if (value === null) return true;
  if (typeof value !== "object" || !value) return false;
  const icon = value as Record<string, unknown>;
  if (icon.kind === "emoji")
    return validIconKeys(icon, "value") && typeof icon.value === "string" && ONE_EMOJI.test(icon.value);
  if (icon.kind === "custom")
    return validIconKeys(icon, "name") && typeof icon.name === "string" && icon.name.length > 0;
  if (icon.kind === "image") return validIconKeys(icon, "url") && typeof icon.url === "string" && imageUrl(icon.url);
  return false;
}

export function emojiImageUrl(emoji: string): string {
  const codepoints = Array.from(emoji, (char) => char.codePointAt(0)!.toString(16).padStart(4, "0"));
  return `https://fonts.gstatic.com/s/e/notoemoji/latest/${codepoints.join("_")}/512.png`;
}
