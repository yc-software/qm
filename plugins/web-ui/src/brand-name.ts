import { DEFAULT_SELF_LABEL } from "../../chassis/src/branding.ts";

export function brandName(): string {
  if (typeof document === "undefined") return DEFAULT_SELF_LABEL;
  return document.querySelector<HTMLMetaElement>('meta[name="brand-self-label"]')?.content || DEFAULT_SELF_LABEL;
}
