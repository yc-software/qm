import { safeClip } from "./safe-cut.ts";

export function inlineCode(text: string): string {
  return `\`${text.replaceAll("`", "'")}\``;
}

export function clip(text: string, max: number): string {
  return safeClip(text, max);
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
